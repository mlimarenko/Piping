//! Integration coverage for playbook-project SCM named-secret references
//! (PWA-53).
//!
//! A Git project's source authentication stores a typed named-secret UUID;
//! its canonical `secret_usage_binding` projection lets the named-secret delete
//! guard see the reference. This suite proves the create/update/delete
//! lifecycle against PostgreSQL, including the `409` that blocks deleting a
//! secret a project still binds.
//!
//! Requires PostgreSQL and Redis (e.g. `make -C apps/api run-up`). Run with:
//! `cargo test --test integration_playbook_project_scm_credential_binding -- --ignored --test-threads=1`
//! Every test here creates access-control state, so it additionally requires
//! `PIPING_TEST_DISPOSABLE_DB=1` and a disposable `pwa*` database name (the CI
//! coverage lane uses `pwa10_coverage`, local verification uses
//! `pwa11_coverage`; the guard accepts any `pwa` prefix).

mod common;

use axum::http::StatusCode;
use common::{
    TEST_ADMIN_PASSWORD, TEST_ADMIN_USERNAME, TEST_SECRET_ID, build_test_app_state,
    build_test_db_pool, build_test_redis, login_and_get_cookie, request, unique_suffix,
};
use piping_backend::contexts::playbooks::infrastructure::persistence::repositories::playbook_repository::{
    PlaybookRepository, SqlxPlaybookRepository,
};
use piping_inventory_domain::secrets::application::SecretStore;
use serde_json::Value;
use sqlx::Row;
use uuid::Uuid;

const PROJECT_CREDENTIAL_CONSUMER_TYPE: &str = "playbook_project";
const PROJECT_CREDENTIAL_FIELD_KEY: &str = "scm_credential";

/// Project regressions that create access-control state must run only against a
/// declared disposable database. Mirrors the alert-source lifecycle suite.
fn require_disposable_pwa_database() -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let database_url = std::env::var("PIPING_DATABASE__URL")?;
    let database_name = database_url
        .rsplit('/')
        .next()
        .and_then(|segment| segment.split('?').next())
        .unwrap_or_default();
    if std::env::var("PIPING_TEST_DISPOSABLE_DB").as_deref() == Ok("1")
        && database_name.starts_with("pwa")
    {
        return Ok(());
    }

    Err(
        "PWA-53 project-credential regression requires PIPING_TEST_DISPOSABLE_DB=1 and a disposable pwa* database"
            .into(),
    )
}

/// The shared `test-admin-policy` does not grant playbook-resource authority;
/// grant the test-admin role playbook project CRUD for this suite (idempotent).
async fn grant_playbook_project_admin(
    db: &sqlx::PgPool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let role_id: Uuid =
        sqlx::query_scalar("SELECT id FROM rbac_role WHERE name = 'test-admin-role'")
            .fetch_one(db)
            .await
            .map_err(|e| format!("test-admin role: {e}"))?;
    sqlx::query(
        r#"
        INSERT INTO rbac_policy (
            id, name, effect, actions, resource_types, constraints, subjects, resources, enabled
        )
        VALUES ($1, 'test-admin-playbook-projects-policy', 'allow', $2, $3, NULL, $4, '[]'::jsonb, true)
        ON CONFLICT (name)
        DO UPDATE SET actions = EXCLUDED.actions,
                      resource_types = EXCLUDED.resource_types,
                      subjects = EXCLUDED.subjects,
                      enabled = true
        "#,
    )
    .bind(Uuid::now_v7())
    .bind(serde_json::json!(["CREATE", "READ", "UPDATE", "DELETE"]))
    .bind(serde_json::json!(["PLAYBOOK_PROJECT"]))
    .bind(serde_json::json!([format!("role:{role_id}")]))
    .execute(db)
    .await
    .map_err(|e| format!("seed playbook project admin policy: {e}"))?;

    // The policy set is cached in Redis behind a generation key; a direct SQL
    // seed bypasses the admin API's invalidation, so bump the generation here.
    let mut redis = build_test_redis()
        .await
        .map_err(|e| format!("redis: {e}"))?;
    let _: i64 = redis::cmd("INCR")
        .arg("access_control:policies:version")
        .query_async(&mut redis)
        .await
        .map_err(|e| format!("bump policy cache generation: {e}"))?;
    Ok(())
}

async fn create_named_secret(
    app: &axum::Router,
    cookie: &str,
    key: &str,
) -> Result<Uuid, Box<dyn std::error::Error + Send + Sync>> {
    let (status, body) = request(
        app,
        "POST",
        "/api/v1/automation-secrets",
        Some(&serde_json::json!({ "key": key }).to_string()),
        Some(cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "create named secret");
    serde_json::from_slice::<Value>(&body)?["id"]
        .as_str()
        .ok_or("missing named secret id")?
        .parse()
        .map_err(Into::into)
}

/// Seed a protected named secret directly, because the product REST create path
/// only produces unprotected named secrets. The credential gate must refuse it
/// with 403 and no binding may be written.
async fn seed_protected_named_secret(
    db: &sqlx::PgPool,
    key: &str,
) -> Result<Uuid, Box<dyn std::error::Error + Send + Sync>> {
    let secret_id = Uuid::now_v7();
    sqlx::query(
        r#"
        INSERT INTO secrets_variable (id, key, kind, is_masked, is_protected)
        VALUES ($1, $2, 'named', true, true)
        "#,
    )
    .bind(secret_id)
    .bind(key)
    .execute(db)
    .await?;
    Ok(secret_id)
}

fn git_source(url: &str, credential_id: Option<Uuid>) -> Value {
    let auth = match credential_id {
        Some(secret_id) => serde_json::json!({"kind": "https_bearer", "secret_id": secret_id}),
        None => serde_json::json!({"kind": "anonymous"}),
    };
    serde_json::json!({"kind": "git", "url": url, "reference": "main", "auth": auth})
}

fn git_project_payload(name: &str, credential_id: Option<Uuid>) -> Value {
    serde_json::json!({
        "name": name,
        "source": git_source(&format!("https://git.example.test/{name}.git"), credential_id),
    })
}

async fn project_id_by_name(
    db: &sqlx::PgPool,
    name: &str,
) -> Result<Option<Uuid>, Box<dyn std::error::Error + Send + Sync>> {
    Ok(
        sqlx::query_scalar("SELECT id FROM playbook_project WHERE name = $1")
            .bind(name)
            .fetch_optional(db)
            .await?,
    )
}

async fn project_binding_secret_id(
    db: &sqlx::PgPool,
    project_id: Uuid,
) -> Result<Option<Uuid>, Box<dyn std::error::Error + Send + Sync>> {
    let row = sqlx::query(
        r#"
        SELECT secret_id
        FROM secret_usage_binding
        WHERE consumer_type = $1
          AND consumer_id = $2
          AND field_key = $3
        "#,
    )
    .bind(PROJECT_CREDENTIAL_CONSUMER_TYPE)
    .bind(project_id)
    .bind(PROJECT_CREDENTIAL_FIELD_KEY)
    .fetch_optional(db)
    .await?;
    row.map(|row| row.try_get("secret_id"))
        .transpose()
        .map_err(Into::into)
}

async fn project_binding_count_for_secret(
    db: &sqlx::PgPool,
    secret_id: Uuid,
) -> Result<i64, Box<dyn std::error::Error + Send + Sync>> {
    Ok(sqlx::query_scalar(
        r#"
        SELECT COUNT(*)::BIGINT
        FROM secret_usage_binding
        WHERE consumer_type = $1
          AND field_key = $2
          AND secret_id = $3
        "#,
    )
    .bind(PROJECT_CREDENTIAL_CONSUMER_TYPE)
    .bind(PROJECT_CREDENTIAL_FIELD_KEY)
    .bind(secret_id)
    .fetch_one(db)
    .await?)
}

async fn project_binding_is_provisioned(
    db: &sqlx::PgPool,
    project_id: Uuid,
) -> Result<bool, Box<dyn std::error::Error + Send + Sync>> {
    Ok(sqlx::query_scalar(
        r#"
        SELECT provisioned_by_consumer
        FROM secret_usage_binding
        WHERE consumer_type = $1
          AND consumer_id = $2
          AND field_key = $3
        "#,
    )
    .bind(PROJECT_CREDENTIAL_CONSUMER_TYPE)
    .bind(project_id)
    .bind(PROJECT_CREDENTIAL_FIELD_KEY)
    .fetch_one(db)
    .await?)
}

async fn project_binding_destination(
    db: &sqlx::PgPool,
    project_id: Uuid,
) -> Result<String, Box<dyn std::error::Error + Send + Sync>> {
    Ok(sqlx::query_scalar(
        r#"
        SELECT destination
        FROM secret_usage_binding
        WHERE consumer_type = $1
          AND consumer_id = $2
          AND field_key = $3
        "#,
    )
    .bind(PROJECT_CREDENTIAL_CONSUMER_TYPE)
    .bind(project_id)
    .bind(PROJECT_CREDENTIAL_FIELD_KEY)
    .fetch_one(db)
    .await?)
}

#[tokio::test]
#[ignore] // Requires PostgreSQL and Redis; run with the command in this file's header.
async fn project_scm_credential_uses_named_secret_binding_and_reconciles_lifecycle()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    require_disposable_pwa_database()?;

    let state = build_test_app_state().await?;
    let app = piping_backend::app::build_router(state);
    let db = build_test_db_pool().await?;
    grant_playbook_project_admin(&db).await?;
    let cookie = login_and_get_cookie(&app, TEST_ADMIN_USERNAME, TEST_ADMIN_PASSWORD)
        .await
        .ok_or("test admin login failed")?;
    let suffix = unique_suffix();

    // Create with a real named secret: exactly one canonical binding row and
    // the public contract returns the secret UUID. This is deliberately the
    // first lifecycle assertion so the pre-fix path fails RED on the missing
    // binding rather than only on input validation.
    let first_secret_id = create_named_secret(
        &app,
        &cookie,
        &format!("itest-pwa53-credential-one-{suffix}"),
    )
    .await?;
    let project_name = format!("itest pwa53 project {suffix}");
    let (status, body) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(&git_project_payload(&project_name, Some(first_secret_id)).to_string()),
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create project: {}",
        String::from_utf8_lossy(&body)
    );
    let created: Value = serde_json::from_slice(&body)?;
    let project_id: Uuid = created["id"]
        .as_str()
        .ok_or("missing project id")?
        .parse()?;
    assert_eq!(
        created["source"]["auth"]["secret_id"].as_str(),
        Some(first_secret_id.to_string().as_str()),
        "the project contract must return the typed named-secret UUID",
    );
    assert_eq!(
        project_binding_secret_id(&db, project_id).await?,
        Some(first_secret_id),
        "project creation must project the named-secret reference into the canonical usage binding",
    );
    assert_eq!(
        project_binding_count_for_secret(&db, first_secret_id).await?,
        1,
        "project creation must write exactly one usage binding row",
    );
    assert!(
        !project_binding_is_provisioned(&db, project_id).await?,
        "a referenced credential must not be marked as project-provisioned",
    );
    let (status, authority) = request(
        &app,
        "GET",
        &format!("/api/v1/playbooks/projects/{project_id}/source-authority"),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "read referenced source authority");
    let authority: Value = serde_json::from_slice(&authority)?;
    assert_eq!(authority["credential_provisioned"], false);

    // The bound secret is deletion-protected.
    let (status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/automation-secrets/{first_secret_id}"),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "a named secret referenced by a playbook project must be deletion-protected",
    );

    // Unknown credential: a UUID alone is insufficient; it must name an
    // existing non-protected named secret. Rejected before any project row.
    let nonexistent_secret_id = Uuid::now_v7();
    let invalid_name = format!("itest pwa53 project invalid-{suffix}");
    let (status, _) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(&git_project_payload(&invalid_name, Some(nonexistent_secret_id)).to_string()),
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "an unknown credential must be rejected before a project is written",
    );
    assert!(
        project_id_by_name(&db, &invalid_name).await?.is_none(),
        "an invalid credential must not leave a project row behind",
    );

    // A field-kind secret is a real Piping secret but not an admin-managed
    // *named* secret.
    let field_secret_id = Uuid::parse_str(TEST_SECRET_ID)?;
    let field_name = format!("itest pwa53 project field-kind-{suffix}");
    let (status, _) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(&git_project_payload(&field_name, Some(field_secret_id)).to_string()),
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "a non-named secret must not be accepted as a project credential",
    );
    assert!(
        project_id_by_name(&db, &field_name).await?.is_none(),
        "a non-named credential must not leave a project row behind",
    );

    // A protected named secret is refused by the gate (403) with no binding.
    let protected_secret_id =
        seed_protected_named_secret(&db, &format!("itest-pwa53-protected-{suffix}")).await?;
    let protected_name = format!("itest pwa53 project protected-{suffix}");
    let (status, _) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(&git_project_payload(&protected_name, Some(protected_secret_id)).to_string()),
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "a protected named secret must not be bindable to a project",
    );
    assert!(
        project_id_by_name(&db, &protected_name).await?.is_none(),
        "a protected credential must not leave a project row behind",
    );
    assert_eq!(
        project_binding_count_for_secret(&db, protected_secret_id).await?,
        0,
        "a refused protected credential must not write a usage binding",
    );

    // Updating the credential reconciles the binding: the old row is gone and
    // the new one is the only row for this project.
    let second_secret_id = create_named_secret(
        &app,
        &cookie,
        &format!("itest-pwa53-credential-two-{suffix}"),
    )
    .await?;
    let (status, _) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{project_id}"),
        Some(&serde_json::json!({ "source": git_source(&format!("https://git.example.test/{project_name}.git"), Some(second_secret_id)) }).to_string()),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "replace project credential");
    assert_eq!(
        project_binding_secret_id(&db, project_id).await?,
        Some(second_secret_id),
        "project update must replace rather than accumulate credential bindings",
    );
    assert_eq!(
        project_binding_count_for_secret(&db, first_secret_id).await?,
        0,
        "the replaced credential binding must be gone",
    );
    let (status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/automation-secrets/{first_secret_id}"),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "the replaced credential must be unblocked",
    );

    // An update that does not carry the field preserves the existing binding.
    let (status, _) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{project_id}"),
        Some(&serde_json::json!({ "description": "unchanged credential" }).to_string()),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "update project without credential");
    assert_eq!(
        project_binding_secret_id(&db, project_id).await?,
        Some(second_secret_id),
        "an update that omits source must not drop the binding",
    );

    // Deleting the project sweeps its binding and unblocks the secret.
    let third_secret_id = create_named_secret(
        &app,
        &cookie,
        &format!("itest-pwa53-credential-three-{suffix}"),
    )
    .await?;
    let delete_name = format!("itest pwa53 project delete-{suffix}");
    let (status, body) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(&git_project_payload(&delete_name, Some(third_secret_id)).to_string()),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "create project to delete");
    let delete_project_id: Uuid = serde_json::from_slice::<Value>(&body)?["id"]
        .as_str()
        .ok_or("missing delete project id")?
        .parse()?;
    let (status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/playbooks/projects/{delete_project_id}"),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::NO_CONTENT, "delete project");
    assert_eq!(
        project_binding_secret_id(&db, delete_project_id).await?,
        None,
        "deleting a project must sweep its credential binding transactionally",
    );
    assert_eq!(
        project_binding_count_for_secret(&db, third_secret_id).await?,
        0,
        "a deleted project must own no usage binding rows",
    );
    let (status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/automation-secrets/{third_secret_id}"),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "deleted project must unblock its credential",
    );

    // Tear down the remaining project and its unbound secret.
    let (status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/playbooks/projects/{project_id}"),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::NO_CONTENT, "clean up project");
    let (status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/automation-secrets/{second_secret_id}"),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "clean up the unbound credential",
    );

    Ok(())
}

async fn project_git_source_url(
    db: &sqlx::PgPool,
    project_id: Uuid,
) -> Result<Option<String>, Box<dyn std::error::Error + Send + Sync>> {
    Ok(
        sqlx::query_scalar("SELECT source->>'url' FROM playbook_project WHERE id = $1")
            .bind(project_id)
            .fetch_optional(db)
            .await?,
    )
}

/// Restricted-principal helper: create a local user through the admin API so it
/// can authenticate. Mirrors the alert-source authority suite.
async fn create_local_user(
    app: &axum::Router,
    admin_cookie: &str,
    username: &str,
) -> Result<Uuid, Box<dyn std::error::Error + Send + Sync>> {
    let payload = serde_json::json!({
        "username": username,
        "email": format!("{username}@test.local"),
        "status": "active",
        "auth_source": "local",
        "credential": {
            "mode": "manual",
            "password": TEST_ADMIN_PASSWORD,
        },
    });
    let (status, body) = request(
        app,
        "POST",
        "/api/v1/admin/access-control/users",
        Some(&payload.to_string()),
        Some(admin_cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "create restricted local user");
    serde_json::from_slice::<Value>(&body)?["id"]
        .as_str()
        .ok_or("missing restricted local user id")?
        .parse()
        .map_err(Into::into)
}

struct PolicySpec<'a> {
    name: String,
    effect: &'a str,
    actions: &'a [&'a str],
    resource_types: &'a [&'a str],
    subject: &'a str,
    resources: &'a [String],
}

async fn create_policy_for_subject(
    app: &axum::Router,
    admin_cookie: &str,
    spec: PolicySpec<'_>,
) -> Result<Uuid, Box<dyn std::error::Error + Send + Sync>> {
    let payload = serde_json::json!({
        "name": spec.name,
        "description": null,
        "effect": spec.effect,
        "actions": spec.actions,
        "resource_types": spec.resource_types,
        "constraints": null,
        "subjects": [spec.subject],
        "resources": spec.resources,
        "enabled": true,
    });
    let (status, body) = request(
        app,
        "POST",
        "/api/v1/admin/access-control/policies",
        Some(&payload.to_string()),
        Some(admin_cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "create restricted-user policy");
    serde_json::from_slice::<Value>(&body)?["id"]
        .as_str()
        .ok_or("missing restricted-user policy id")?
        .parse()
        .map_err(Into::into)
}

/// Defect 1: the update gate must authorize the EFFECTIVE credential. A caller
/// holding only `PLAYBOOK_PROJECT:Update` must not be able to change the Git URL
/// on a project whose submitted source retains its existing credential,
/// because the next git checkout would hand the still-bound secret to the
/// caller's host.
#[tokio::test]
#[ignore] // Requires PostgreSQL and Redis; run with the command in this file's header.
async fn project_credential_update_requires_the_bound_secrets_authority()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    require_disposable_pwa_database()?;

    let state = build_test_app_state().await?;
    let app = piping_backend::app::build_router(state);
    let db = build_test_db_pool().await?;
    grant_playbook_project_admin(&db).await?;
    let admin_cookie = login_and_get_cookie(&app, TEST_ADMIN_USERNAME, TEST_ADMIN_PASSWORD)
        .await
        .ok_or("test admin login failed")?;
    let suffix = unique_suffix();

    let secret_id = create_named_secret(
        &app,
        &admin_cookie,
        &format!("itest-pwa53-authority-{suffix}"),
    )
    .await?;
    let project_name = format!("itest pwa53 authority project {suffix}");
    let (status, body) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(&git_project_payload(&project_name, Some(secret_id)).to_string()),
        Some(&admin_cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create bound project: {}",
        String::from_utf8_lossy(&body)
    );
    let project_id: Uuid = serde_json::from_slice::<Value>(&body)?["id"]
        .as_str()
        .ok_or("missing project id")?
        .parse()?;
    let original_url = project_git_source_url(&db, project_id).await?;
    assert!(
        original_url.is_some(),
        "the bound project must store its Git source URL"
    );

    // Positive control: the same restricted principal can update a project with
    // no credential, proving a 403 below is the secret gate and not a missing
    // `PLAYBOOK_PROJECT:Update` grant.
    let control_name = format!("itest pwa53 authority control {suffix}");
    let (status, body) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(&git_project_payload(&control_name, None).to_string()),
        Some(&admin_cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "create control project");
    let control_id: Uuid = serde_json::from_slice::<Value>(&body)?["id"]
        .as_str()
        .ok_or("missing control project id")?
        .parse()?;

    let restricted_username = format!("itest-pwa53-authority-{suffix}");
    let restricted_user_id = create_local_user(&app, &admin_cookie, &restricted_username).await?;
    let restricted_subject = format!("user:{restricted_user_id}");
    let all_resources = vec!["*".to_string()];
    // PLAYBOOK_PROJECT READ/UPDATE only: deliberately no Secret authority.
    let update_policy_id = create_policy_for_subject(
        &app,
        &admin_cookie,
        PolicySpec {
            name: format!("itest-pwa53-authority-update-{suffix}"),
            effect: "allow",
            actions: &["READ", "UPDATE"],
            resource_types: &["PLAYBOOK_PROJECT"],
            subject: &restricted_subject,
            resources: &all_resources,
        },
    )
    .await?;
    let restricted_cookie = login_and_get_cookie(&app, &restricted_username, TEST_ADMIN_PASSWORD)
        .await
        .ok_or("restricted user login failed")?;

    let (control_status, _) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{control_id}"),
        Some(&serde_json::json!({ "description": "restricted control update" }).to_string()),
        Some(&restricted_cookie),
    )
    .await?;

    // The attack redirects the source while retaining the existing secret.
    let attacker_url = format!("https://attacker-{suffix}.example.test/repo.git");
    let (attack_status, _) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{project_id}"),
        Some(
            &serde_json::json!({ "source": git_source(&attacker_url, Some(secret_id)) })
                .to_string(),
        ),
        Some(&restricted_cookie),
    )
    .await?;
    // Mutating any field of a project that owns a disclosure-equivalent binding
    // is denied: the binding is part of the resource being changed.
    let (rename_status, _) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{project_id}"),
        Some(&serde_json::json!({ "description": "restricted rename" }).to_string()),
        Some(&restricted_cookie),
    )
    .await?;

    let binding_after = project_binding_secret_id(&db, project_id).await?;
    let url_after = project_git_source_url(&db, project_id).await?;

    // Cleanup also cleans a deliberate RED run where the attack succeeded.
    let (status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/playbooks/projects/{project_id}"),
        None,
        Some(&admin_cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::NO_CONTENT, "clean up bound project");
    let (status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/playbooks/projects/{control_id}"),
        None,
        Some(&admin_cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::NO_CONTENT, "clean up control project");
    let (status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/admin/access-control/policies/{update_policy_id}"),
        None,
        Some(&admin_cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "clean up restricted policy");
    let (status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/admin/access-control/users/{restricted_user_id}"),
        None,
        Some(&admin_cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "clean up restricted user");
    let (status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/automation-secrets/{secret_id}"),
        None,
        Some(&admin_cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::NO_CONTENT,
        "clean up unbound named secret"
    );

    assert_eq!(
        control_status,
        StatusCode::OK,
        "the restricted principal may update a project with no credential",
    );
    assert_eq!(
        attack_status,
        StatusCode::FORBIDDEN,
        "redirecting a bound project must require the bound secret's authority",
    );
    assert_eq!(
        rename_status,
        StatusCode::FORBIDDEN,
        "mutating a bound project must require the bound secret's authority",
    );
    assert_eq!(
        binding_after,
        Some(secret_id),
        "a denied update must not change the binding",
    );
    assert_eq!(
        url_after, original_url,
        "a denied update must not redirect the Git source URL",
    );

    Ok(())
}

/// Switching to anonymous Git authentication clears the credential binding.
#[tokio::test]
#[ignore] // Requires PostgreSQL and Redis; run with the command in this file's header.
async fn project_anonymous_auth_clears_binding_and_unblocks_secret()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    require_disposable_pwa_database()?;

    let state = build_test_app_state().await?;
    let app = piping_backend::app::build_router(state);
    let db = build_test_db_pool().await?;
    grant_playbook_project_admin(&db).await?;
    let cookie = login_and_get_cookie(&app, TEST_ADMIN_USERNAME, TEST_ADMIN_PASSWORD)
        .await
        .ok_or("test admin login failed")?;
    let suffix = unique_suffix();

    let secret_id =
        create_named_secret(&app, &cookie, &format!("itest-pwa53-null-{suffix}")).await?;
    let project_name = format!("itest pwa53 null project {suffix}");
    let (status, body) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(&git_project_payload(&project_name, Some(secret_id)).to_string()),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "create bound project");
    let project_id: Uuid = serde_json::from_slice::<Value>(&body)?["id"]
        .as_str()
        .ok_or("missing project id")?
        .parse()?;
    assert_eq!(
        project_binding_secret_id(&db, project_id).await?,
        Some(secret_id),
        "project must start bound",
    );

    let (status, _) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{project_id}"),
        Some(&serde_json::json!({ "source": git_source(&format!("https://git.example.test/{project_name}.git"), None) }).to_string()),
        Some(&cookie),
    )
    .await?;
    let binding_after = project_binding_secret_id(&db, project_id).await?;
    let (secret_status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/automation-secrets/{secret_id}"),
        None,
        Some(&cookie),
    )
    .await?;

    let (cleanup_status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/playbooks/projects/{project_id}"),
        None,
        Some(&cookie),
    )
    .await?;
    if secret_status != StatusCode::NO_CONTENT {
        // A RED run leaves the binding in place; deleting the project sweeps it
        // so the shared database is left clean regardless.
        let _ = request(
            &app,
            "DELETE",
            &format!("/api/v1/automation-secrets/{secret_id}"),
            None,
            Some(&cookie),
        )
        .await?;
    }

    assert_eq!(
        status,
        StatusCode::OK,
        "anonymous authentication must be accepted",
    );
    assert_eq!(
        binding_after, None,
        "anonymous authentication must clear the usage binding",
    );
    assert_eq!(
        secret_status,
        StatusCode::NO_CONTENT,
        "a cleared credential must become deletable",
    );
    assert_eq!(cleanup_status, StatusCode::NO_CONTENT, "clean up project");

    Ok(())
}

/// Defect 3: `delete_project` must lock the project row before sweeping
/// bindings, so an interleaved `update_project` cannot insert a binding the
/// sweep misses and that then outlives the project as an orphan that blocks the
/// secret forever.
#[tokio::test]
#[ignore] // Requires PostgreSQL and Redis; run with the command in this file's header.
async fn project_delete_locks_row_and_sweeps_concurrent_binding()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    require_disposable_pwa_database()?;

    let state = build_test_app_state().await?;
    let app = piping_backend::app::build_router(state);
    let db = build_test_db_pool().await?;
    grant_playbook_project_admin(&db).await?;
    let cookie = login_and_get_cookie(&app, TEST_ADMIN_USERNAME, TEST_ADMIN_PASSWORD)
        .await
        .ok_or("test admin login failed")?;
    let suffix = unique_suffix();

    let secret_id =
        create_named_secret(&app, &cookie, &format!("itest-pwa53-race-{suffix}")).await?;
    // Unbound project: the interleaved update below creates the first binding.
    let project_name = format!("itest pwa53 race project {suffix}");
    let (status, body) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(&git_project_payload(&project_name, None).to_string()),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "create race project");
    let project_id: Uuid = serde_json::from_slice::<Value>(&body)?["id"]
        .as_str()
        .ok_or("missing race project id")?
        .parse()?;

    // Hold the project row lock — the same lock `update_project` takes before it
    // reconciles its binding.
    let mut tx = db.begin().await?;
    sqlx::query("SELECT id FROM playbook_project WHERE id = $1 FOR UPDATE")
        .bind(project_id)
        .fetch_one(&mut *tx)
        .await?;

    let delete_pool = db.clone();
    let delete_task = tokio::spawn(async move {
        SqlxPlaybookRepository::new(delete_pool)
            .delete_project(project_id)
            .await
    });

    // Wait until the delete is blocked on the project row. A row-lock wait is
    // reported through `pg_stat_activity` (locktype `transactionid`), not as an
    // ungranted relation lock, so observe the backend, not `pg_locks`. Under the
    // fixed code it blocks on its initial `FOR UPDATE` (before the sweep); under
    // the buggy code it blocks on the final DELETE, having already swept.
    let mut blocked = false;
    for _ in 0..400 {
        let waiting: i64 = sqlx::query_scalar(
            "SELECT COUNT(*)::bigint FROM pg_stat_activity \
             WHERE datname = current_database() \
               AND pid <> pg_backend_pid() \
               AND wait_event_type = 'Lock' \
               AND query ILIKE '%playbook_project%'",
        )
        .fetch_one(&mut *tx)
        .await?;
        if waiting > 0 {
            blocked = true;
            break;
        }
        tokio::time::sleep(std::time::Duration::from_millis(25)).await;
    }
    assert!(
        blocked,
        "delete_project must take the project row lock before sweeping bindings",
    );

    // Simulate the interleaved update_project: insert its binding, then commit.
    sqlx::query(
        "INSERT INTO secret_usage_binding \
         (consumer_type, consumer_id, field_key, owner_scope_type, owner_scope_id, secret_id, destination) \
         SELECT $1, $2, $3, $4, $5, $6, project.source->>'url' \
         FROM playbook_project project WHERE project.id = $2",
    )
    .bind(PROJECT_CREDENTIAL_CONSUMER_TYPE)
    .bind(project_id)
    .bind(PROJECT_CREDENTIAL_FIELD_KEY)
    .bind(PROJECT_CREDENTIAL_CONSUMER_TYPE)
    .bind(project_id)
    .bind(secret_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    let deleted = delete_task.await??;
    let orphan_bindings = project_binding_count_for_secret(&db, secret_id).await?;
    let project_gone = project_id_by_name(&db, &project_name).await?.is_none();
    let (secret_status, _) = request(
        &app,
        "DELETE",
        &format!("/api/v1/automation-secrets/{secret_id}"),
        None,
        Some(&cookie),
    )
    .await?;

    assert!(deleted, "delete_project must remove the project row");
    assert!(project_gone, "the project row must be gone");
    assert_eq!(
        orphan_bindings, 0,
        "the row lock must make delete_project sweep the concurrent binding, not strand it",
    );
    assert_eq!(
        secret_status,
        StatusCode::NO_CONTENT,
        "an orphan-free delete must leave the secret deletable",
    );

    Ok(())
}

#[tokio::test]
#[ignore] // Requires PostgreSQL and Redis; run with the command in this file's header.
async fn project_create_provisions_write_only_https_credential_transactionally()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};
    use serde_json::json;

    require_disposable_pwa_database()?;

    let state = build_test_app_state().await?;
    let app = piping_backend::app::build_router(state.clone());
    let db = build_test_db_pool().await?;
    grant_playbook_project_admin(&db).await?;
    let cookie = login_and_get_cookie(&app, TEST_ADMIN_USERNAME, TEST_ADMIN_PASSWORD)
        .await
        .ok_or("test admin login failed")?;
    let suffix = unique_suffix();
    let name = format!("itest pwa53 inline credential {suffix}");
    let token = format!("ghp_{suffix}_read_only_token");

    let (status, body) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(
            &json!({
                "name": name,
                "source": {
                    "kind": "git",
                    "url": format!("https://git.example.test/{suffix}.git"),
                    "reference": "main",
                    "auth": {"kind": "anonymous"},
                },
                "new_credential": {"value": token},
            })
            .to_string(),
        ),
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "create project with a new credential: {}",
        String::from_utf8_lossy(&body)
    );
    assert!(
        !String::from_utf8_lossy(&body).contains(&token),
        "the write-only value must never appear in the project response",
    );
    let created: Value = serde_json::from_slice(&body)?;
    let project_id: Uuid = created["id"]
        .as_str()
        .ok_or("missing project id")?
        .parse()?;
    let expected_secret_id = format!("playbook-project-{project_id}");
    let secret_id: Uuid = created["source"]["auth"]["secret_id"]
        .as_str()
        .ok_or("missing generated credential id")?
        .parse()?;
    assert_eq!(created["source"]["auth"]["kind"], "https_bearer");
    assert_eq!(
        project_binding_secret_id(&db, project_id).await?,
        Some(secret_id),
        "the created credential must be the project's canonical SCM binding",
    );
    assert!(
        project_binding_is_provisioned(&db, project_id).await?,
        "the create-time credential binding must record project provisioning",
    );
    assert!(
        state
            .repositories
            .playbooks
            .project_credential_is_provisioned(project_id, secret_id)
            .await?,
        "the authoritative project, credential and binding marker must match",
    );
    assert!(
        !state
            .repositories
            .playbooks
            .project_credential_is_provisioned(project_id, Uuid::now_v7())
            .await?,
        "another credential id must not satisfy the project-owned binding",
    );

    // A no-op source update must not downgrade the authoritative marker to a
    // merely referenced credential.
    let (status, _) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{project_id}"),
        Some(&json!({"description": "marker stays project-owned"}).to_string()),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "update project without source");
    assert!(
        project_binding_is_provisioned(&db, project_id).await?,
        "an update that omits source must preserve the project-provisioned marker",
    );

    let (key, kind, is_masked, is_protected): (String, String, bool, bool) = sqlx::query_as(
        "SELECT key, kind, is_masked, is_protected FROM secrets_variable WHERE id = $1",
    )
    .bind(secret_id)
    .fetch_one(&db)
    .await?;
    assert_eq!(key, expected_secret_id);
    assert_eq!(kind, "named");
    assert!(is_masked);
    assert!(!is_protected);
    let encrypted: String =
        sqlx::query_scalar("SELECT encrypted_value FROM secrets_store WHERE secret_id = $1")
            .bind(secret_id)
            .fetch_one(&db)
            .await?;
    assert_ne!(encrypted, token, "the stored value must be encrypted");
    assert!(
        !encrypted.contains(&token),
        "the stored envelope must not contain the plaintext"
    );
    assert_eq!(
        state.services.secret_store.get_secret(secret_id).await?,
        token,
        "the credential must decode through the canonical named-secret store",
    );

    // A duplicate project name fails after the credential insert point. The
    // shared transaction must roll the credential back with the project.
    let named_before: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM secrets_variable WHERE kind = 'named'")
            .fetch_one(&db)
            .await?;
    let stored_before: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM secrets_store")
        .fetch_one(&db)
        .await?;
    let rejected_token = format!("ghp_{suffix}_rejected_token");
    let (status, rejected_body) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(
            &json!({
                "name": name,
                "source": {
                    "kind": "git",
                    "url": format!("https://git.example.test/{suffix}-duplicate.git"),
                    "reference": "main",
                    "auth": {"kind": "anonymous"},
                },
                "new_credential": {"value": rejected_token},
            })
            .to_string(),
        ),
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "duplicate project name must fail the create transaction",
    );
    assert!(!String::from_utf8_lossy(&rejected_body).contains(&rejected_token));
    let named_after: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM secrets_variable WHERE kind = 'named'")
            .fetch_one(&db)
            .await?;
    let stored_after: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM secrets_store")
        .fetch_one(&db)
        .await?;
    assert_eq!(
        (named_after, stored_after),
        (named_before, stored_before),
        "a failed project create must not leave a named secret or value behind",
    );
    let leaked_audit_rows: i64 = sqlx::query_scalar(
        "SELECT COUNT(*) FROM audit_event WHERE metadata::text LIKE '%' || $1 || '%'",
    )
    .bind(&token)
    .fetch_one(&db)
    .await?;
    assert_eq!(leaked_audit_rows, 0, "the credential must not be audited");

    // The project Create authority is enough to provision the project's own
    // credential; it grants neither global secret administration nor access to
    // an existing credential chosen by UUID.
    let author = Uuid::now_v7();
    let author_name = format!("inline-author-{}", author.simple());
    sqlx::query(
        "INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')",
    )
    .bind(author)
    .bind(&author_name)
    .bind(format!("{author_name}@example.invalid"))
    .execute(&db)
    .await?;
    sqlx::query(
        "INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2",
    )
    .bind(author)
    .bind(TEST_ADMIN_USERNAME)
    .execute(&db)
    .await?;
    sqlx::query(
        "INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects) VALUES ($1,'allow',$2,$3,$4)",
    )
    .bind(format!("{author_name}-project-create"))
    .bind(json!([Action::Create, Action::Update, Action::Read]))
    .bind(json!([ResourceType::PlaybookProject]))
    .bind(json!([format!("user:{author}")]))
    .execute(&db)
    .await?;
    let mut redis = build_test_redis().await?;
    let _: i64 = redis::cmd("INCR")
        .arg("access_control:policies:version")
        .query_async(&mut redis)
        .await?;
    let author_cookie = login_and_get_cookie(&app, &author_name, TEST_ADMIN_PASSWORD)
        .await
        .ok_or("author login failed")?;

    let (status, author_body) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(
            &json!({
                "name": format!("itest pwa53 author credential {suffix}"),
                "source": {
                    "kind": "git",
                    "url": format!("https://git.example.test/{suffix}-author.git"),
                    "reference": "main",
                    "auth": {"kind": "anonymous"},
                },
                "new_credential": {"username": "deploy", "value": format!("ghp_{suffix}_author_token")},
            })
            .to_string(),
        ),
        Some(&author_cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "a project author must provision its credential without secret administration: {}",
        String::from_utf8_lossy(&author_body)
    );
    let author_project: Value = serde_json::from_slice(&author_body)?;
    assert_eq!(author_project["source"]["auth"]["kind"], "https_basic");
    assert_eq!(author_project["source"]["auth"]["username"], "deploy");
    let author_project_id: Uuid = author_project["id"]
        .as_str()
        .ok_or("missing author project id")?
        .parse()?;
    let author_secret_id: Uuid = author_project["source"]["auth"]["secret_id"]
        .as_str()
        .ok_or("missing author credential id")?
        .parse()?;
    let author_url = format!("https://git.example.test/{suffix}-author.git");
    let (status, authority) = request(
        &app,
        "GET",
        &format!("/api/v1/playbooks/projects/{author_project_id}/source-authority"),
        None,
        Some(&author_cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::OK,
        "a scoped project author can read the non-secret authority projection",
    );
    let authority: Value = serde_json::from_slice(&authority)?;
    assert_eq!(authority["credential_provisioned"], true);

    // A same-destination rename keeps the project-provisioned credential and
    // does not require the author to hold per-secret authority.
    let (status, _) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{author_project_id}"),
        Some(&json!({"name": format!("itest pwa53 renamed {suffix}")}).to_string()),
        Some(&author_cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "rename with stored credential");
    assert_eq!(
        project_binding_secret_id(&db, author_project_id).await?,
        Some(author_secret_id),
        "rename must retain the project-owned credential",
    );
    assert_eq!(
        project_binding_destination(&db, author_project_id).await?,
        author_url,
        "rename must retain the bound destination",
    );
    assert!(project_binding_is_provisioned(&db, author_project_id).await?);

    // Moving the repository with the old scoped token is refused before any
    // write, even though the author may edit this project.
    let moved_url = format!("https://git.example.test/{suffix}-moved.git");
    let (status, _) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{author_project_id}"),
        Some(
            &json!({
                "source": {
                    "kind": "git",
                    "url": moved_url,
                    "reference": "main",
                    "auth": {"kind": "https_basic", "username": "deploy", "secret_id": author_secret_id},
                },
            })
            .to_string(),
        ),
        Some(&author_cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "a destination change with the old credential must be refused",
    );
    assert_eq!(
        project_binding_secret_id(&db, author_project_id).await?,
        Some(author_secret_id),
    );
    assert_eq!(
        project_binding_destination(&db, author_project_id).await?,
        author_url,
    );

    // Supplying a write-only replacement in the same operation rotates the
    // credential and rebinds the new destination.
    let rotated_value = format!("ghp_{suffix}_rotated_token");
    let (status, rotated_body) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{author_project_id}"),
        Some(
            &json!({
                "source": {
                    "kind": "git",
                    "url": moved_url,
                    "reference": "main",
                    "auth": {"kind": "anonymous"},
                },
                "new_credential": {"username": "deploy", "value": rotated_value},
            })
            .to_string(),
        ),
        Some(&author_cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::OK,
        "rotate credential with destination change: {}",
        String::from_utf8_lossy(&rotated_body)
    );
    assert!(!String::from_utf8_lossy(&rotated_body).contains(&rotated_value));
    let rotated_project: Value = serde_json::from_slice(&rotated_body)?;
    let rotated_secret_id: Uuid = rotated_project["source"]["auth"]["secret_id"]
        .as_str()
        .ok_or("missing rotated credential id")?
        .parse()?;
    assert_ne!(rotated_secret_id, author_secret_id);
    assert_eq!(
        project_binding_secret_id(&db, author_project_id).await?,
        Some(rotated_secret_id),
    );
    assert_eq!(
        project_binding_destination(&db, author_project_id).await?,
        moved_url,
    );
    assert!(project_binding_is_provisioned(&db, author_project_id).await?);
    assert!(
        state
            .repositories
            .playbooks
            .project_credential_is_provisioned(author_project_id, rotated_secret_id)
            .await?,
        "the new project, credential and destination must match",
    );
    sqlx::query(
        "UPDATE secret_usage_binding SET destination = $2 WHERE consumer_type = $3 AND consumer_id = $1 AND field_key = $4",
    )
    .bind(author_project_id)
    .bind("https://elsewhere.example/repo.git")
    .bind(PROJECT_CREDENTIAL_CONSUMER_TYPE)
    .bind(PROJECT_CREDENTIAL_FIELD_KEY)
    .execute(&db)
    .await?;
    assert!(
        !state
            .repositories
            .playbooks
            .project_credential_is_provisioned(author_project_id, rotated_secret_id)
            .await?,
        "a binding for another destination must not retain acquisition authority",
    );
    sqlx::query(
        "UPDATE secret_usage_binding SET destination = $2 WHERE consumer_type = $3 AND consumer_id = $1 AND field_key = $4",
    )
    .bind(author_project_id)
    .bind(&moved_url)
    .bind(PROJECT_CREDENTIAL_CONSUMER_TYPE)
    .bind(PROJECT_CREDENTIAL_FIELD_KEY)
    .execute(&db)
    .await?;

    // A failed rotation rolls the new secret back with the failed project
    // update; the old binding and destination stay authoritative.
    let duplicate_name = format!("itest pwa53 duplicate target {suffix}");
    let (status, _) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(&git_project_payload(&duplicate_name, None).to_string()),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "duplicate fixture project");
    let named_before: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM secrets_variable WHERE kind = 'named'")
            .fetch_one(&db)
            .await?;
    let stored_before: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM secrets_store")
        .fetch_one(&db)
        .await?;
    let failed_value = format!("ghp_{suffix}_failed_rotation");
    let (status, failed_body) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{author_project_id}"),
        Some(
            &json!({
                "name": duplicate_name,
                "source": {
                    "kind": "git",
                    "url": format!("https://git.example.test/{suffix}-failed.git"),
                    "reference": "main",
                    "auth": {"kind": "anonymous"},
                },
                "new_credential": {"username": "deploy", "value": failed_value},
            })
            .to_string(),
        ),
        Some(&author_cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "duplicate rename rejects rotation"
    );
    assert!(!String::from_utf8_lossy(&failed_body).contains(&failed_value));
    let named_after: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM secrets_variable WHERE kind = 'named'")
            .fetch_one(&db)
            .await?;
    let stored_after: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM secrets_store")
        .fetch_one(&db)
        .await?;
    assert_eq!(
        (named_after, stored_after),
        (named_before, stored_before),
        "a failed rotation must not leave an orphan named secret or value",
    );
    assert_eq!(
        project_binding_secret_id(&db, author_project_id).await?,
        Some(rotated_secret_id),
    );
    assert_eq!(
        project_binding_destination(&db, author_project_id).await?,
        moved_url,
    );

    let (status, _) = request(
        &app,
        "GET",
        "/api/v1/automation-secrets",
        None,
        Some(&author_cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "project create must not grant global secret administration",
    );

    let existing_secret_id =
        create_named_secret(&app, &cookie, &format!("itest-pwa53-existing-{suffix}")).await?;
    let (status, _) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(
            &git_project_payload(
                &format!("itest pwa53 author foreign credential {suffix}"),
                Some(existing_secret_id),
            )
            .to_string(),
        ),
        Some(&author_cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "an existing credential still requires its own per-secret authority",
    );

    Ok(())
}

#[tokio::test]
#[ignore] // Requires PostgreSQL and Redis; run with the command in this file's header.
async fn project_update_scopes_token_requirement_to_credential_https_reuse()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    use serde_json::json;

    require_disposable_pwa_database()?;

    let state = build_test_app_state().await?;
    let app = piping_backend::app::build_router(state);
    let db = build_test_db_pool().await?;
    grant_playbook_project_admin(&db).await?;
    let cookie = login_and_get_cookie(&app, TEST_ADMIN_USERNAME, TEST_ADMIN_PASSWORD)
        .await
        .ok_or("test admin login failed")?;
    let suffix = unique_suffix();

    // Anonymous Git keeps acquiring without a credential, so a destination
    // change does not need a token.
    let anonymous_name = format!("itest pwa53 anonymous move {suffix}");
    let (status, body) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(&git_project_payload(&anonymous_name, None).to_string()),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "create anonymous project");
    let anonymous_id: Uuid = serde_json::from_slice::<Value>(&body)?["id"]
        .as_str()
        .ok_or("missing anonymous project id")?
        .parse()?;
    let anonymous_moved = format!("https://git.example.test/{suffix}-anonymous-moved.git");
    let (status, _) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{anonymous_id}"),
        Some(
            &json!({
                "source": {
                    "kind": "git",
                    "url": anonymous_moved,
                    "reference": "main",
                    "auth": {"kind": "anonymous"},
                },
            })
            .to_string(),
        ),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "anonymous destination change");
    assert_eq!(
        project_git_source_url(&db, anonymous_id).await?.as_deref(),
        Some(anonymous_moved.as_str()),
    );

    // SSH edits retain the delegated record and do not enter the HTTPS token
    // path. Acquisition still resolves and checks that record separately.
    let ssh_name = format!("itest pwa53 ssh move {suffix}");
    let ssh_record_id = Uuid::now_v7();
    let ssh_url = format!("ssh://git@git.example.test/{suffix}-ssh.git");
    let (status, body) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(
            &json!({
                "name": ssh_name,
                "source": {
                    "kind": "git",
                    "url": ssh_url,
                    "reference": "main",
                    "auth": {"kind": "ssh_record", "ssh_record_id": ssh_record_id},
                },
            })
            .to_string(),
        ),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "create SSH project");
    let ssh_project: Value = serde_json::from_slice(&body)?;
    let ssh_id: Uuid = ssh_project["id"]
        .as_str()
        .ok_or("missing SSH project id")?
        .parse()?;
    let ssh_moved = format!("ssh://git@git.example.test/{suffix}-ssh-moved.git");
    let (status, body) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{ssh_id}"),
        Some(
            &json!({
                "source": {
                    "kind": "git",
                    "url": ssh_moved,
                    "reference": "main",
                    "auth": {"kind": "ssh_record", "ssh_record_id": ssh_record_id},
                },
            })
            .to_string(),
        ),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "SSH destination change");
    let moved: Value = serde_json::from_slice(&body)?;
    assert_eq!(moved["source"]["auth"]["kind"], "ssh_record");
    assert_eq!(
        moved["source"]["auth"]["ssh_record_id"].as_str(),
        Some(ssh_record_id.to_string().as_str()),
    );
    assert_eq!(
        project_git_source_url(&db, ssh_id).await?.as_deref(),
        Some(ssh_moved.as_str()),
    );

    // Reusing an HTTPS credential after an origin change is refused. A fresh
    // token in the same operation is the only supported replacement path.
    let https_name = format!("itest pwa53 https move {suffix}");
    let token = format!("ghp_{suffix}_https_move");
    let (status, body) = request(
        &app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(
            &json!({
                "name": https_name,
                "source": {
                    "kind": "git",
                    "url": format!("https://git.example.test/{suffix}-https.git"),
                    "reference": "main",
                    "auth": {"kind": "anonymous"},
                },
                "new_credential": {"value": token},
            })
            .to_string(),
        ),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "create HTTPS project");
    let https_project: Value = serde_json::from_slice(&body)?;
    let https_id: Uuid = https_project["id"]
        .as_str()
        .ok_or("missing HTTPS project id")?
        .parse()?;
    let https_secret_id: Uuid = https_project["source"]["auth"]["secret_id"]
        .as_str()
        .ok_or("missing HTTPS credential id")?
        .parse()?;
    let https_url = project_git_source_url(&db, https_id)
        .await?
        .ok_or("missing HTTPS project url")?;
    let (status, _) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{https_id}"),
        Some(
            &json!({
                "source": {
                    "kind": "git",
                    "url": format!("https://git.example.test/{suffix}-https-moved.git"),
                    "reference": "main",
                    "auth": {"kind": "https_bearer", "secret_id": https_secret_id},
                },
            })
            .to_string(),
        ),
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "HTTPS origin change must refuse the old scoped token",
    );
    assert_eq!(
        project_git_source_url(&db, https_id).await?.as_deref(),
        Some(https_url.as_str()),
    );
    assert_eq!(
        project_binding_secret_id(&db, https_id).await?,
        Some(https_secret_id),
    );

    // A rotate-only payload has no coherent source/auth and must fail before
    // writing a new secret.
    let named_before: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM secrets_variable WHERE kind = 'named'")
            .fetch_one(&db)
            .await?;
    let stored_before: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM secrets_store")
        .fetch_one(&db)
        .await?;
    let (status, _) = request(
        &app,
        "PATCH",
        &format!("/api/v1/playbooks/projects/{https_id}"),
        Some(
            &json!({
                "new_credential": {"value": format!("ghp_{suffix}_rotate_only")},
            })
            .to_string(),
        ),
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "rotate-only input must be rejected before old-secret authorization",
    );
    let named_after: i64 =
        sqlx::query_scalar("SELECT COUNT(*) FROM secrets_variable WHERE kind = 'named'")
            .fetch_one(&db)
            .await?;
    let stored_after: i64 = sqlx::query_scalar("SELECT COUNT(*) FROM secrets_store")
        .fetch_one(&db)
        .await?;
    assert_eq!(
        (named_after, stored_after),
        (named_before, stored_before),
        "invalid rotate-only input must not write a secret",
    );
    assert_eq!(
        project_binding_secret_id(&db, https_id).await?,
        Some(https_secret_id),
    );

    Ok(())
}
