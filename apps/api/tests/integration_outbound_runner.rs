mod common;

#[path = "common/isolated_app.rs"]
mod isolated_app;
#[path = "common/project_workspace.rs"]
mod project_workspace;

use axum::{
    Router,
    body::{Body, to_bytes},
    http::{Request, StatusCode},
    response::Response,
};
use piping_backend::contexts::playbooks::{
    domain::{InventorySelection, PlaybookCancelOutcome},
    infrastructure::persistence::{
        CreateRunGroupCallbackTokenRecord, LeaseQueuedRunsRecord, PlaybookRepository,
        RunLeaseQueue, SqlxPlaybookRepository, StartLeasedRunsRecord,
    },
};
use piping_contracts::{
    outbound_runner::{
        ACQUISITION_LEASE_STALE_REASON, ControlAction, RedeemedWork, WorkOffer, sha256_hex,
    },
    playbook_runner::{
        AcquireAuth, AcquireFailureCode, RUNNER_CONTRACT_VERSION, RunnerDispatchReceipt,
    },
};
use piping_inventory_domain::access_control::domain::{Action, ResourceType};
use piping_inventory_domain::errors::AppError;
use piping_inventory_domain::secrets::application::SecretStore;
use serde_json::{Value, json};
use tower::ServiceExt;
use uuid::Uuid;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

const ORIGIN: &str = "https://control.example.invalid";
const AUTHORITY: &str = "control.example.invalid";
const ADMIN: &str = "/api/v1/admin/playbook-runners";

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis"]
async fn selectable_site_runners_are_filtered_by_the_explicit_runner_grant() -> TestResult {
    let harness = isolated_app::harness("outbound_runner_acl", 12).await?;
    let result = check_selectable_site_runner_acl(&harness).await;
    isolated_app::shutdown(harness).await?;
    result
}

async fn check_selectable_site_runner_acl(harness: &isolated_app::Harness) -> TestResult {
    let pool = &harness.state.db_pool;
    let workspace = project_workspace::seed_workspace(
        pool,
        InventorySelection::Native {
            sources: vec!["inventory.yml".into()],
            ssh_record_id: None,
        },
    )
    .await?;
    let (target, _) = common::seed_device(pool, "site-runner-acl-target").await?;
    let site: Uuid = sqlx::query_scalar("SELECT site_id FROM dcim_device WHERE id = $1")
        .bind(target)
        .fetch_one(pool)
        .await?;
    let allowed = seed_enrolled_runner(
        pool,
        site,
        "allowed runner",
        &sha256_hex(&fixture_credential()),
    )
    .await?;
    let denied = seed_enrolled_runner(
        pool,
        site,
        "denied runner",
        &sha256_hex("denied-runner-credential"),
    )
    .await?;
    let admin: Uuid = sqlx::query_scalar("SELECT id FROM identity_user WHERE username = $1")
        .bind(common::TEST_ADMIN_USERNAME)
        .fetch_one(pool)
        .await?;

    let (status, body) = common::request(
        &harness.app,
        "GET",
        "/api/v1/playbooks/site-runners",
        None,
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let listed: Value = serde_json::from_slice(&body)?;
    let listed = listed["items"].as_array().ok_or("missing items")?;
    assert!(
        listed
            .iter()
            .any(|item| item["runner_id"] == json!(allowed))
    );
    assert!(listed.iter().any(|item| item["runner_id"] == json!(denied)));

    // Broader administrator/project authority must not stand in for the runner
    // grant: a deny on this one runner removes only this choice and refuses the
    // addressed preview before any run group exists.
    sqlx::query(
        "INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) \
         VALUES ('deny-site-runner-acl','deny',$1,$2,$3,$4)",
    )
    .bind(json!([Action::ExecuteNative]))
    .bind(json!([ResourceType::SiteRunner]))
    .bind(json!([format!("user:{admin}")]))
    .bind(json!([denied.to_string()]))
    .execute(pool)
    .await?;
    let mut redis = harness.state.redis.clone();
    let _: i64 = redis::cmd("INCR")
        .arg("access_control:policies:version")
        .query_async(&mut redis)
        .await?;

    let (status, body) = common::request(
        &harness.app,
        "GET",
        "/api/v1/playbooks/site-runners",
        None,
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let filtered: Value = serde_json::from_slice(&body)?;
    let filtered = filtered["items"].as_array().ok_or("missing items")?;
    assert!(
        filtered
            .iter()
            .any(|item| item["runner_id"] == json!(allowed))
    );
    assert!(
        !filtered
            .iter()
            .any(|item| item["runner_id"] == json!(denied))
    );

    let launch = json!({
        "source": {
            "kind": "project",
            "project_id": workspace.project.id,
            "revision_id": workspace.revision.revision_id,
            "playbook_path": "site.yml",
            "execution_environment_id": workspace.execution_environment.id,
        },
        "target_ids": [target],
        "outbound_runner": {"runner_id": denied, "generation": 1},
    });
    let (status, body) = common::request(
        &harness.app,
        "POST",
        "/api/v1/playbooks/managed-launches/preview",
        Some(&launch.to_string()),
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let groups: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_run_group")
        .fetch_one(pool)
        .await?;
    assert_eq!(groups, 0);
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis"]
async fn named_runners_on_one_site_are_distinct_and_generation_is_authoritative() -> TestResult {
    let harness = isolated_app::harness("runner_names", 14).await?;
    let result = check_named_runner_choices(&harness).await;
    isolated_app::shutdown(harness).await?;
    result
}

async fn check_named_runner_choices(harness: &isolated_app::Harness) -> TestResult {
    let pool = &harness.state.db_pool;
    let site = seed_site(pool, "named-runner-site").await?;
    let north_credential = sha256_hex(&fixture_credential());
    let south_credential = sha256_hex(&fixture_credential());
    let north = seed_enrolled_runner(pool, site, "north runner", &north_credential).await?;
    let south = seed_enrolled_runner(pool, site, "south runner", &south_credential).await?;
    sqlx::query("UPDATE playbook_outbound_runner SET credential_generation = 4 WHERE id = $1")
        .bind(north)
        .execute(pool)
        .await?;

    let (status, body) = common::request(
        &harness.app,
        "GET",
        "/api/v1/playbooks/site-runners",
        None,
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let selectable: Value = serde_json::from_slice(&body)?;
    let items = selectable["items"].as_array().ok_or("missing items")?;
    let north_choice = items
        .iter()
        .find(|item| item["runner_id"] == json!(north))
        .ok_or("north runner missing")?;
    let south_choice = items
        .iter()
        .find(|item| item["runner_id"] == json!(south))
        .ok_or("south runner missing")?;
    assert_eq!(north_choice["name"], "north runner");
    assert_eq!(south_choice["name"], "south runner");
    assert_eq!(north_choice["site_id"], json!(site));
    assert_eq!(south_choice["site_id"], json!(site));
    assert_eq!(north_choice["generation"], 4);
    assert_eq!(south_choice["generation"], 1);
    for choice in [north_choice, south_choice] {
        assert!(choice.get("grant_sha256").is_none());
        assert!(choice.get("credential_sha256").is_none());
    }
    assert_ne!(north_choice["name"], json!(north_credential));
    assert_ne!(south_choice["name"], json!(south_credential));

    let (status, body) = common::request(
        &harness.app,
        "GET",
        "/api/v1/admin/playbook-runners",
        None,
        Some(harness.cookie.as_str()),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let listed: Value = serde_json::from_slice(&body)?;
    let listed = listed["items"].as_array().ok_or("missing admin items")?;
    assert!(
        listed
            .iter()
            .any(|item| item["runner_id"] == json!(north) && item["name"] == "north runner")
    );
    assert!(
        listed
            .iter()
            .any(|item| item["runner_id"] == json!(south) && item["name"] == "south runner")
    );
    let verifier_columns: Vec<String> = sqlx::query_scalar(
        "SELECT column_name FROM information_schema.columns \
          WHERE table_schema = 'public' \
            AND table_name = 'playbook_outbound_runner_verifier'",
    )
    .fetch_all(pool)
    .await?;
    assert!(!verifier_columns.iter().any(|column| column == "name"));
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis"]
async fn scheduled_runner_is_persisted_and_revalidated_before_a_group() -> TestResult {
    let harness = isolated_app::harness("schedule_outbound_runner", 13).await?;
    let result = check_scheduled_runner(&harness).await;
    isolated_app::shutdown(harness).await?;
    result
}

async fn check_scheduled_runner(harness: &isolated_app::Harness) -> TestResult {
    let pool = &harness.state.db_pool;
    let target_set = Uuid::now_v7();
    sqlx::query("INSERT INTO playbook_target_set (id, name, mode) VALUES ($1, $2, 'static')")
        .bind(target_set)
        .bind(format!("schedule-runner-{target_set}"))
        .execute(pool)
        .await?;
    let workspace = project_workspace::seed_workspace(
        pool,
        InventorySelection::Managed {
            target_set_id: target_set,
        },
    )
    .await?;
    let (target, _) = common::seed_device(pool, "scheduled-runner-target").await?;
    let target_name: String = sqlx::query_scalar("SELECT name FROM dcim_device WHERE id = $1")
        .bind(target)
        .fetch_one(pool)
        .await?;
    let site: Uuid = sqlx::query_scalar("SELECT site_id FROM dcim_device WHERE id = $1")
        .bind(target)
        .fetch_one(pool)
        .await?;
    let runner = seed_enrolled_runner(
        pool,
        site,
        "scheduled runner",
        &sha256_hex(&fixture_credential()),
    )
    .await?;
    let admin: Uuid = sqlx::query_scalar("SELECT id FROM identity_user WHERE username = $1")
        .bind(common::TEST_ADMIN_USERNAME)
        .fetch_one(pool)
        .await?;
    let cookie = Some(harness.cookie.as_str());

    let create = json!({
        "template_id": workspace.template.id,
        "targets": {
            "kind": "fixed",
            "targets": [{
                "hostname": target_name,
                "target_id": target,
                "source_id": target,
            }],
        },
        "outbound_runner": {"runner_id": runner, "generation": 1},
        "name": "scheduled site runner",
        "cron_expression": "0 3 * * *",
        "timezone": "UTC",
        "enabled": true,
    });
    let (status, body) = common::request(
        &harness.app,
        "POST",
        "/api/v1/playbooks/schedules",
        Some(&create.to_string()),
        cookie,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let schedule: Value = serde_json::from_slice(&body)?;
    let schedule_id = Uuid::parse_str(schedule["id"].as_str().ok_or("schedule id")?)?;
    assert_eq!(
        schedule["outbound_runner"],
        json!({"runner_id": runner, "generation": 1})
    );

    let scheduled_for = chrono::Utc::now();
    sqlx::query(
        "INSERT INTO playbook_schedule_occurrence \
             (schedule_id, scheduled_for, fired_at, created_at, updated_at) \
         VALUES ($1, $2, $2, $2, $2)",
    )
    .bind(schedule_id)
    .bind(scheduled_for)
    .execute(pool)
    .await?;
    let created = harness
        .state
        .services
        .playbooks
        .create_scheduled_run_group(schedule_id, scheduled_for)
        .await?;
    let recipient = created
        .run_group
        .launch_spec
        .outbound_recipient
        .ok_or("scheduled recipient missing")?;
    assert_eq!(recipient.runner_id, runner);
    assert_eq!(recipient.site_id, site);
    assert_eq!(recipient.generation, 1);

    // Offline: the stored reference must not fall back to the bundled runner.
    sqlx::query(
        "UPDATE playbook_outbound_runner \
            SET last_seen_at = clock_timestamp() - interval '1 day' \
          WHERE id = $1",
    )
    .bind(runner)
    .execute(pool)
    .await?;
    assert!(
        harness
            .state
            .services
            .playbooks
            .create_scheduled_run_group(schedule_id, scheduled_for)
            .await
            .is_err()
    );

    // Changed generation: the saved generation is authoritative and must match.
    sqlx::query(
        "UPDATE playbook_outbound_runner \
            SET last_seen_at = clock_timestamp(), \
                credential_generation = credential_generation + 1 \
          WHERE id = $1",
    )
    .bind(runner)
    .execute(pool)
    .await?;
    assert!(
        harness
            .state
            .services
            .playbooks
            .create_scheduled_run_group(schedule_id, scheduled_for)
            .await
            .is_err()
    );

    // Restore readiness, then deny the explicit runner grant. Every save and
    // fire path must refuse this runner instead of creating an alternate group.
    sqlx::query(
        "UPDATE playbook_outbound_runner \
            SET credential_generation = 1, last_seen_at = clock_timestamp() \
          WHERE id = $1",
    )
    .bind(runner)
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) \
         VALUES ('deny-scheduled-runner','deny',$1,$2,$3,$4)",
    )
    .bind(json!([Action::ExecuteNative]))
    .bind(json!([ResourceType::SiteRunner]))
    .bind(json!([format!("user:{admin}")]))
    .bind(json!([runner.to_string()]))
    .execute(pool)
    .await?;
    let mut redis = harness.state.redis.clone();
    let _: i64 = redis::cmd("INCR")
        .arg("access_control:policies:version")
        .query_async(&mut redis)
        .await?;

    assert!(
        harness
            .state
            .services
            .playbooks
            .create_scheduled_run_group(schedule_id, scheduled_for)
            .await
            .is_err()
    );
    let groups: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_run_group")
        .fetch_one(pool)
        .await?;
    assert_eq!(groups, 1, "only the pre-denial group may exist");

    let patch = json!({"outbound_runner": {"runner_id": runner, "generation": 1}});
    let (status, body) = common::request(
        &harness.app,
        "PATCH",
        &format!("/api/v1/playbooks/schedules/{schedule_id}"),
        Some(&patch.to_string()),
        cookie,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let stored: Value =
        sqlx::query_scalar("SELECT outbound_runner FROM playbook_schedule WHERE id = $1")
            .bind(schedule_id)
            .fetch_one(pool)
            .await?;
    assert_eq!(stored, json!({"runner_id": runner, "generation": 1}));

    let denied_create = json!({
        "template_id": workspace.template.id,
        "targets": {
            "kind": "fixed",
            "targets": [{
                "hostname": target_name,
                "target_id": target,
                "source_id": target,
            }],
        },
        "outbound_runner": {"runner_id": runner, "generation": 1},
        "name": "denied scheduled site runner",
        "cron_expression": "0 3 * * *",
        "timezone": "UTC",
        "enabled": false,
    });
    let (status, body) = common::request(
        &harness.app,
        "POST",
        "/api/v1/playbooks/schedules",
        Some(&denied_create.to_string()),
        cookie,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::FORBIDDEN,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let denied_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM playbook_schedule WHERE name = 'denied scheduled site runner'",
    )
    .fetch_one(pool)
    .await?;
    assert_eq!(denied_rows, 0);
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis"]
async fn outbound_launch_binds_the_recipient_but_will_not_queue() -> TestResult {
    let resolver = common::execution_image_resolver::ExecutionImageResolver::start().await?;
    resolver.set_unavailable(true);
    let harness = isolated_app::harness_with("outbound_launch", 11, |settings| {
        resolver.configure(settings);
    })
    .await?;
    let result = check_outbound_launch(&harness).await;
    isolated_app::shutdown(harness).await?;
    assert_eq!(resolver.request_count(), 0);
    result
}

async fn check_outbound_launch(harness: &isolated_app::Harness) -> TestResult {
    let pool = &harness.state.db_pool;
    let workspace = project_workspace::seed_workspace(
        pool,
        InventorySelection::Native {
            sources: vec!["inventory.yml".into()],
            ssh_record_id: None,
        },
    )
    .await?;
    let (target, _) = common::seed_device(pool, "outbound-allowed").await?;
    let (other, _) = common::seed_device(pool, "outbound-other-site").await?;
    let site: Uuid = sqlx::query_scalar("SELECT site_id FROM dcim_device WHERE id = $1")
        .bind(target)
        .fetch_one(pool)
        .await?;
    let runner = seed_enrolled_runner(
        pool,
        site,
        "outbound runner",
        &sha256_hex(&fixture_credential()),
    )
    .await?;

    let launch = json!({
        "source": {
            "kind": "project",
            "project_id": workspace.project.id,
            "revision_id": workspace.revision.revision_id,
            "playbook_path": "site.yml",
            "execution_environment_id": workspace.execution_environment.id,
        },
        "target_ids": [target],
        "outbound_runner": {"runner_id": runner, "generation": 1},
    });
    let path = "/api/v1/playbooks/managed-launches/preview";
    let cookie = Some(harness.cookie.as_str());
    let (status, body) = common::request(
        &harness.app,
        "POST",
        path,
        Some(&launch.to_string()),
        cookie,
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let preview: Value = serde_json::from_slice(&body)?;
    assert_eq!(
        preview["outbound_recipient"],
        json!({"runner_id": runner, "site_id": site, "generation": 1})
    );
    assert_eq!(
        preview["revision_id"],
        json!(workspace.revision.revision_id)
    );
    let image = workspace.execution_environment.image.as_str();
    assert_eq!(preview["image_digest"], image.split_once('@').unwrap().1);
    assert_eq!(preview["targets"].as_array().map(Vec::len), Some(1));
    assert_eq!(preview["targets"][0]["target_id"], json!(target));

    let mut mixed = launch.clone();
    mixed["target_ids"] = json!([target, other]);
    let mut stale = launch.clone();
    stale["outbound_runner"]["generation"] = json!(2);
    for (input, message) in [
        (
            mixed,
            "Every selected target must belong to the outbound runner's site",
        ),
        (stale, "Outbound runner generation changed"),
    ] {
        let (status, body) =
            common::request(&harness.app, "POST", path, Some(&input.to_string()), cookie).await?;
        assert_eq!(
            status,
            StatusCode::CONFLICT,
            "{}",
            String::from_utf8_lossy(&body)
        );
        assert!(String::from_utf8_lossy(&body).contains(message));
    }

    let confirmation =
        json!({"launch": &launch, "expected_launch_digest": preview["launch_digest"]}).to_string();
    let confirm_path = "/api/v1/playbooks/managed-launches";
    let (status, body) = common::request(
        &harness.app,
        "POST",
        confirm_path,
        Some(&confirmation),
        cookie,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "{}",
        String::from_utf8_lossy(&body)
    );
    assert!(String::from_utf8_lossy(&body).contains("Outbound runner dispatch is not available"));
    sqlx::query("UPDATE playbook_execution_environment SET image = $2 WHERE id = $1")
        .bind(workspace.execution_environment.id)
        .bind(format!("example.test/ansible@sha256:{}", "b".repeat(64)))
        .execute(pool)
        .await?;
    let (status, body) = common::request(
        &harness.app,
        "POST",
        confirm_path,
        Some(&confirmation),
        cookie,
    )
    .await?;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(String::from_utf8_lossy(&body).contains("The launch inputs changed"));

    for (reference, pull_policy, message) in [
        ("example.test/ansible:moving", "never", "pinned by digest"),
        (image, "always", "pre-positioned image"),
    ] {
        sqlx::query(
            "UPDATE playbook_execution_environment SET image = $2, pull_policy = $3 WHERE id = $1",
        )
        .bind(workspace.execution_environment.id)
        .bind(reference)
        .bind(pull_policy)
        .execute(pool)
        .await?;
        let (status, body) = common::request(
            &harness.app,
            "POST",
            path,
            Some(&launch.to_string()),
            cookie,
        )
        .await?;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(String::from_utf8_lossy(&body).contains(message));
    }
    let counts: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM playbook_run_group), (SELECT count(*) FROM playbook_run)",
    )
    .fetch_one(pool)
    .await?;
    assert_eq!(counts, (0, 0));
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis"]
async fn queue_lease_fences_the_outbound_recipient() -> TestResult {
    let harness = isolated_app::harness("outbound_lease", 11).await?;
    let result = check_recipient_lease(&harness).await;
    isolated_app::shutdown(harness).await?;
    result
}

async fn check_recipient_lease(harness: &isolated_app::Harness) -> TestResult {
    let pool = &harness.state.db_pool;
    let workspace = project_workspace::seed_workspace(
        pool,
        InventorySelection::Native {
            sources: vec!["inventory.yml".into()],
            ssh_record_id: None,
        },
    )
    .await?;
    let base = serde_json::to_value(workspace.launch_spec(vec![]))?;
    let site = seed_site(pool, "lease-site").await?;
    let verifier = sha256_hex(&fixture_credential());
    let other_verifier = sha256_hex(&fixture_credential());
    let runner = seed_enrolled_runner(pool, site, "first runner", &verifier).await?;
    let other_runner = seed_enrolled_runner(pool, site, "other runner", &other_verifier).await?;
    let outbound = Uuid::now_v7();
    let absent = Uuid::now_v7();
    let null = Uuid::now_v7();
    for (id, recipient) in [
        (
            outbound,
            Some(json!({"runner_id": runner, "site_id": site, "generation": 1})),
        ),
        (absent, None),
        (null, Some(Value::Null)),
    ] {
        let mut spec = base.clone();
        if let Some(recipient) = recipient {
            spec["outbound_recipient"] = recipient;
        }
        sqlx::query(
            "INSERT INTO playbook_run_group
             (id, template_id, launch_spec, trigger_kind, status, total_runs)
             VALUES ($1, $2, $3, 'manual', 'queued', 0)",
        )
        .bind(id)
        .bind(workspace.template.id)
        .bind(spec)
        .execute(pool)
        .await?;
    }
    let now = chrono::Utc::now();
    let record = |owner: &str| LeaseQueuedRunsRecord {
        lease_owner: owner.into(),
        limit: 3,
        max_concurrent_groups: 3,
        max_concurrent_runs_per_group: 1,
        now,
        lease_expires_at: now + chrono::Duration::minutes(1),
    };
    let repo = SqlxPlaybookRepository::new(pool.clone());
    let leased = repo
        .lease_queued_groups(record("bundled-test"), RunLeaseQueue::Bundled)
        .await?;
    let ids: std::collections::HashSet<_> = leased.iter().map(|group| group.id).collect();
    assert_eq!(ids, [absent, null].into_iter().collect());

    for (generation, credential_sha256) in [(1, other_verifier.as_str()), (2, verifier.as_str())] {
        let result = repo
            .lease_queued_groups(
                record("denied"),
                RunLeaseQueue::Outbound {
                    runner_id: runner,
                    generation,
                    credential_sha256,
                },
            )
            .await;
        assert!(matches!(result, Err(AppError::Auth(_))));
    }
    let exact = || RunLeaseQueue::Outbound {
        runner_id: runner,
        generation: 1,
        credential_sha256: &verifier,
    };
    sqlx::query("UPDATE playbook_outbound_runner SET last_seen_at = clock_timestamp() - interval '1 day' WHERE id = $1")
        .bind(runner)
        .execute(pool)
        .await?;
    assert!(matches!(
        repo.lease_queued_groups(record("expired"), exact()).await,
        Err(AppError::Auth(_))
    ));
    sqlx::query(
        "UPDATE playbook_outbound_runner SET last_seen_at = clock_timestamp() WHERE id = $1",
    )
    .bind(runner)
    .execute(pool)
    .await?;
    let other_node = || RunLeaseQueue::Outbound {
        runner_id: other_runner,
        generation: 1,
        credential_sha256: &other_verifier,
    };
    let other = repo
        .lease_queued_groups(record("other-node"), other_node())
        .await?;
    assert!(other.is_empty());
    let leased = repo
        .lease_queued_groups(record("addressed"), exact())
        .await?;
    assert_eq!(
        leased.iter().map(|group| group.id).collect::<Vec<_>>(),
        vec![outbound]
    );
    assert!(
        repo.lease_queued_groups(record("addressed"), exact())
            .await?
            .is_empty()
    );
    let start = |run_group_id, lease_owner: &str| StartLeasedRunsRecord {
        run_group_id,
        run_ids: Vec::new(),
        lease_owner: lease_owner.into(),
        dispatch_id: Uuid::now_v7(),
        dispatch_attempt: 1,
        now,
        job_tokens: Vec::new(),
        sandbox_job_tokens: Vec::new(),
        group_callback_token: CreateRunGroupCallbackTokenRecord {
            id: Uuid::now_v7(),
            token_hash: sha256_hex(&fixture_credential()),
            token_prefix: "pjt_fixture0".to_owned(),
            expires_at: now + chrono::Duration::minutes(1),
            metadata: json!({}),
        },
    };
    for queue in [RunLeaseQueue::Bundled, other_node()] {
        assert!(matches!(
            repo.start_leased_runs(start(outbound, "addressed"), queue)
                .await,
            Err(AppError::Conflict(_))
        ));
    }
    sqlx::query(
        "UPDATE playbook_outbound_runner SET site_id = NULL, revoked_at = clock_timestamp(),
         credential_sha256 = NULL, last_seen_at = NULL, last_seen_protocol_version = NULL WHERE id = $1",
    )
    .bind(runner)
    .execute(pool)
    .await?;
    assert!(matches!(
        repo.lease_queued_groups(record("revoked"), exact()).await,
        Err(AppError::Auth(_))
    ));
    assert!(matches!(
        repo.start_leased_runs(start(outbound, "addressed"), exact())
            .await,
        Err(AppError::Auth(_))
    ));
    let (status, dispatch_id, callbacks): (String, Option<Uuid>, i64) = sqlx::query_as(
        "SELECT status, dispatch_id,
                (SELECT count(*) FROM playbook_run_group_callback_token WHERE run_group_id = $1)
           FROM playbook_run_group WHERE id = $1",
    )
    .bind(outbound)
    .fetch_one(pool)
    .await?;
    assert_eq!(
        (status.as_str(), dispatch_id, callbacks),
        ("leased", None, 0)
    );
    let bundled_start = start(absent, "bundled-test");
    let dispatch = bundled_start.dispatch_id;
    repo.start_leased_runs(bundled_start, RunLeaseQueue::Bundled)
        .await?;
    let group = repo
        .get_run_group_with_runs(absent, 1)
        .await?
        .ok_or("bundled group did not start")?;
    assert_eq!(group.run_group.dispatch_id, Some(dispatch));
    Ok(())
}

async fn seed_enrolled_runner(
    pool: &sqlx::PgPool,
    site: Uuid,
    name: &str,
    credential_sha256: &str,
) -> TestResult<Uuid> {
    let runner = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO playbook_outbound_runner
         (id, site_id, name, credential_sha256, last_seen_at, last_seen_protocol_version)
         VALUES ($1, $2, $3, $4, clock_timestamp(), $5)",
    )
    .bind(runner)
    .bind(site)
    .bind(name)
    .bind(credential_sha256)
    .bind(i32::from(RUNNER_CONTRACT_VERSION))
    .execute(pool)
    .await?;
    Ok(runner)
}

async fn seed_site(pool: &sqlx::PgPool, name: &str) -> TestResult<Uuid> {
    let site = Uuid::now_v7();
    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL piping.inventory_origin = 'native'")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO dcim_site (id, name, slug, status, custom_field_data, facility, \
             description, physical_address, shipping_address, comments) \
         VALUES ($1, $2, $2, 'active', '{}', '', '', '', '', '')",
    )
    .bind(site)
    .bind(name)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    Ok(site)
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis"]
async fn outbound_offer_cannot_be_redeemed_by_another_runner() -> TestResult {
    let harness = isolated_app::harness_with("outbound_offer", 11, |settings| {
        settings.ansible_runner.outbound_origin = Some(ORIGIN.to_owned());
        settings.database.min_connections = 1;
        settings.database.max_connections = 1;
    })
    .await?;
    let result = check_outbound_offer(&harness).await;
    isolated_app::shutdown(harness).await?;
    result
}

async fn check_outbound_offer(harness: &isolated_app::Harness) -> TestResult {
    let pool = &harness.state.db_pool;
    assert_eq!(pool.options().get_max_connections(), 1);
    let (target, _) = common::seed_device(pool, "offered-target").await?;
    let site: Uuid = sqlx::query_scalar("SELECT site_id FROM dcim_device WHERE id = $1")
        .bind(target)
        .fetch_one(pool)
        .await?;
    let credential = fixture_credential();
    let other_credential = fixture_credential();
    let runner =
        seed_enrolled_runner(pool, site, "credential runner", &sha256_hex(&credential)).await?;
    let other = seed_enrolled_runner(
        pool,
        site,
        "other credential runner",
        &sha256_hex(&other_credential),
    )
    .await?;
    let workspace = project_workspace::seed_workspace(
        pool,
        InventorySelection::Native {
            sources: vec!["inventory.yml".into()],
            ssh_record_id: None,
        },
    )
    .await?;
    let launch = json!({
        "source": {
            "kind": "project",
            "project_id": workspace.project.id,
            "revision_id": workspace.revision.revision_id,
            "playbook_path": "site.yml",
            "execution_environment_id": workspace.execution_environment.id,
        },
        "target_ids": [target],
        "outbound_runner": {"runner_id": runner, "generation": 1},
    });
    let app = &harness.app;
    let cookie = Some(harness.cookie.as_str());
    let (status, body) = common::request(
        app,
        "POST",
        "/api/v1/playbooks/managed-launches/preview",
        Some(&launch.to_string()),
        cookie,
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
    let preview: Value = serde_json::from_slice(&body)?;
    let confirmation =
        json!({"launch": launch, "expected_launch_digest": preview["launch_digest"]}).to_string();
    let confirm = "/api/v1/playbooks/managed-launches";
    sqlx::query("UPDATE playbook_outbound_runner SET last_seen_at = clock_timestamp() - interval '1 day' WHERE id = $1")
        .bind(runner).execute(pool).await?;
    let (status, body) = common::request(app, "POST", confirm, Some(&confirmation), cookie).await?;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(String::from_utf8_lossy(&body).contains("Outbound runner is unavailable"));
    let queued: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_run_group")
        .fetch_one(pool)
        .await?;
    assert_eq!(queued, 0);

    assert_eq!(
        heartbeat(app, runner, &credential, 1).await?,
        StatusCode::OK
    );
    let (status, body) = common::request(app, "POST", confirm, Some(&confirmation), cookie).await?;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let created: Value = serde_json::from_slice(&body)?;
    let group = serde_json::from_value::<Uuid>(created["run_group"]["id"].clone())?;
    assert_eq!(created["runs"].as_array().map(Vec::len), Some(1));
    assert_eq!(created["runs"][0]["target_id"], json!(target));
    let claim = json!({"protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1});
    assert_eq!(
        post(
            &harness.app,
            &ControlAction::Claim.path(other),
            claim.clone(),
            None,
            Some(&other_credential),
            "https"
        )
        .await?
        .status(),
        StatusCode::NO_CONTENT
    );
    let response = post(
        &harness.app,
        &ControlAction::Claim.path(runner),
        claim,
        None,
        Some(&credential),
        "https",
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    assert_eq!(response.headers().get("cache-control").unwrap(), "no-store");
    let WorkOffer::Run(offer) =
        serde_json::from_slice(&to_bytes(response.into_body(), 8192).await?)?
    else {
        return Err("expected run offer".into());
    };
    assert_eq!(offer.run_group_id, group);
    assert_eq!(offer.revision_id, workspace.revision.revision_id);
    let (image, digest) = workspace
        .execution_environment
        .image
        .split_once('@')
        .unwrap();
    assert_eq!(
        (offer.image.as_str(), offer.image_digest.as_str()),
        (image, digest)
    );
    let missing_image = json!({
        "protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1,
        "work": {"kind": "run", "work": {"offer": offer, "image_ready": false}},
    });
    assert_eq!(
        post(
            &harness.app,
            &ControlAction::Redeem.path(other),
            missing_image.clone(),
            None,
            Some(&other_credential),
            "https"
        )
        .await?
        .status(),
        StatusCode::NOT_FOUND
    );
    let mut tampered = missing_image.clone();
    tampered["work"]["work"]["offer"]["image_digest"] = json!(format!("sha256:{}", "b".repeat(64)));
    let redeem = ControlAction::Redeem.path(runner);
    assert_eq!(
        post(
            &harness.app,
            &redeem,
            tampered,
            None,
            Some(&credential),
            "https"
        )
        .await?
        .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        post(
            &harness.app,
            &redeem,
            missing_image.clone(),
            None,
            Some(&credential),
            "https"
        )
        .await?
        .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        post(
            &harness.app,
            &redeem,
            missing_image,
            None,
            Some(&credential),
            "https"
        )
        .await?
        .status(),
        StatusCode::CONFLICT
    );
    let state: (String, Option<Uuid>, i64) = sqlx::query_as(
        "SELECT status, dispatch_id,
                (SELECT count(*) FROM playbook_run_group_callback_token WHERE run_group_id = $1)
           FROM playbook_run_group WHERE id = $1",
    )
    .bind(group)
    .fetch_one(pool)
    .await?;
    assert_eq!(state, ("failed".into(), None, 0));

    // Both paths start with a durable acceptance receipt. Only the uncanceled
    // request may recheck the caller and start, even with one app connection.
    for canceled in [true, false] {
        let (status, body) =
            common::request(app, "POST", confirm, Some(&confirmation), cookie).await?;
        assert_eq!(
            status,
            StatusCode::CREATED,
            "{}",
            String::from_utf8_lossy(&body)
        );
        let created: Value = serde_json::from_slice(&body)?;
        let group = serde_json::from_value::<Uuid>(created["run_group"]["id"].clone())?;
        let response = post(
            app,
            &ControlAction::Claim.path(runner),
            json!({"protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1}),
            None,
            Some(&credential),
            "https",
        )
        .await?;
        assert_eq!(response.status(), StatusCode::OK);
        let WorkOffer::Run(offer) =
            serde_json::from_slice(&to_bytes(response.into_body(), 8192).await?)?
        else {
            return Err("expected run offer".into());
        };
        assert_eq!(offer.run_group_id, group);
        let verifier = sha256_hex(&credential);
        let started = harness
            .state
            .services
            .playbooks
            .start_leased_run_group(
                group,
                &offer.lease_owner,
                RunLeaseQueue::Outbound {
                    runner_id: runner,
                    generation: 1,
                    credential_sha256: &verifier,
                },
            )
            .await?;
        let receipt = RunnerDispatchReceipt {
            dispatch_id: started
                .run_group
                .dispatch_id
                .ok_or("dispatch identity missing")?,
            run_group_id: group,
            dispatch_attempt: started.run_group.dispatch_attempt,
        };
        let progress = ControlAction::Progress.path(runner);
        let mut report = json!({
            "protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1,
            "work": {"kind": "run", "work": {"receipt": receipt, "request_start": false}},
        });
        let response = post(
            app,
            &progress,
            report.clone(),
            None,
            Some(&credential),
            "https",
        )
        .await?;
        assert_eq!(response.status(), StatusCode::OK);
        let status: String =
            sqlx::query_scalar("SELECT status FROM playbook_run_group WHERE id = $1")
                .bind(group)
                .fetch_one(pool)
                .await?;
        assert_eq!(status, "dispatching");

        if canceled {
            let (status, _) = common::request(
                app,
                "POST",
                &format!("/api/v1/playbooks/run-groups/{group}/cancel"),
                None,
                cookie,
            )
            .await?;
            assert_eq!(status, StatusCode::OK);
        }
        report["work"]["work"]["request_start"] = json!(true);
        let response = tokio::time::timeout(
            std::time::Duration::from_secs(12),
            post(app, &progress, report, None, Some(&credential), "https"),
        )
        .await??;
        assert_eq!(response.status(), StatusCode::OK);
        let decision: Value = serde_json::from_slice(&to_bytes(response.into_body(), 8192).await?)?;
        assert_eq!(decision, json!({"stop_required": canceled}));
        let state: (String, bool) = sqlx::query_as(
            "SELECT status, cancel_requested_at IS NOT NULL FROM playbook_run_group WHERE id = $1",
        )
        .bind(group)
        .fetch_one(pool)
        .await?;
        assert_eq!(
            state,
            (
                if canceled { "dispatching" } else { "running" }.into(),
                canceled
            )
        );
        if canceled {
            assert!(
                harness
                    .state
                    .services
                    .playbooks
                    .finalize_run_group_cancel(
                        group,
                        receipt.dispatch_id,
                        PlaybookCancelOutcome::RunnerConfirmed,
                        chrono::Utc::now(),
                    )
                    .await?
                    .is_some()
            );
        }
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis"]
async fn addressed_git_acquisition_is_fenced_and_imports_one_revision() -> TestResult {
    let harness = isolated_app::harness_with("outbound_git", 11, |settings| {
        settings.ansible_runner.outbound_origin = Some(ORIGIN.to_owned());
        settings.database.min_connections = 1;
        settings.database.max_connections = 1;
    })
    .await?;
    let result = check_addressed_git(&harness).await;
    isolated_app::shutdown(harness).await?;
    result
}

async fn check_addressed_git(harness: &isolated_app::Harness) -> TestResult {
    let app = &harness.app;
    let pool = &harness.state.db_pool;
    assert_eq!(pool.options().get_max_connections(), 1);
    let cookie = harness.cookie.as_str();
    let workspace = project_workspace::seed_workspace(
        pool,
        InventorySelection::Native {
            sources: vec!["inventory.yml".into()],
            ssh_record_id: None,
        },
    )
    .await?;
    let site = seed_site(pool, "git-site").await?;
    let other_site = seed_site(pool, "git-other-site").await?;
    let credential = fixture_credential();
    let other_credential = fixture_credential();
    let runner =
        seed_enrolled_runner(pool, site, "Git site runner", &sha256_hex(&credential)).await?;
    let other = seed_enrolled_runner(
        pool,
        other_site,
        "Other site runner",
        &sha256_hex(&other_credential),
    )
    .await?;
    let token = "synthetic-git-token-do-not-log";
    let remote = "https://git.example.test/private/repository.git";
    let (status, body) = common::request(
        app,
        "POST",
        "/api/v1/automation-secrets",
        Some(&json!({"key": format!("git-test-{}", Uuid::now_v7())}).to_string()),
        Some(cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let secret_id: Uuid = serde_json::from_slice::<Value>(&body)?["id"]
        .as_str()
        .ok_or("missing secret id")?
        .parse()?;
    harness
        .state
        .services
        .secret_store
        .set_secret(secret_id, token)
        .await?;
    let (status, body) = common::request(
        app,
        "POST",
        "/api/v1/playbooks/projects",
        Some(
            &json!({
                "name": format!("outbound-git-{}", Uuid::now_v7()),
                "source": {"kind": "git", "url": remote, "reference": "main",
                           "auth": {"kind": "https_bearer", "secret_id": secret_id}}
            })
            .to_string(),
        ),
        Some(cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let project: Value = serde_json::from_slice(&body)?;
    let project_id: Uuid = serde_json::from_value(project["id"].clone())?;
    let base = project["current_revision_id"].clone();
    let sync_path = format!("/api/v1/playbooks/projects/{project_id}/sync");
    let sync_body = json!({
        "base_revision_id": base,
        "execution_environment_id": workspace.execution_environment.id,
        "outbound_runner": {"runner_id": runner, "generation": 1}
    })
    .to_string();
    let sync_app = app.clone();
    let sync_cookie = cookie.to_owned();
    let sync = tokio::spawn(async move {
        common::request(
            &sync_app,
            "POST",
            &sync_path,
            Some(&sync_body),
            Some(&sync_cookie),
        )
        .await
    });

    // Wait for this request's bounded queue entry, not an arbitrary delay.
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(25));
        loop {
            tick.tick().await;
            let queued: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM playbook_outbound_git_acquisition WHERE runner_id = $1 AND project_id = $2 AND phase = 'queued')",
            ).bind(runner).bind(project_id).fetch_one(pool).await?;
            if queued { return Ok::<_, sqlx::Error>(()); }
        }
    }).await??;
    let lease: Value = sqlx::query_scalar(
        "SELECT to_jsonb(a) FROM playbook_outbound_git_acquisition a WHERE runner_id = $1",
    )
    .bind(runner)
    .fetch_one(pool)
    .await?;
    assert!(!lease.to_string().contains(token));
    assert!(!lease.to_string().contains(remote));
    let claim = json!({"protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1});
    assert_eq!(
        post(
            app,
            &ControlAction::Claim.path(other),
            claim.clone(),
            None,
            Some(&other_credential),
            "https"
        )
        .await?
        .status(),
        StatusCode::NO_CONTENT
    );
    let response = post(
        app,
        &ControlAction::Claim.path(runner),
        claim,
        None,
        Some(&credential),
        "https",
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    let offer_bytes = to_bytes(response.into_body(), 8192).await?;
    let offer_text = std::str::from_utf8(&offer_bytes)?;
    assert!(!offer_text.contains(token));
    assert!(!offer_text.contains(remote));
    let WorkOffer::Acquisition(offer) = serde_json::from_slice(&offer_bytes)? else {
        return Err("expected acquisition offer".into());
    };
    let (image, digest) = workspace
        .execution_environment
        .image
        .split_once('@')
        .ok_or("missing digest")?;
    let redemption = json!({
        "protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1,
        "work": {"kind": "acquisition", "work": {
            "acquisition_id": offer.acquisition_id,
            "image": {"requested_image": offer.image.image, "image": image, "image_digest": digest}
        }}
    });
    let redeem = ControlAction::Redeem.path(runner);
    assert_eq!(
        post(
            app,
            &ControlAction::Redeem.path(other),
            redemption.clone(),
            None,
            Some(&other_credential),
            "https"
        )
        .await?
        .status(),
        StatusCode::CONFLICT
    );
    let mut wrong_generation = redemption.clone();
    wrong_generation["generation"] = json!(2);
    assert_eq!(
        post(
            app,
            &redeem,
            wrong_generation,
            None,
            Some(&credential),
            "https"
        )
        .await?
        .status(),
        StatusCode::UNAUTHORIZED
    );
    sqlx::query("UPDATE playbook_outbound_git_acquisition SET expires_at = clock_timestamp() - interval '1 second' WHERE acquisition_id = $1")
        .bind(offer.acquisition_id).execute(pool).await?;
    assert_eq!(
        post(
            app,
            &redeem,
            redemption.clone(),
            None,
            Some(&credential),
            "https"
        )
        .await?
        .status(),
        StatusCode::CONFLICT
    );
    sqlx::query("UPDATE playbook_outbound_git_acquisition SET expires_at = clock_timestamp() + interval '5 minutes' WHERE acquisition_id = $1")
        .bind(offer.acquisition_id).execute(pool).await?;
    let response = post(
        app,
        &redeem,
        redemption.clone(),
        None,
        Some(&credential),
        "https",
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    let RedeemedWork::Acquisition(redeemed) =
        serde_json::from_slice(&to_bytes(response.into_body(), 64 * 1024).await?)?
    else {
        return Err("expected redeemed acquisition".into());
    };
    assert!(
        matches!(redeemed.request.auth, AcquireAuth::HttpsBearer { token: value } if value == token)
    );
    assert_eq!(
        post(app, &redeem, redemption, None, Some(&credential), "https")
            .await?
            .status(),
        StatusCode::CONFLICT
    );

    let entries = vec![piping_contracts::playbook_runner::SnapshotEntry {
        path: "site.yml".into(),
        content: piping_contracts::playbook_runner::SnapshotContent::File {
            bytes: b"- hosts: all\n  tasks: []\n".to_vec(),
            executable: false,
        },
    }];
    let digest = piping_contracts::playbook_runner::snapshot_tree_sha256(&entries)?;
    let report = json!({
        "protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1,
        "work": {"kind": "acquisition", "work": {
            "acquisition_id": offer.acquisition_id,
            "result": {"status": "acquired", "result": {
                "acquisition_id": offer.acquisition_id, "destination": remote,
                "auth_kind": "https_bearer", "source_commit_oid": "a".repeat(40),
                "tree_sha256": digest, "entries": entries
            }}
        }}
    });
    let progress = ControlAction::Progress.path(runner);
    assert_eq!(
        post(
            app,
            &ControlAction::Progress.path(other),
            report.clone(),
            None,
            Some(&other_credential),
            "https"
        )
        .await?
        .status(),
        StatusCode::CONFLICT
    );
    let mut stale_report = report.clone();
    stale_report["generation"] = json!(2);
    assert_eq!(
        post(
            app,
            &progress,
            stale_report,
            None,
            Some(&credential),
            "https"
        )
        .await?
        .status(),
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        post(
            app,
            &progress,
            report.clone(),
            None,
            Some(&credential),
            "https"
        )
        .await?
        .status(),
        StatusCode::NO_CONTENT
    );
    assert_eq!(
        post(app, &progress, report, None, Some(&credential), "https")
            .await?
            .status(),
        StatusCode::CONFLICT
    );
    let (status, body) = tokio::time::timeout(std::time::Duration::from_secs(10), sync).await???;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let revision: Value = serde_json::from_slice(&body)?;
    assert_eq!(revision["source_commit_oid"], "a".repeat(40));
    let counts: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM playbook_project_revision WHERE project_id = $1), (SELECT count(*) FROM playbook_run_group)",
    ).bind(project_id).fetch_one(pool).await?;
    assert_eq!(counts, (1, 0));
    let audit: Vec<Value> = sqlx::query_scalar(
        "SELECT metadata FROM audit_event WHERE event_type = 'playbook.project.synced' AND target_id = $1",
    )
    .bind(project_id)
    .fetch_all(pool)
    .await?;
    assert_eq!(audit.len(), 1);
    assert_eq!(audit[0]["acquisition_id"], json!(offer.acquisition_id));
    assert_eq!(audit[0]["revision_id"], revision["revision_id"]);
    assert_eq!(audit[0]["site_runner_id"], json!(runner));
    assert!(!audit[0].to_string().contains(token));

    // An environment changed after redemption must not promote a second revision.
    let sync_path = format!("/api/v1/playbooks/projects/{project_id}/sync");
    let sync_body = json!({
        "base_revision_id": revision["revision_id"],
        "execution_environment_id": workspace.execution_environment.id,
        "outbound_runner": {"runner_id": runner, "generation": 1}
    })
    .to_string();
    let sync_app = app.clone();
    let sync_cookie = cookie.to_owned();
    let sync = tokio::spawn(async move {
        common::request(
            &sync_app,
            "POST",
            &sync_path,
            Some(&sync_body),
            Some(&sync_cookie),
        )
        .await
    });
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(25));
        loop {
            tick.tick().await;
            let queued: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM playbook_outbound_git_acquisition WHERE runner_id = $1 AND project_id = $2 AND phase = 'queued')",
            ).bind(runner).bind(project_id).fetch_one(pool).await?;
            if queued { return Ok::<_, sqlx::Error>(()); }
        }
    }).await??;
    let response = post(
        app,
        &ControlAction::Claim.path(runner),
        json!({"protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1}),
        None,
        Some(&credential),
        "https",
    )
    .await?;
    assert_eq!(response.status(), StatusCode::OK);
    let WorkOffer::Acquisition(offer) =
        serde_json::from_slice(&to_bytes(response.into_body(), 8192).await?)?
    else {
        return Err("expected second acquisition offer".into());
    };
    let (image, image_digest) = workspace
        .execution_environment
        .image
        .split_once('@')
        .ok_or("missing digest")?;
    let redemption = json!({
        "protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1,
        "work": {"kind": "acquisition", "work": {
            "acquisition_id": offer.acquisition_id,
            "image": {"requested_image": offer.image.image, "image": image, "image_digest": image_digest}
        }}
    });
    assert_eq!(
        post(app, &redeem, redemption, None, Some(&credential), "https")
            .await?
            .status(),
        StatusCode::OK
    );
    sqlx::query("UPDATE playbook_execution_environment SET updated_at = updated_at + interval '1 second' WHERE id = $1")
        .bind(workspace.execution_environment.id).execute(pool).await?;
    let report = json!({
        "protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1,
        "work": {"kind": "acquisition", "work": {
            "acquisition_id": offer.acquisition_id,
            "result": {"status": "acquired", "result": {
                "acquisition_id": offer.acquisition_id, "destination": remote,
                "auth_kind": "https_bearer", "source_commit_oid": "b".repeat(40),
                "tree_sha256": digest, "entries": entries
            }}
        }}
    });
    assert_eq!(
        post(app, &progress, report, None, Some(&credential), "https")
            .await?
            .status(),
        StatusCode::NO_CONTENT
    );
    let (status, _) = tokio::time::timeout(std::time::Duration::from_secs(10), sync).await???;
    assert_eq!(status, StatusCode::CONFLICT);
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM playbook_project_revision WHERE project_id = $1")
            .bind(project_id)
            .fetch_one(pool)
            .await?;
    assert_eq!(count, 1);

    // Drop the operator request after each irreversible handoff point. The
    // exact acquisition must disappear before another runner action is tried.
    for after_redeem in [false, true] {
        let sync = spawn_git_sync(
            app,
            cookie,
            project_id,
            revision["revision_id"].clone(),
            workspace.execution_environment.id,
            runner,
        );
        wait_git_queue(pool, runner, project_id, None, true).await?;
        let response = post(
            app,
            &ControlAction::Claim.path(runner),
            json!({"protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1}),
            None,
            Some(&credential),
            "https",
        )
        .await?;
        assert_eq!(response.status(), StatusCode::OK);
        let WorkOffer::Acquisition(offer) =
            serde_json::from_slice(&to_bytes(response.into_body(), 8192).await?)?
        else {
            return Err("expected acquisition offer".into());
        };
        let redemption = git_redemption(&offer, &workspace.execution_environment.image)?;
        if after_redeem {
            assert_eq!(
                post(
                    app,
                    &redeem,
                    redemption.clone(),
                    None,
                    Some(&credential),
                    "https"
                )
                .await?
                .status(),
                StatusCode::OK
            );
        }
        sync.abort();
        assert!(sync.await.unwrap_err().is_cancelled());
        wait_git_queue(pool, runner, project_id, Some(offer.acquisition_id), false).await?;
        let report = git_report(offer.acquisition_id, remote, &entries, &digest);
        for (path, payload) in [(&redeem, redemption), (&progress, report)] {
            let response = post(app, path, payload, None, Some(&credential), "https").await?;
            assert_eq!(response.status(), StatusCode::CONFLICT);
            let error: Value =
                serde_json::from_slice(&to_bytes(response.into_body(), 4096).await?)?;
            assert_eq!(error["reason_code"], json!(ACQUISITION_LEASE_STALE_REASON));
        }
        assert_git_effects(pool, project_id).await?;
    }

    // Both replacing and deleting the stored value invalidate a redeemed
    // credential, without returning the value to the operator.
    for clear in [false, true] {
        harness
            .state
            .services
            .secret_store
            .set_secret(secret_id, token)
            .await?;
        let sync = spawn_git_sync(
            app,
            cookie,
            project_id,
            revision["revision_id"].clone(),
            workspace.execution_environment.id,
            runner,
        );
        wait_git_queue(pool, runner, project_id, None, true).await?;
        let response = post(
            app,
            &ControlAction::Claim.path(runner),
            json!({"protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1}),
            None,
            Some(&credential),
            "https",
        )
        .await?;
        assert_eq!(response.status(), StatusCode::OK);
        let WorkOffer::Acquisition(offer) =
            serde_json::from_slice(&to_bytes(response.into_body(), 8192).await?)?
        else {
            return Err("expected acquisition offer".into());
        };
        let redemption = git_redemption(&offer, &workspace.execution_environment.image)?;
        assert_eq!(
            post(app, &redeem, redemption, None, Some(&credential), "https")
                .await?
                .status(),
            StatusCode::OK
        );
        if clear {
            harness
                .state
                .services
                .secret_store
                .delete_secret(secret_id)
                .await?;
        } else {
            harness
                .state
                .services
                .secret_store
                .set_secret(secret_id, "synthetic-rotated-token")
                .await?;
        }
        let report = git_report(offer.acquisition_id, remote, &entries, &digest);
        assert_eq!(
            post(app, &progress, report, None, Some(&credential), "https")
                .await?
                .status(),
            StatusCode::NO_CONTENT
        );
        let (status, _) =
            tokio::time::timeout(std::time::Duration::from_secs(10), sync).await???;
        assert_eq!(status, StatusCode::FORBIDDEN);
        assert_git_effects(pool, project_id).await?;
    }
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis"]
async fn addressed_git_ssh_keeps_the_last_revision_when_its_inherited_binding_is_unavailable()
-> TestResult {
    let harness = isolated_app::harness_with("git_ssh_record", 15, |settings| {
        settings.ansible_runner.outbound_origin = Some(ORIGIN.to_owned());
        settings.database.min_connections = 1;
        settings.database.max_connections = 4;
    })
    .await?;
    let result = check_addressed_git_ssh(&harness).await;
    isolated_app::shutdown(harness).await?;
    result
}

async fn check_addressed_git_ssh(harness: &isolated_app::Harness) -> TestResult {
    let app = &harness.app;
    let pool = &harness.state.db_pool;
    let cookie = harness.cookie.as_str();
    let workspace = project_workspace::seed_workspace(
        pool,
        InventorySelection::Native {
            sources: vec!["inventory.yml".into()],
            ssh_record_id: None,
        },
    )
    .await?;
    let site = seed_site(pool, "git-ssh-site").await?;
    let credential = fixture_credential();
    let runner =
        seed_enrolled_runner(pool, site, "Git SSH runner", &sha256_hex(&credential)).await?;
    let [base, record, key] = [(); 3].map(|_| Uuid::now_v7());
    for (id, parent, params) in [
        (base, None, json!({"credentials":{"private_key":key}})),
        (
            record,
            Some(base),
            json!({"host":"192.0.2.10","port":2222,"credentials":{"username":"git"}}),
        ),
    ] {
        sqlx::query("INSERT INTO connconf_record (id,name,protocol,base_record_id,enabled,params) VALUES ($1,$2,'ssh',$3,true,$4)")
            .bind(id).bind(format!("ssh-{id}")).bind(parent).bind(params).execute(pool).await?;
    }
    sqlx::query("INSERT INTO secrets_variable (id,key,is_masked,is_protected,kind,description) VALUES ($1,$2,true,false,'field','')")
        .bind(key).bind(format!("ssh-{key}")).execute(pool).await?;
    sqlx::query("INSERT INTO secret_usage_binding (consumer_type,consumer_id,field_key,owner_scope_type,owner_scope_id,secret_id) VALUES ('connection_config:record',$1,'credentials.private_key','connection_config',$1,$2)")
        .bind(base).bind(key).execute(pool).await?;
    let fixture_key = "synthetic-ssh-key";
    harness
        .state
        .services
        .secret_store
        .set_secret(key, fixture_key)
        .await?;
    let pin = "[192.0.2.10]:2222 ssh-ed25519 YWJj";
    piping_inventory_domain::shared::host_key_pins::upsert_lines(pool, &[pin.into()]).await?;
    let remote = "ssh://git@192.0.2.10:2222/synthetic.git";
    let (status, body) = common::request(
        app, "POST", "/api/v1/playbooks/projects",
        Some(&json!({"name":"SSH fixture","source":{"kind":"git","url":remote,"reference":"main","auth":{"kind":"ssh_record","ssh_record_id":record}}}).to_string()),
        Some(cookie),
    ).await?;
    assert_eq!(
        status,
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&body)
    );
    let project: Uuid =
        serde_json::from_value(serde_json::from_slice::<Value>(&body)?["id"].clone())?;
    let entries = [piping_contracts::playbook_runner::SnapshotEntry {
        path: "site.yml".into(),
        content: piping_contracts::playbook_runner::SnapshotContent::File {
            bytes: b"- hosts: all\n  tasks: []\n".to_vec(),
            executable: false,
        },
    }];
    let digest = piping_contracts::playbook_runner::snapshot_tree_sha256(&entries)?;
    let mut revision = Value::Null;
    for expected in [
        StatusCode::CREATED,
        StatusCode::BAD_GATEWAY,
        StatusCode::CONFLICT,
        StatusCode::FORBIDDEN,
    ] {
        if expected == StatusCode::BAD_GATEWAY {
            sqlx::query("DELETE FROM ssh_host_key_pin WHERE host = $1 AND port = $2")
                .bind("192.0.2.10")
                .bind(2222)
                .execute(pool)
                .await?;
        }
        let sync = spawn_git_sync(
            app,
            cookie,
            project,
            revision.clone(),
            workspace.execution_environment.id,
            runner,
        );
        wait_git_queue(pool, runner, project, None, true).await?;
        let response = post(
            app,
            &ControlAction::Claim.path(runner),
            json!({"protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1}),
            None,
            Some(&credential),
            "https",
        )
        .await?;
        assert_eq!(response.status(), StatusCode::OK);
        let WorkOffer::Acquisition(offer) =
            serde_json::from_slice(&to_bytes(response.into_body(), 8192).await?)?
        else {
            return Err("expected acquisition offer".into());
        };
        let response = post(
            app,
            &ControlAction::Redeem.path(runner),
            git_redemption(&offer, &workspace.execution_environment.image)?,
            None,
            Some(&credential),
            "https",
        )
        .await?;
        if expected == StatusCode::BAD_GATEWAY {
            assert_eq!(response.status(), StatusCode::NO_CONTENT);
            assert!(to_bytes(response.into_body(), 8192).await?.is_empty());
            let (status, body) =
                tokio::time::timeout(std::time::Duration::from_secs(10), sync).await???;
            assert_eq!(status, StatusCode::BAD_GATEWAY);
            let error: Value = serde_json::from_slice(&body)?;
            assert_eq!(
                error["reason_code"],
                AcquireFailureCode::HostKeyRejected.as_str()
            );
            assert!(!String::from_utf8_lossy(&body).contains(fixture_key));
            let current: Uuid = sqlx::query_scalar(
                "SELECT current_revision_id FROM playbook_project WHERE id = $1",
            )
            .bind(project)
            .fetch_one(pool)
            .await?;
            assert_eq!(revision, json!(current));
            assert_git_effects(pool, project).await?;
            piping_inventory_domain::shared::host_key_pins::upsert_lines(pool, &[pin.into()])
                .await?;
            continue;
        }
        assert_eq!(response.status(), StatusCode::OK);
        let RedeemedWork::Acquisition(redeemed) =
            serde_json::from_slice(&to_bytes(response.into_body(), 64 * 1024).await?)?
        else {
            return Err("expected redeemed acquisition".into());
        };
        let AcquireAuth::SshKey { connection } = redeemed.request.auth else {
            return Err("expected the delegated SSH credential".into());
        };
        assert_eq!(connection["credentials"]["private_key"], json!(fixture_key));
        assert_eq!(connection["known_hosts_lines"], json!([pin]));
        let mut writer = None;
        if expected == StatusCode::CONFLICT {
            let mut tx = pool.begin().await?;
            sqlx::query("SELECT id FROM secret_usage_binding WHERE secret_id = $1 FOR UPDATE")
                .bind(key)
                .fetch_one(&mut *tx)
                .await?;
            writer = Some(tx);
        } else if expected == StatusCode::FORBIDDEN {
            sqlx::query("DELETE FROM secret_usage_binding WHERE secret_id = $1")
                .bind(key)
                .execute(pool)
                .await?;
        }
        let mut receipt = git_report(offer.acquisition_id, remote, &entries, &digest);
        receipt["work"]["work"]["result"]["result"]["auth_kind"] = json!("ssh_key");
        if expected != StatusCode::CREATED {
            receipt["work"]["work"]["result"]["result"]["source_commit_oid"] =
                json!("d".repeat(40));
        }
        let response = tokio::time::timeout(
            std::time::Duration::from_secs(10),
            post(
                app,
                &ControlAction::Progress.path(runner),
                receipt,
                None,
                Some(&credential),
                "https",
            ),
        )
        .await??;
        assert_eq!(response.status(), StatusCode::NO_CONTENT);
        if let Some(tx) = writer {
            tx.rollback().await?;
        }
        let (status, body) =
            tokio::time::timeout(std::time::Duration::from_secs(10), sync).await???;
        assert_eq!(status, expected, "{}", String::from_utf8_lossy(&body));
        assert!(!String::from_utf8_lossy(&body).contains(fixture_key));
        if expected == StatusCode::CREATED {
            revision = serde_json::from_slice::<Value>(&body)?["revision_id"].clone();
        }
        let current: Uuid =
            sqlx::query_scalar("SELECT current_revision_id FROM playbook_project WHERE id = $1")
                .bind(project)
                .fetch_one(pool)
                .await?;
        assert_eq!(revision, json!(current));
        assert_git_effects(pool, project).await?;
    }
    let groups: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_run_group")
        .fetch_one(pool)
        .await?;
    assert_eq!(groups, 0);
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis"]
async fn addressed_git_drop_waits_for_enqueue_commit() -> TestResult {
    let harness = isolated_app::harness_with("git_enqueue_drop", 14, |settings| {
        settings.ansible_runner.outbound_origin = Some(ORIGIN.to_owned());
        settings.database.min_connections = 1;
        settings.database.max_connections = 4;
    })
    .await?;
    let result = check_git_drop_during_enqueue(&harness).await;
    isolated_app::shutdown(harness).await?;
    result
}

async fn check_git_drop_during_enqueue(harness: &isolated_app::Harness) -> TestResult {
    let app = &harness.app;
    let pool = &harness.state.db_pool;
    let cookie = harness.cookie.as_str();
    let workspace = project_workspace::seed_workspace(
        pool,
        InventorySelection::Native {
            sources: vec!["inventory.yml".into()],
            ssh_record_id: None,
        },
    )
    .await?;
    let site = seed_site(pool, "git-enqueue-site").await?;
    let credential = fixture_credential();
    let runner =
        seed_enrolled_runner(pool, site, "Enqueue runner", &sha256_hex(&credential)).await?;
    let (status, body) = common::request(
        app, "POST", "/api/v1/playbooks/projects",
        Some(&json!({"name":"Enqueue fixture","source":{"kind":"git","url":"https://git.example.test/enqueue.git","reference":"main","auth":{"kind":"anonymous"}}}).to_string()),
        Some(cookie),
    ).await?;
    assert_eq!(status, StatusCode::CREATED);
    let project: Uuid =
        serde_json::from_value(serde_json::from_slice::<Value>(&body)?["id"].clone())?;

    // Pause COMMIT in PostgreSQL after the INSERT, before the queued row is visible.
    sqlx::raw_sql(
        "CREATE FUNCTION hold_git_enqueue_commit() RETURNS trigger LANGUAGE plpgsql AS $$
         BEGIN PERFORM pg_advisory_xact_lock(83342); RETURN NEW; END $$;
         CREATE CONSTRAINT TRIGGER hold_git_enqueue_commit
         AFTER INSERT ON playbook_outbound_git_acquisition DEFERRABLE INITIALLY DEFERRED
         FOR EACH ROW EXECUTE FUNCTION hold_git_enqueue_commit();",
    )
    .execute(pool)
    .await?;
    let mut gate = pool.begin().await?;
    let gate_pid: i32 = sqlx::query_scalar("SELECT pg_backend_pid()")
        .fetch_one(&mut *gate)
        .await?;
    sqlx::query("SELECT pg_advisory_xact_lock(83342)")
        .execute(&mut *gate)
        .await?;
    let sync = spawn_git_sync(
        app,
        cookie,
        project,
        Value::Null,
        workspace.execution_environment.id,
        runner,
    );
    let enqueue_pid = wait_for_git_tx_blocked_by(pool, gate_pid).await;
    sync.abort();
    assert!(sync.await.unwrap_err().is_cancelled());
    let enqueue_pid = enqueue_pid?;
    let cancel_pid = wait_for_git_tx_blocked_by(pool, enqueue_pid).await?;
    gate.commit().await?;
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(25));
        loop {
            tick.tick().await;
            let finished: bool = sqlx::query_scalar(
                "SELECT NOT EXISTS(SELECT 1 FROM pg_stat_activity WHERE pid = ANY($1)
                 AND pid <> pg_backend_pid() AND xact_start IS NOT NULL)",
            )
            .bind(vec![enqueue_pid, cancel_pid])
            .fetch_one(pool)
            .await?;
            if finished {
                return Ok::<_, sqlx::Error>(());
            }
        }
    })
    .await??;
    let response = post(
        app,
        &ControlAction::Claim.path(runner),
        json!({"protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1}),
        None,
        Some(&credential),
        "https",
    )
    .await?;
    assert_eq!(response.status(), StatusCode::NO_CONTENT);
    let counts: (i64, i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM playbook_outbound_git_acquisition WHERE project_id = $1),
                (SELECT count(*) FROM playbook_project_revision WHERE project_id = $1),
                (SELECT count(*) FROM playbook_run_group)",
    )
    .bind(project)
    .fetch_one(pool)
    .await?;
    assert_eq!(counts, (0, 0, 0));
    Ok(())
}

async fn wait_for_git_tx_blocked_by(pool: &sqlx::PgPool, blocker: i32) -> TestResult<i32> {
    let pid = tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(25));
        loop {
            tick.tick().await;
            let waiting: Option<i32> = sqlx::query_scalar(
                "SELECT pid FROM pg_stat_activity WHERE datname = current_database()
                 AND $1 = ANY(pg_blocking_pids(pid))",
            )
            .bind(blocker)
            .fetch_optional(pool)
            .await?;
            if let Some(pid) = waiting {
                return Ok::<_, sqlx::Error>(pid);
            }
        }
    })
    .await??;
    Ok(pid)
}

fn spawn_git_sync(
    app: &Router,
    cookie: &str,
    project: Uuid,
    base: Value,
    environment: Uuid,
    runner: Uuid,
) -> tokio::task::JoinHandle<TestResult<(StatusCode, Vec<u8>)>> {
    let app = app.clone();
    let cookie = cookie.to_owned();
    tokio::spawn(async move {
        let path = format!("/api/v1/playbooks/projects/{project}/sync");
        let body = json!({
            "base_revision_id": base, "execution_environment_id": environment,
            "outbound_runner": {"runner_id": runner, "generation": 1}
        })
        .to_string();
        common::request(&app, "POST", &path, Some(&body), Some(&cookie)).await
    })
}

async fn wait_git_queue(
    pool: &sqlx::PgPool,
    runner: Uuid,
    project: Uuid,
    acquisition: Option<Uuid>,
    exists: bool,
) -> TestResult {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        let mut tick = tokio::time::interval(std::time::Duration::from_millis(25));
        loop {
            tick.tick().await;
            let found: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM playbook_outbound_git_acquisition WHERE runner_id = $1 AND project_id = $2 AND ($3::uuid IS NULL OR acquisition_id = $3))",
            ).bind(runner).bind(project).bind(acquisition).fetch_one(pool).await?;
            if found == exists { return Ok::<_, sqlx::Error>(()); }
        }
    }).await??;
    Ok(())
}

fn git_redemption(
    offer: &piping_contracts::outbound_runner::AcquisitionOffer,
    configured_image: &str,
) -> TestResult<Value> {
    let (image, digest) = configured_image.split_once('@').ok_or("missing digest")?;
    Ok(json!({
        "protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1,
        "work": {"kind": "acquisition", "work": {
            "acquisition_id": offer.acquisition_id,
            "image": {"requested_image": offer.image.image, "image": image, "image_digest": digest}
        }}
    }))
}

fn git_report(
    acquisition: Uuid,
    remote: &str,
    entries: &[piping_contracts::playbook_runner::SnapshotEntry],
    digest: &str,
) -> Value {
    json!({
        "protocol_version": RUNNER_CONTRACT_VERSION, "generation": 1,
        "work": {"kind": "acquisition", "work": {
            "acquisition_id": acquisition,
            "result": {"status": "acquired", "result": {
                "acquisition_id": acquisition, "destination": remote,
                "auth_kind": "https_bearer", "source_commit_oid": "c".repeat(40),
                "tree_sha256": digest, "entries": entries
            }}
        }}
    })
}

async fn assert_git_effects(pool: &sqlx::PgPool, project: Uuid) -> TestResult {
    let counts: (i64, i64) = sqlx::query_as(
        "SELECT (SELECT count(*) FROM playbook_project_revision WHERE project_id = $1),
                (SELECT count(*) FROM audit_event WHERE event_type = 'playbook.project.synced' AND target_id = $1)",
    ).bind(project).fetch_one(pool).await?;
    assert_eq!(counts, (1, 1));
    Ok(())
}

async fn post(
    app: &Router,
    path: &str,
    body: Value,
    cookie: Option<&str>,
    bearer: Option<&str>,
    forwarded_proto: &str,
) -> TestResult<Response> {
    let mut request = Request::post(path)
        .header("content-type", "application/json")
        .header("x-forwarded-proto", forwarded_proto)
        .header("x-forwarded-host", AUTHORITY);
    if let Some(cookie) = cookie {
        request = request.header("cookie", cookie);
    }
    if let Some(bearer) = bearer {
        request = request.header("authorization", format!("Bearer {bearer}"));
    }
    Ok(app
        .clone()
        .oneshot(request.body(Body::from(body.to_string()))?)
        .await?)
}

fn fixture_credential() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

fn enrollment(grant: &str, credential: &str) -> Value {
    json!({ "grant": grant, "credential_sha256": sha256_hex(credential) })
}

async fn heartbeat(
    app: &Router,
    runner_id: Uuid,
    credential: &str,
    generation: i64,
) -> TestResult<StatusCode> {
    let response = post(
        app,
        &ControlAction::Heartbeat.path(runner_id),
        json!({ "protocol_version": RUNNER_CONTRACT_VERSION, "generation": generation }),
        None,
        Some(credential),
        "https",
    )
    .await?;
    Ok(response.status())
}

/// Health columns that a denied heartbeat must leave untouched.
async fn health_snapshot(
    pool: &sqlx::PgPool,
    runner_id: Uuid,
) -> TestResult<(Option<String>, Option<i32>)> {
    Ok(sqlx::query_as::<_, (Option<String>, Option<i32>)>(
        "SELECT last_seen_at::text, last_seen_protocol_version \
           FROM playbook_outbound_runner WHERE id = $1",
    )
    .bind(runner_id)
    .fetch_one(pool)
    .await?)
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL and Redis"]
async fn explicit_grant_consumption_and_control_generation_are_fenced() -> TestResult {
    let harness = isolated_app::harness_with("outbound_runner", 11, |settings| {
        settings.ansible_runner.outbound_origin = Some(ORIGIN.to_owned());
    })
    .await?;
    let result = check_control(&harness).await;
    isolated_app::shutdown(harness).await?;
    result
}

async fn check_control(harness: &isolated_app::Harness) -> TestResult {
    let app = &harness.app;
    let admin = Some(harness.cookie.as_str());
    let pool = &harness.state.db_pool;
    let site_id = seed_site(pool, "isolated-runner-test").await?;
    let runner_id = Uuid::new_v4();
    let other_id = Uuid::new_v4();
    let grant = fixture_credential();
    let other_grant = fixture_credential();
    let first = fixture_credential();
    let second = fixture_credential();
    let grant_request = json!({
        "runner_id": runner_id,
        "site_id": site_id,
        "name": "control runner",
        "grant_sha256": sha256_hex(&grant),
    });
    assert_eq!(
        post(app, ADMIN, grant_request.clone(), None, None, "https")
            .await?
            .status(),
        StatusCode::UNAUTHORIZED
    );
    let created = post(app, ADMIN, grant_request, admin, None, "https").await?;
    assert_eq!(created.status(), StatusCode::CREATED);
    let body: Value = serde_json::from_slice(&to_bytes(created.into_body(), 8192).await?)?;
    assert!(
        body.get("enroll_command").and_then(Value::as_str)
            == Some(
                format!("piping-ansible-runner --enroll-outbound '{ORIGIN}' {runner_id}").as_str()
            )
    );
    let duplicate_name = json!({
        "runner_id": Uuid::new_v4(),
        "site_id": site_id,
        "name": "control runner",
        "grant_sha256": sha256_hex(&fixture_credential()),
    });
    assert_eq!(
        post(app, ADMIN, duplicate_name, admin, None, "https")
            .await?
            .status(),
        StatusCode::CONFLICT
    );
    let missing_name = json!({
        "runner_id": Uuid::new_v4(),
        "site_id": site_id,
        "grant_sha256": sha256_hex(&fixture_credential()),
    });
    assert_eq!(
        post(app, ADMIN, missing_name, admin, None, "https")
            .await?
            .status(),
        StatusCode::BAD_REQUEST
    );
    assert_eq!(
        post(
            app,
            ADMIN,
            json!({
                "runner_id": other_id,
                "site_id": site_id,
                "name": "control other runner",
                "grant_sha256": sha256_hex(&other_grant),
            }),
            admin,
            None,
            "https",
        )
        .await?
        .status(),
        StatusCode::CREATED
    );
    let enroll = ControlAction::Enroll.path(runner_id);
    for (path, proto) in [
        (ControlAction::Enroll.path(other_id), "https"),
        (enroll.clone(), "http"),
    ] {
        assert_eq!(
            post(app, &path, enrollment(&grant, &first), None, None, proto)
                .await?
                .status(),
            StatusCode::FORBIDDEN
        );
    }
    let (a, b) = tokio::join!(
        post(
            app,
            &enroll,
            enrollment(&grant, &first),
            None,
            None,
            "https"
        ),
        post(
            app,
            &enroll,
            enrollment(&grant, &second),
            None,
            None,
            "https"
        ),
    );
    let holder = match (a?.status(), b?.status()) {
        (StatusCode::OK, StatusCode::FORBIDDEN) => &first,
        (StatusCode::FORBIDDEN, StatusCode::OK) => &second,
        (a, b) => panic!("expected exactly one enrollment; got {a} and {b}"),
    };
    assert_eq!(heartbeat(app, runner_id, holder, 1).await?, StatusCode::OK);
    assert_eq!(
        heartbeat(app, other_id, holder, 1).await?,
        StatusCode::UNAUTHORIZED
    );
    let (assigned_site, fresh): (Uuid, bool) = sqlx::query_as(
        "SELECT site_id, last_seen_at IS NOT NULL FROM playbook_outbound_runner WHERE id = $1",
    )
    .bind(runner_id)
    .fetch_one(pool)
    .await?;
    assert_eq!((assigned_site, fresh), (site_id, true));

    // A consumed grant cannot be replayed, even with a fresh credential. The
    // duplicate digest is rejected and the live holder and generation stand.
    let replay = fixture_credential();
    assert_eq!(
        post(
            app,
            &enroll,
            enrollment(&grant, &replay),
            None,
            None,
            "https"
        )
        .await?
        .status(),
        StatusCode::FORBIDDEN
    );
    assert_eq!(heartbeat(app, runner_id, holder, 1).await?, StatusCode::OK);

    let next_grant = fixture_credential();
    let rotate = format!("{ADMIN}/{runner_id}/rotate");
    let rotate_request = json!({
        "expected_generation": 1, "grant_sha256": sha256_hex(&next_grant),
    });
    assert_eq!(
        post(app, &rotate, rotate_request.clone(), admin, None, "https")
            .await?
            .status(),
        StatusCode::OK
    );
    assert_eq!(
        post(app, &rotate, rotate_request, admin, None, "https")
            .await?
            .status(),
        StatusCode::CONFLICT
    );
    assert_eq!(
        heartbeat(app, runner_id, holder, 1).await?,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        post(
            app,
            &enroll,
            enrollment(&grant, &first),
            None,
            None,
            "https"
        )
        .await?
        .status(),
        StatusCode::FORBIDDEN
    );
    // The previous generation's credential digest is burned: presenting it
    // under the fresh grant is denied and does not consume that grant.
    assert_eq!(
        post(
            app,
            &enroll,
            enrollment(&next_grant, holder),
            None,
            None,
            "https"
        )
        .await?
        .status(),
        StatusCode::FORBIDDEN
    );
    let rotated_credential = fixture_credential();
    assert_eq!(
        post(
            app,
            &enroll,
            enrollment(&next_grant, &rotated_credential),
            None,
            None,
            "https",
        )
        .await?
        .status(),
        StatusCode::OK
    );
    assert_eq!(
        heartbeat(app, runner_id, &rotated_credential, 2).await?,
        StatusCode::OK
    );
    // A stale generation is denied and leaves the recorded health untouched.
    let health = health_snapshot(pool, runner_id).await?;
    assert_eq!(
        heartbeat(app, runner_id, &rotated_credential, 3).await?,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(health_snapshot(pool, runner_id).await?, health);
    assert_eq!(
        post(
            app,
            &format!("{ADMIN}/{runner_id}/revoke"),
            json!({ "expected_generation": 2 }),
            admin,
            None,
            "https",
        )
        .await?
        .status(),
        StatusCode::OK
    );
    assert_eq!(
        heartbeat(app, runner_id, &rotated_credential, 2).await?,
        StatusCode::UNAUTHORIZED
    );
    // Retire the never-enrolled runner too, so the site has no live scope.
    assert_eq!(
        post(
            app,
            &format!("{ADMIN}/{other_id}/revoke"),
            json!({ "expected_generation": 1 }),
            admin,
            None,
            "https",
        )
        .await?
        .status(),
        StatusCode::OK
    );
    let retired: Vec<(Uuid, Option<Uuid>)> = sqlx::query_as(
        "SELECT id, site_id FROM playbook_outbound_runner WHERE id = ANY($1) ORDER BY id",
    )
    .bind([runner_id, other_id].as_slice())
    .fetch_all(pool)
    .await?;
    assert_eq!(retired.len(), 2);
    assert!(retired.iter().all(|(_, site_id)| site_id.is_none()));
    // Both rows are permanent tombstones; an ordinary site deletion now works.
    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL piping.inventory_origin = 'native'")
        .execute(&mut *tx)
        .await?;
    let deleted = sqlx::query("DELETE FROM dcim_site WHERE id = $1")
        .bind(site_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    assert_eq!(deleted.rows_affected(), 1);
    Ok(())
}
