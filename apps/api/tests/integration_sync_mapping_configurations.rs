//! Integration tests for standardized sync mapping configuration listing.
//!
//! Requires PostgreSQL and Redis (e.g. `make run-up`). Run with:
//! `cargo test --test integration_sync_mapping_configurations -- --ignored`

mod common;
#[path = "common/isolated_app.rs"]
mod isolated_app;

use std::sync::Arc;

use axum::{
    Extension,
    body::to_bytes,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

use piping_backend::api::middleware::auth::AuthContext;
use piping_backend::api::middleware::request_id::RequestId;
use piping_backend::api::rest::envelope_extractors::{Query, RequireAuthenticated};
use piping_backend::api::rest::routes::mapping_specs::{
    ListSyncMappingConfigurationsQuery, list_sync_mapping_configurations,
};
use piping_inventory_domain::access_control::domain::{Action, ResourceType};
use piping_inventory_domain::shared::list_query::SortSpec;
use piping_inventory_domain::shared::request_context::{RequestAuth, RequestContext};
use piping_sync::infrastructure::persistence::repositories::MappingConfigurationListFilters;
use piping_sync::infrastructure::persistence::repositories::mapping_configuration_repository::MappingConfigurationScope;
use piping_sync::infrastructure::persistence::{
    MappingConfigurationRepository, MappingVersionBase, SqlxMappingConfigurationRepository,
};
use piping_sync::{
    domain::{MappingRef, Provider, ProviderType},
    infrastructure::persistence::ProviderRepository,
};

use common::{
    TEST_ADMIN_USERNAME, TEST_PROVIDER_ID, build_test_db_pool, build_test_redis, ensure_test_admin,
    ensure_test_provider, ensure_test_secret,
};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis"]
async fn selective_mapping_responses_check_source_before_pagination() -> TestResult {
    let harness = isolated_app::harness("pip486_selector_visibility", 15).await?;
    let result = assert_selector_visibility(&harness).await;
    let cleanup = isolated_app::shutdown(harness).await;
    result?;
    cleanup
}

async fn assert_selector_visibility(harness: &isolated_app::Harness) -> TestResult {
    let pool = &harness.state.db_pool;
    let allowed_source = Uuid::now_v7();
    let hidden_domain = Uuid::now_v7();
    let hidden_source = Uuid::now_v7();
    for (id, domain_id) in [
        (allowed_source, allowed_source),
        (hidden_domain, hidden_domain),
        (hidden_source, hidden_domain),
    ] {
        harness
            .state
            .repositories
            .sync_providers
            .create(Provider {
                id,
                domain_id,
                name: format!("fixture-{id}"),
                provider_type: ProviderType::Netbox,
                config: json!({}),
                is_enabled: false,
            })
            .await?;
    }

    let allowed_rule = Uuid::now_v7();
    let hidden_rule = Uuid::now_v7();
    let source_kind = "virtualization.virtual-machines";
    for (source, rule, name, external_id) in [
        (hidden_source, hidden_rule, "PIP486 A", "hidden-external-id"),
        (
            allowed_source,
            allowed_rule,
            "PIP486 Z",
            "allowed-external-id",
        ),
    ] {
        sqlx::query(
            "INSERT INTO mapping_configurations \
                  (logical_id,version_id,name,source_provider_id,status,direction,conflict_mode,selection) \
             VALUES ($1,1,$2,$3,'active','pull','source_wins',$4)",
        )
        .bind(rule)
        .bind(name)
        .bind(source)
        .bind(json!({"filters": { (source_kind): {"include_ids": [external_id]} }}))
        .execute(pool)
        .await?;
    }

    let queued = Uuid::from_u128(1);
    let running = Uuid::from_u128(2);
    let terminal = Uuid::from_u128(3);
    let wire = format!("{allowed_rule}:1");
    for (id, source, version, status) in [
        (queued, allowed_source, wire.clone(), "queued"),
        (running, allowed_source, wire.clone(), "running"),
        (terminal, allowed_source, wire.clone(), "completed"),
        (
            Uuid::from_u128(4),
            allowed_source,
            format!("{allowed_rule}:2"),
            "running",
        ),
        (Uuid::from_u128(5), hidden_source, wire.clone(), "running"),
    ] {
        sqlx::query(
            "INSERT INTO sync_job (id,provider_id,mapping_version,status) VALUES ($1,$2,$3,$4)",
        )
        .bind(id)
        .bind(source)
        .bind(version)
        .bind(status)
        .execute(pool)
        .await?;
    }

    let list = "/api/v1/sync/mapping-configurations?search=PIP486&sort=name&limit=1";
    let allowed_detail = format!("/api/v1/sync/mapping-configurations/{allowed_rule}:1");
    let hidden_detail = format!("/api/v1/sync/mapping-configurations/{hidden_rule}:1");
    let allowed_by_provider =
        format!("/api/v1/providers/{allowed_source}/mapping-configurations/{allowed_rule}/1");
    let hidden_under_allowed_path =
        format!("/api/v1/providers/{allowed_source}/mapping-configurations/{hidden_rule}/1");
    let allowed_under_wrong_path =
        format!("/api/v1/providers/{hidden_source}/mapping-configurations/{allowed_rule}/1");
    let selector_ids =
        |body: &Value| body["selection"]["filters"][source_kind]["include_ids"].clone();

    let admin_list = format!("{list}&provider_id={allowed_source}");
    for path in [admin_list.as_str(), allowed_detail.as_str()] {
        let (status, body) = common::request_with_auth(
            &harness.app,
            "GET",
            path,
            None,
            Some(harness.cookie.as_str()),
            None,
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        let value: Value = serde_json::from_slice(&body)?;
        let item = if path == admin_list {
            &value["items"][0]
        } else {
            &value
        };
        assert_eq!(item["in_flight_job_count"], 2);
        assert_eq!(item["in_flight_job_id"], json!(running));
    }
    let (status, _) = common::request_with_auth(
        &harness.app,
        "GET",
        &format!("/api/v1/sync/jobs/{running}"),
        None,
        Some(harness.cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);

    for (index, grants) in [
        vec![
            json!({"effect":"allow","actions":["READ","EXECUTE","UPDATE"],"resources":["inventory:*"]}),
            json!({
                "effect":"deny","actions":["READ"],"resources":[format!("inventory:source:{hidden_source}")],
                "constraints":{"sync_domain_id":hidden_domain}
            }),
        ],
        vec![json!({
            "effect":"allow","actions":["READ"],"resources":[format!("inventory:source:{allowed_source}")]
        })],
    ].into_iter().enumerate() {
        let actor = isolated_app::LocalActor::create(harness).await?;
        let user = actor.id;

        for (grant_index, mut grant) in grants.into_iter().enumerate() {
            grant["name"] = json!(format!("PIP486 reader {index} policy {grant_index}"));
            grant["resource_types"] = json!(["inventory"]);
            grant["subjects"] = json!([format!("user:{user}")]);
            grant["enabled"] = json!(true);
            let payload = grant.to_string();
            let (status, body) = common::request_with_auth(
                &harness.app, "POST", "/api/v1/admin/access-control/policies",
                Some(payload.as_str()), Some(harness.cookie.as_str()), None,
            ).await?;
            assert!(status.is_success(), "{status}: {}", String::from_utf8_lossy(&body));
        }
        let cookie = actor.login(harness).await?;

        let get = |path: &str| {
            // The request owns its URI for the future.
            let path = path.to_owned();
            let cookie = cookie.as_str();
            async move {
                common::request_with_auth(&harness.app, "GET", &path, None, Some(cookie), None).await
            }
        };
        let (status, body) = get(list).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let page: Value = serde_json::from_slice(&body)?;
        assert_eq!(page["total"], 1);
        assert_eq!(page["items"].as_array().map(Vec::len), Some(1));
        assert_eq!(page["items"][0]["logical_id"], json!(allowed_rule));
        assert_eq!(selector_ids(&page["items"][0]), json!(["allowed-external-id"]));
        if index == 0 {
            assert_eq!(page["items"][0]["in_flight_job_count"], 2);
            assert_eq!(page["items"][0]["in_flight_job_id"], json!(running));
        } else {
            assert_eq!(page["items"][0]["in_flight_job_count"], 0);
            assert!(page["items"][0].get("in_flight_job_id").is_none());
        }
        for (path, expected) in [
            (allowed_detail.as_str(), StatusCode::OK),
            (allowed_by_provider.as_str(), StatusCode::OK),
            (hidden_detail.as_str(), StatusCode::NOT_FOUND),
            (hidden_under_allowed_path.as_str(), StatusCode::NOT_FOUND),
            (allowed_under_wrong_path.as_str(), StatusCode::NOT_FOUND),
        ] {
            let (status, body) = get(path).await?;
            assert_eq!(status, expected, "{path}: {}", String::from_utf8_lossy(&body));
            if status == StatusCode::OK {
                let value: Value = serde_json::from_slice(&body)?;
                assert_eq!(selector_ids(&value), json!(["allowed-external-id"]));
                if path == allowed_detail {
                    if index == 0 {
                        assert_eq!(value["in_flight_job_count"], 2);
                        assert_eq!(value["in_flight_job_id"], json!(running));
                    } else {
                        assert_eq!(value["in_flight_job_count"], 0);
                        assert!(value.get("in_flight_job_id").is_none());
                    }
                }
            } else {
                assert!(!String::from_utf8_lossy(&body).contains("hidden-external-id"));
            }
        }
        for (source, expected) in [(allowed_source, 1), (hidden_source, 0)] {
            let (status, body) = get(&format!("/api/v1/providers/{source}/mapping-configurations")).await?;
            assert_eq!(status, StatusCode::OK);
            let page: Value = serde_json::from_slice(&body)?;
            assert_eq!(page["items"].as_array().map(Vec::len), Some(expected));
            if expected == 1 {
                assert_eq!(selector_ids(&page["items"][0]), json!(["allowed-external-id"]));
            }
        }

        if index == 0 {
            let (status, _) = get(&format!("/api/v1/sync/jobs/{}", Uuid::from_u128(5))).await?;
            assert_eq!(status, StatusCode::FORBIDDEN);
            let (status, body) = common::request_with_auth(
                &harness.app, "PATCH", &hidden_detail, Some(r#"{"name":"not visible"}"#), Some(cookie.as_str()), None,
            ).await?;
            assert_eq!(status, StatusCode::NOT_FOUND);
            assert!(!String::from_utf8_lossy(&body).contains("hidden-external-id"));

            let (status, body) = get(&format!("/api/v1/providers/{hidden_source}/sample-record?model={source_kind}")).await?;
            assert_eq!(status, StatusCode::FORBIDDEN);
            assert!(!String::from_utf8_lossy(&body).contains("hidden-external-id"));
        }
    }
    sqlx::query("UPDATE sync_job SET status = 'completed' WHERE id = ANY($1)")
        .bind(vec![queued, running])
        .execute(pool)
        .await?;
    let (status, body) = common::request_with_auth(
        &harness.app,
        "GET",
        &allowed_detail,
        None,
        Some(harness.cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let value: Value = serde_json::from_slice(&body)?;
    assert_eq!(value["in_flight_job_count"], 0);
    assert_eq!(value.get("in_flight_job_id"), Some(&Value::Null));
    let (status, _) = common::request_with_auth(
        &harness.app,
        "GET",
        &format!("/api/v1/sync/jobs/{running}"),
        None,
        Some(harness.cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    Ok(())
}

#[tokio::test]
#[ignore] // Requires PostgreSQL and Redis; run with: cargo test --test integration_sync_mapping_configurations -- --ignored
async fn sync_mapping_list_honors_logical_id_sort_filter_and_rejects_bad_sort()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let state = build_test_state_without_migrations()
        .await
        .expect("build app state");
    seed_mapping_configuration_rows(&state.db_pool)
        .await
        .expect("seed mapping configurations");
    let provider_id = Uuid::parse_str(TEST_PROVIDER_ID).expect("provider uuid");

    let rows = state
        .repositories
        .sync_mapping_configurations
        .list_for_provider_logical_id(
            MappingConfigurationScope {
                provider_id: Some(provider_id),
                logical_id: Some(logical_a()?),
                ..Default::default()
            },
            &MappingConfigurationListFilters::default(),
            Some(&SortSpec {
                key: "versions".to_string(),
                descending: false,
            }),
            20,
            0,
        )
        .await
        .expect("repository list_for_provider_logical_id");
    assert_eq!(rows.len(), 2);

    let total = state
        .repositories
        .sync_mapping_configurations
        .count_for_provider_logical_id(
            provider_id,
            logical_a()?,
            &MappingConfigurationListFilters::default(),
        )
        .await
        .expect("repository count_for_provider_logical_id");
    assert_eq!(total, 2);

    state
        .repositories
        .sync_mapping_configurations
        .get_document(logical_a()?, 1)
        .await
        .expect("repository get_document");
    state
        .repositories
        .sync_mapping_configurations
        .list_versions_for_logical_id(logical_a()?)
        .await
        .expect("repository list_versions_for_logical_id");

    let auth = build_test_auth_context(&state.db_pool).await?;
    let request_context = RequestContext::new(
        auth.user_id,
        auth.auth_method.clone(),
        None,
        "test-sync-mapping-configurations".to_string(),
        RequestAuth {
            oidc_groups: auth.oidc_groups.clone(),
            api_token_scopes: auth.api_token_scopes.clone(),
            api_token_scope_resource_override: auth.api_token_scope_resource_override.clone(),
        },
    );
    state
        .services
        .policy_evaluation
        .ensure_access(
            &request_context,
            Action::Read,
            ResourceType::Inventory,
            None,
        )
        .await
        .expect("policy evaluation should allow sync mapping list");
    for row in &rows {
        let document = state
            .repositories
            .sync_mapping_configurations
            .get_document(row.logical_id, row.version_id)
            .await
            .expect("repository get_document during handler loop")
            .expect("handler loop document exists");
        let versions = state
            .repositories
            .sync_mapping_configurations
            .list_versions_for_logical_id(row.logical_id)
            .await
            .expect("repository list_versions during handler loop");
        let is_latest = versions
            .iter()
            .map(|configuration| configuration.version_id)
            .max()
            .map(|latest| latest == row.version_id)
            .unwrap_or(false);
        assert_eq!(document.reference.version_id, row.version_id);
        assert_eq!(document.reference.logical_id, row.logical_id);
        assert_eq!(
            is_latest,
            row.version_id
                == rows
                    .iter()
                    .filter(|candidate| candidate.logical_id == row.logical_id)
                    .map(|candidate| candidate.version_id)
                    .max()
                    .unwrap_or(row.version_id)
        );
    }

    let auth_context = Extension(auth);

    let asc = get_json(
        &state,
        auth_context.clone(),
        ListSyncMappingConfigurationsQuery {
            provider_id: Some(TEST_PROVIDER_ID.to_string()),
            logical_id: Some(logical_a()?.to_string()),
            search: None,
            direction: None,
            sort: Some("versions".to_string()),
            order: Some("asc".to_string()),
            limit: 20,
            offset: 0,
        },
    )
    .await?;
    let desc = get_json(
        &state,
        auth_context.clone(),
        ListSyncMappingConfigurationsQuery {
            provider_id: Some(TEST_PROVIDER_ID.to_string()),
            logical_id: Some(logical_a()?.to_string()),
            search: None,
            direction: None,
            sort: Some("versions".to_string()),
            order: Some("desc".to_string()),
            limit: 20,
            offset: 0,
        },
    )
    .await?;
    let pull = get_json(
        &state,
        auth_context.clone(),
        ListSyncMappingConfigurationsQuery {
            provider_id: Some(TEST_PROVIDER_ID.to_string()),
            logical_id: Some(logical_a()?.to_string()),
            search: None,
            direction: Some("pull".to_string()),
            sort: None,
            order: None,
            limit: 20,
            offset: 0,
        },
    )
    .await?;
    let push = get_json(
        &state,
        auth_context.clone(),
        ListSyncMappingConfigurationsQuery {
            provider_id: Some(TEST_PROVIDER_ID.to_string()),
            logical_id: Some(logical_a()?.to_string()),
            search: None,
            direction: Some("push".to_string()),
            sort: None,
            order: None,
            limit: 20,
            offset: 0,
        },
    )
    .await?;

    assert_eq!(extract_versions(&asc), vec![1, 2]);
    assert_eq!(extract_versions(&desc), vec![2, 1]);
    assert_eq!(asc.get("total").and_then(Value::as_u64), Some(2));
    assert_eq!(desc.get("total").and_then(Value::as_u64), Some(2));
    assert_eq!(pull.get("total").and_then(Value::as_u64), Some(1));
    assert_eq!(push.get("total").and_then(Value::as_u64), Some(1));
    assert_eq!(extract_versions(&pull), vec![1]);
    assert_eq!(extract_versions(&push), vec![2]);

    let (status, body) = invoke_list(
        &state,
        auth_context,
        ListSyncMappingConfigurationsQuery {
            provider_id: Some(TEST_PROVIDER_ID.to_string()),
            logical_id: Some(logical_a()?.to_string()),
            search: None,
            direction: None,
            sort: Some("__bad__".to_string()),
            order: Some("asc".to_string()),
            limit: 20,
            offset: 0,
        },
    )
    .await
    .expect("bad sort request");
    assert_eq!(status, StatusCode::BAD_REQUEST);
    let payload: Value = serde_json::from_slice(&body).expect("bad sort json");
    assert_eq!(
        payload.get("message").and_then(Value::as_str),
        Some("Invalid sort key \"__bad__\"")
    );
    use piping_sync::domain::AbsencePolicy;
    let repo = &state.repositories.sync_mapping_configurations;
    let first = repo.get(logical_a()?, 2).await?.expect("active version");
    assert_eq!(first.absence_policy, AbsencePolicy::RetainAndReport);
    let mut next = first.clone();
    next.version_id = 3;
    next.absence_policy = AbsencePolicy::DeleteSourceOwned;
    repo.insert_new_version(&next, &[], &[], MappingVersionBase::FromVersion(2))
        .await?;
    let stored = repo
        .get_document(logical_a()?, 3)
        .await?
        .expect("new version");
    assert_eq!(stored.absence_policy, AbsencePolicy::DeleteSourceOwned);
    assert_eq!(
        repo.get_document(logical_a()?, 1)
            .await?
            .expect("old version")
            .absence_policy,
        AbsencePolicy::RetainAndReport
    );
    let mut clone = next.clone();
    clone.version_id = 4;
    repo.insert_new_version(&clone, &[], &[], MappingVersionBase::FromVersion(3))
        .await?;
    assert_eq!(
        repo.get(logical_a()?, 4)
            .await?
            .expect("cloned version")
            .absence_policy,
        AbsencePolicy::DeleteSourceOwned
    );
    Ok(())
}

async fn get_json(
    state: &piping_backend::app::AppState,
    auth_context: Extension<AuthContext>,
    query: ListSyncMappingConfigurationsQuery,
) -> Result<Value, Box<dyn std::error::Error + Send + Sync>> {
    let (status, body) = invoke_list(state, auth_context, query)
        .await
        .map_err(|e| format!("request: {e}"))?;
    let body_text = String::from_utf8_lossy(&body);
    assert_eq!(
        status,
        StatusCode::OK,
        "unexpected status for sync mapping list: {body_text}"
    );
    Ok(serde_json::from_slice(&body).map_err(|e| format!("json body: {e}"))?)
}

async fn invoke_list(
    state: &piping_backend::app::AppState,
    auth_context: Extension<AuthContext>,
    query: ListSyncMappingConfigurationsQuery,
) -> Result<(StatusCode, Vec<u8>), Box<dyn std::error::Error + Send + Sync>> {
    let response = list_sync_mapping_configurations(
        State(state.clone()),
        Extension(RequestId("test-sync-mapping-configurations".to_string())),
        RequireAuthenticated(auth_context),
        HeaderMap::new(),
        Query(query),
    )
    .await
    .into_response();
    let status = response.status();
    let body = to_bytes(response.into_body(), usize::MAX).await?;
    Ok((status, body.to_vec()))
}

fn extract_versions(payload: &Value) -> Vec<i64> {
    payload
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|item| item.get("version_id").and_then(Value::as_i64))
        .collect()
}

async fn seed_mapping_configuration_rows(
    pool: &PgPool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let provider_id = Uuid::parse_str(TEST_PROVIDER_ID)?;
    let logical_a = logical_a()?;
    let logical_b = logical_b()?;

    sqlx::query(
        r#"
        INSERT INTO mapping_configurations (
            logical_id,
            version_id,
            name,
            description,
            source_provider_id,
            target_provider_id,
            status,
            direction,
            conflict_mode,
            created_by
        ) VALUES
            ($1, 1, 'Alpha mapping', 'smoke row v1', $3, $3, 'draft', 'pull', 'source_wins', NULL),
            ($1, 2, 'Beta mapping', 'smoke row v2', $3, $3, 'active', 'push', 'field_level', NULL),
            ($2, 1, 'Gamma mapping', 'smoke row v3', $3, $3, 'active', 'bidirectional', 'target_wins', NULL)
        "#,
    )
    .bind(logical_a)
    .bind(logical_b)
    .bind(provider_id)
    .execute(pool)
    .await?;

    Ok(())
}

fn logical_a() -> Result<Uuid, Box<dyn std::error::Error + Send + Sync>> {
    Ok(Uuid::parse_str("11111111-1111-4111-8111-111111111111")
        .map_err(|e| format!("logical_a uuid: {e}"))?)
}

fn logical_b() -> Result<Uuid, Box<dyn std::error::Error + Send + Sync>> {
    Ok(Uuid::parse_str("22222222-2222-4222-8222-222222222222")
        .map_err(|e| format!("logical_b uuid: {e}"))?)
}

async fn build_test_auth_context(
    pool: &PgPool,
) -> Result<AuthContext, Box<dyn std::error::Error + Send + Sync>> {
    let user_id = sqlx::query_scalar::<_, Uuid>(
        r#"
        SELECT id
        FROM identity_user
        WHERE username = $1
        "#,
    )
    .bind(TEST_ADMIN_USERNAME)
    .fetch_one(pool)
    .await
    .map_err(|e| format!("load test admin id: {e}"))?;

    Ok(AuthContext {
        user_id: Some(user_id),
        auth_method: "session".to_string(),
        ..AuthContext::anonymous()
    })
}

async fn build_test_state_without_migrations()
-> Result<piping_backend::app::AppState, Box<dyn std::error::Error + Send + Sync>> {
    let mut settings = piping_inventory_domain::config::load_settings()?;
    if settings.database.url.trim().is_empty() {
        settings.database.url = common::database_url();
    }
    if settings.redis.url.trim().is_empty() {
        settings.redis.url = common::redis_url(None)?;
    }
    settings.secrets.cipher.key_material_ref =
        "inline:MDEyMzQ1Njc4OWFiY2RlZjAxMjM0NTY3ODlhYmNkZWY=".to_string();
    settings.security.allow_weak_dev_secrets = true;
    let password_pepper = settings.auth.password_pepper.clone();
    let run_mode = settings.run_mode;
    let settings = Arc::new(settings);
    settings.validate_for_mode(run_mode)?;

    let db_pool = build_test_db_pool().await?;
    ensure_identity_group_membership_schema(&db_pool).await?;
    ensure_mapping_configuration_schema(&db_pool).await?;
    sqlx::query(
        r#"
        DELETE FROM mapping_configurations
        WHERE logical_id IN ($1, $2)
        "#,
    )
    .bind(logical_a()?)
    .bind(logical_b()?)
    .execute(&db_pool)
    .await?;
    ensure_test_admin(&db_pool, &password_pepper).await?;
    ensure_test_provider(&db_pool).await?;
    ensure_test_secret(&db_pool).await?;
    let redis = build_test_redis().await?;
    let state = piping_backend::app::AppState::build(settings, db_pool, redis).await?;
    Ok(state)
}

async fn ensure_mapping_configuration_schema(
    pool: &PgPool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let exists: bool = sqlx::query_scalar(
        r#"
        SELECT EXISTS (
            SELECT 1
            FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'mapping_configurations'
        )
        "#,
    )
    .fetch_one(pool)
    .await?;

    if exists {
        return Ok(());
    }

    // Schema is provisioned by the consolidated baseline; apply it if a bare
    // pool slipped through without migrations.
    piping_inventory_domain::inventory::infrastructure::migrations::run_migrations(pool).await?;

    Ok(())
}

async fn ensure_identity_group_membership_schema(
    pool: &PgPool,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let exists: bool = sqlx::query_scalar(
        r#"
        SELECT EXISTS (
            SELECT 1
            FROM information_schema.tables
            WHERE table_schema = 'public' AND table_name = 'identity_group_membership'
        )
        "#,
    )
    .fetch_one(pool)
    .await?;

    if exists {
        return Ok(());
    }

    // Schema is provisioned by the consolidated baseline; apply it if a bare
    // pool slipped through without migrations.
    piping_inventory_domain::inventory::infrastructure::migrations::run_migrations(pool).await?;

    Ok(())
}

async fn seed_http_rule(
    pool: &PgPool,
    reference: MappingRef,
    source_provider_id: Uuid,
    source_entity: &str,
    target_entity: &str,
    target_fields: &[&str],
) -> TestResult {
    sqlx::query(
        "INSERT INTO mapping_configurations \
         (logical_id, version_id, name, source_provider_id, status, direction, conflict_mode) \
         VALUES ($1, $2, 'activation-authority-http', $3, 'active', 'pull', 'source_wins')",
    )
    .bind(reference.logical_id)
    .bind(reference.version_id)
    .bind(source_provider_id)
    .execute(pool)
    .await?;
    let entity_mapping_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO entity_mappings \
         (id, mapping_config_logical_id, mapping_config_version_id, \
          source_entity, target_entity, enabled) \
         VALUES ($1, $2, $3, $4, $5, true)",
    )
    .bind(entity_mapping_id)
    .bind(reference.logical_id)
    .bind(reference.version_id)
    .bind(source_entity)
    .bind(target_entity)
    .execute(pool)
    .await?;
    for target_field in target_fields {
        sqlx::query(
            "INSERT INTO field_mappings \
             (id, entity_mapping_id, source_field, target_field, forward_transform) \
             VALUES ($1, $2, $3, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(entity_mapping_id)
        .bind(*target_field)
        .bind(json!({"op": "identity", "args": [{"field": *target_field}]}))
        .execute(pool)
        .await?;
    }
    Ok(())
}

async fn seed_http_binding(
    pool: &PgPool,
    domain_id: Uuid,
    source_entity: &str,
    external_id: &str,
    target_entity: &str,
    local_id: Uuid,
) -> TestResult {
    sqlx::query(
        "INSERT INTO sync_inventory_binding \
         (domain_id, source_entity, external_id, target_entity, local_id) \
         VALUES ($1, $2, $3, $4, $5)",
    )
    .bind(domain_id)
    .bind(source_entity)
    .bind(external_id)
    .bind(target_entity)
    .bind(local_id)
    .execute(pool)
    .await?;
    Ok(())
}

fn activation_patch(source_entity: &str, target_entity: &str, fields: &[&str]) -> Value {
    json!({
        "entity_mappings": [{
            "source_entity": source_entity,
            "target_entity": target_entity,
            "enabled": true,
            "field_mappings": fields.iter().map(|field| json!({
                "source_field": field,
                "target_field": field,
                "forward_transform": {"op": "identity", "args": [{"field": field}]},
            })).collect::<Vec<_>>(),
        }],
    })
}

/// HTTP activation fixture: a proven field overlap returns a value-free 409 and
/// never publishes the refused version; the previous active version stays.
#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis"]
async fn activation_field_authority_returns_value_free_conflict_and_keeps_prior_version()
-> TestResult {
    let harness = isolated_app::harness("pip469_activation_http", 43).await?;
    let result = assert_activation_field_authority_http(&harness).await;
    let cleanup = isolated_app::shutdown(harness).await;
    result?;
    cleanup
}

async fn assert_activation_field_authority_http(harness: &isolated_app::Harness) -> TestResult {
    let pool = &harness.state.db_pool;
    let source_domain = Uuid::now_v7();
    let foreign_domain = Uuid::now_v7();
    for (id, name, kind) in [
        (
            source_domain,
            "activation-http-source",
            ProviderType::Netbox,
        ),
        (
            foreign_domain,
            "activation-http-foreign",
            ProviderType::Proxmox,
        ),
    ] {
        harness
            .state
            .repositories
            .sync_providers
            .create(Provider {
                id,
                domain_id: id,
                name: name.into(),
                provider_type: kind,
                config: json!({}),
                is_enabled: true,
            })
            .await?;
    }

    let target = "piping.inventory.virtualmachine";
    let source_entity = "virtualization.virtual-machines";
    let shared_local_id = Uuid::now_v7();
    let logical_id = Uuid::now_v7();
    let foreign_logical_id = Uuid::now_v7();
    seed_http_rule(
        pool,
        MappingRef::new(logical_id, 1),
        source_domain,
        source_entity,
        target,
        &["name"],
    )
    .await?;
    seed_http_rule(
        pool,
        MappingRef::new(foreign_logical_id, 1),
        foreign_domain,
        "pve.qemu-vms",
        target,
        &["vcpus"],
    )
    .await?;
    seed_http_binding(
        pool,
        source_domain,
        source_entity,
        "vm-1",
        target,
        shared_local_id,
    )
    .await?;
    seed_http_binding(
        pool,
        foreign_domain,
        "pve.qemu-vms",
        "pve-1",
        target,
        shared_local_id,
    )
    .await?;

    // A disjoint own version change publishes.
    let payload = activation_patch(source_entity, target, &["name", "comments"]).to_string();
    let (status, body) = common::request_with_auth(
        &harness.app,
        "PATCH",
        &format!("/api/v1/sync/mapping-configurations/{logical_id}:1"),
        Some(payload.as_str()),
        Some(harness.cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&body)
    );

    // Adding the foreign field on the same shared row is a value-free 409.
    let payload =
        activation_patch(source_entity, target, &["name", "comments", "vcpus"]).to_string();
    let (status, body) = common::request_with_auth(
        &harness.app,
        "PATCH",
        &format!("/api/v1/sync/mapping-configurations/{logical_id}:2"),
        Some(payload.as_str()),
        Some(harness.cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::CONFLICT);
    let body_text = String::from_utf8_lossy(&body);
    assert!(
        body_text.contains("sync.mapping_field_authority_conflict"),
        "{body_text}"
    );
    assert!(
        !body_text.contains("vcpus")
            && !body_text.contains("pve")
            && !body_text.contains(&foreign_domain.to_string()),
        "the refusal must not disclose foreign fields or sources: {body_text}"
    );

    let versions: Vec<(i32, String)> = sqlx::query_as(
        "SELECT version_id, status FROM mapping_configurations \
         WHERE logical_id = $1 ORDER BY version_id",
    )
    .bind(logical_id)
    .fetch_all(pool)
    .await?;
    assert_eq!(
        versions,
        vec![(1, "retired".to_string()), (2, "active".to_string())],
        "the refused version must not replace the current active head; the superseded v1 stays historical"
    );

    Ok(())
}

/// A fresh PATCH based on a retired version must not recreate a revoked field
/// list. The persistence owner compares the requested base with the active head
/// inside the publication transaction.
#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis"]
async fn patch_to_retired_mapping_version_is_refused() -> TestResult {
    let harness = isolated_app::harness("pip486_rule_head_patch", 44).await?;
    let result = assert_retired_patch_refused(&harness).await;
    let cleanup = isolated_app::shutdown(harness).await;
    result?;
    cleanup
}

async fn assert_retired_patch_refused(harness: &isolated_app::Harness) -> TestResult {
    let pool = &harness.state.db_pool;
    let provider = Uuid::now_v7();
    harness
        .state
        .repositories
        .sync_providers
        .create(Provider {
            id: provider,
            domain_id: provider,
            name: "rule-head-patch".into(),
            provider_type: ProviderType::Netbox,
            config: json!({"sync_mode": "pull_only"}),
            is_enabled: true,
        })
        .await?;

    let target = "piping.inventory.virtualmachine";
    let source = "virtualization.virtual-machines";
    let logical_id = Uuid::now_v7();
    seed_http_rule(
        pool,
        MappingRef::new(logical_id, 1),
        provider,
        source,
        target,
        &["name"],
    )
    .await?;
    let repository = SqlxMappingConfigurationRepository::new(pool.clone());
    repository.retire(logical_id, 1, provider).await?;
    seed_http_rule(
        pool,
        MappingRef::new(logical_id, 2),
        provider,
        source,
        target,
        &["vcpus"],
    )
    .await?;

    let (status, body) = common::request_with_auth(
        &harness.app,
        "PATCH",
        &format!("/api/v1/sync/mapping-configurations/{logical_id}:1"),
        Some("{}"),
        Some(harness.cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::CONFLICT);
    let body_text = String::from_utf8_lossy(&body);
    assert!(
        body_text.contains("sync.mapping_revision_conflict"),
        "{body_text}"
    );
    assert!(
        !body_text.contains("name") && !body_text.contains("vcpus"),
        "the refusal must not expose a field list: {body_text}"
    );

    let versions: Vec<(i32, String)> = sqlx::query_as(
        "SELECT version_id, status FROM mapping_configurations \
         WHERE logical_id = $1 ORDER BY version_id",
    )
    .bind(logical_id)
    .fetch_all(pool)
    .await?;
    assert_eq!(
        versions,
        vec![(1, "retired".to_string()), (2, "active".to_string())],
        "a stale patch must not publish a new head"
    );

    let (status, _) = common::request_with_auth(
        &harness.app,
        "DELETE",
        &format!("/api/v1/sync/mapping-configurations/{logical_id}:1"),
        None,
        Some(harness.cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "deleting a historical version must stay opaque"
    );
    let current: (i32, String) = sqlx::query_as(
        "SELECT version_id, status FROM mapping_configurations \
         WHERE logical_id = $1 AND status = 'active'",
    )
    .bind(logical_id)
    .fetch_one(pool)
    .await?;
    assert_eq!(
        current,
        (2, "active".to_string()),
        "deleting history must not retire the current record"
    );

    let body = json!({
        "name": "provider-version",
        "source_provider_id": provider,
        "target": {"kind": "local_inventory"},
        "direction": "pull",
        "conflict_mode": "source_wins",
        "entity_mappings": [{
            "source_entity": source,
            "target_entity": target,
            "field_mappings": [{
                "source_field": "name",
                "target_field": "name",
                "forward_transform": {"op": "identity", "args": [{"field": "name"}]},
            }],
        }],
    })
    .to_string();
    let path = format!("/api/v1/providers/{provider}/mapping-configurations/{logical_id}/versions");
    let (status, _) = common::request_with_auth(
        &harness.app,
        "POST",
        &path,
        Some(body.as_str()),
        Some(harness.cookie.as_str()),
        None,
    )
    .await?;
    assert!(
        status.is_client_error(),
        "the provider version endpoint must require expected_version"
    );
    let (status, response_body) = common::request_with_auth(
        &harness.app,
        "POST",
        &format!("{path}?expected_version=1"),
        Some(body.as_str()),
        Some(harness.cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(
        String::from_utf8_lossy(&response_body).contains("sync.mapping_revision_conflict"),
        "a stale provider base must be refused by the same owner"
    );
    let (status, _) = common::request_with_auth(
        &harness.app,
        "POST",
        &format!("{path}?expected_version=2"),
        Some(body.as_str()),
        Some(harness.cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "the latest editable base must publish the next head"
    );
    let versions: Vec<(i32, String)> = sqlx::query_as(
        "SELECT version_id, status FROM mapping_configurations \
         WHERE logical_id = $1 ORDER BY version_id",
    )
    .bind(logical_id)
    .fetch_all(pool)
    .await?;
    assert_eq!(
        versions,
        vec![
            (1, "retired".to_string()),
            (2, "retired".to_string()),
            (3, "active".to_string())
        ],
        "the provider version path must retire the previous active head"
    );

    Ok(())
}

/// Source Read is not a mutation grant. A readable mapping with a denied
/// addressed Update/Delete cannot be retired or replaced, while another source
/// with the same global capability still works.
#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis"]
async fn addressed_source_mutation_denies_retire_and_replacement() -> TestResult {
    let harness = isolated_app::harness("pip486_addressed_mutation", 45).await?;
    let result = assert_addressed_source_mutation(&harness).await;
    let cleanup = isolated_app::shutdown(harness).await;
    result?;
    cleanup
}

async fn assert_addressed_source_mutation(harness: &isolated_app::Harness) -> TestResult {
    let pool = &harness.state.db_pool;
    let denied_provider = Uuid::now_v7();
    let allowed_provider = Uuid::now_v7();
    for (id, name) in [
        (denied_provider, "addressed-denied"),
        (allowed_provider, "addressed-allowed"),
    ] {
        harness
            .state
            .repositories
            .sync_providers
            .create(Provider {
                id,
                domain_id: id,
                name: name.into(),
                provider_type: ProviderType::Netbox,
                config: json!({"sync_mode": "pull_only"}),
                is_enabled: true,
            })
            .await?;
    }

    let target = "piping.inventory.virtualmachine";
    let source = "virtualization.virtual-machines";
    let denied_logical = Uuid::now_v7();
    let allowed_logical = Uuid::now_v7();
    seed_http_rule(
        pool,
        MappingRef::new(denied_logical, 1),
        denied_provider,
        source,
        target,
        &["name"],
    )
    .await?;
    seed_http_rule(
        pool,
        MappingRef::new(allowed_logical, 1),
        allowed_provider,
        source,
        target,
        &["name"],
    )
    .await?;

    let actor = isolated_app::LocalActor::create(harness).await?;
    let user = actor.id;

    for (index, mut grant) in [
        json!({
            "effect": "allow",
            "actions": ["READ", "CREATE", "UPDATE", "DELETE"],
            "resources": ["inventory:*"],
        }),
        json!({
            "effect": "deny",
            "actions": ["CREATE", "UPDATE", "DELETE"],
            "resources": [format!("inventory:source:{denied_provider}")],
            "constraints": {"sync_domain_id": denied_provider},
        }),
    ]
    .into_iter()
    .enumerate()
    {
        grant["name"] = json!(format!("PIP486 addressed mutation {index}"));
        grant["resource_types"] = json!(["inventory"]);
        grant["subjects"] = json!([format!("user:{user}")]);
        grant["enabled"] = json!(true);
        let payload = grant.to_string();
        let (status, body) = common::request_with_auth(
            &harness.app,
            "POST",
            "/api/v1/admin/access-control/policies",
            Some(payload.as_str()),
            Some(harness.cookie.as_str()),
            None,
        )
        .await?;
        assert!(
            status.is_success(),
            "{status}: {}",
            String::from_utf8_lossy(&body)
        );
    }
    let cookie = actor.login(harness).await?;

    let detail = format!("/api/v1/sync/mapping-configurations/{denied_logical}:1");
    let (status, _) = common::request_with_auth(
        &harness.app,
        "GET",
        &detail,
        None,
        Some(cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::OK,
        "the source must stay readable before testing mutation denial"
    );

    let provider_delete =
        format!("/api/v1/providers/{denied_provider}/mapping-configurations/{denied_logical}/1");
    for (method, path) in [
        ("DELETE", detail.as_str()),
        ("DELETE", provider_delete.as_str()),
    ] {
        let (status, _) = common::request_with_auth(
            &harness.app,
            method,
            path,
            None,
            Some(cookie.as_str()),
            None,
        )
        .await?;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "{method} {path} must refuse addressed source mutation, got {status}"
        );
    }
    let denied_status: String = sqlx::query_scalar(
        "SELECT status FROM mapping_configurations WHERE logical_id = $1 AND version_id = 1",
    )
    .bind(denied_logical)
    .fetch_one(pool)
    .await?;
    assert_eq!(denied_status, "active", "a denied retire must not act");

    let body = json!({
        "name": "addressed-version",
        "source_provider_id": denied_provider,
        "target": {"kind": "local_inventory"},
        "direction": "pull",
        "conflict_mode": "source_wins",
        "entity_mappings": [{
            "source_entity": source,
            "target_entity": target,
            "field_mappings": [{
                "source_field": "name",
                "target_field": "name",
                "forward_transform": {"op": "identity", "args": [{"field": "name"}]},
            }],
        }],
    })
    .to_string();
    let (status, _) = common::request_with_auth(
        &harness.app,
        "PATCH",
        &detail,
        Some("{}"),
        Some(cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "a denied addressed Update must not publish from PATCH"
    );
    let post_path = format!(
        "/api/v1/providers/{denied_provider}/mapping-configurations/{denied_logical}/versions?expected_version=1"
    );
    let (status, _) = common::request_with_auth(
        &harness.app,
        "POST",
        &post_path,
        Some(body.as_str()),
        Some(cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "a denied addressed Update must not publish from provider POST"
    );
    let create_body = json!({
        "provider_id": denied_provider,
        "name": "addressed-create",
        "target": {"kind": "local_inventory"},
        "direction": "pull",
        "conflict_mode": "source_wins",
        "entity_mappings": [{
            "source_entity": source,
            "target_entity": target,
            "field_mappings": [{
                "source_field": "name",
                "target_field": "name",
                "forward_transform": {"op": "identity", "args": [{"field": "name"}]},
            }],
        }],
    })
    .to_string();
    let (status, _) = common::request_with_auth(
        &harness.app,
        "POST",
        "/api/v1/sync/mapping-configurations",
        Some(create_body.as_str()),
        Some(cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "a denied addressed Create must not publish a new rule"
    );
    let created: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM mapping_configurations WHERE name = 'addressed-create'",
    )
    .fetch_one(pool)
    .await?;
    assert_eq!(created, 0, "denied create must not insert a mapping");
    let versions: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mapping_configurations WHERE logical_id = $1")
            .bind(denied_logical)
            .fetch_one(pool)
            .await?;
    assert_eq!(versions, 1, "denied mutations must not add a version");

    let allowed_detail = format!("/api/v1/sync/mapping-configurations/{allowed_logical}:1");
    let (status, body) = common::request_with_auth(
        &harness.app,
        "PATCH",
        &allowed_detail,
        Some("{}"),
        Some(cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "an allowed source must still publish: {}",
        String::from_utf8_lossy(&body)
    );
    let allowed_versions: Vec<(i32, String)> = sqlx::query_as(
        "SELECT version_id, status FROM mapping_configurations \
         WHERE logical_id = $1 ORDER BY version_id",
    )
    .bind(allowed_logical)
    .fetch_all(pool)
    .await?;
    assert_eq!(
        allowed_versions,
        vec![(1, "retired".to_string()), (2, "active".to_string())]
    );

    Ok(())
}
