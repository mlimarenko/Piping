//! REST proof for the builtin catalog lookup: the endpoint is behind the normal
//! job-template read permission, and startup seeding is visible through it.

mod common;
#[path = "common/isolated_app.rs"]
mod isolated_app;
#[path = "common/project_workspace.rs"]
mod project_workspace;

use std::path::Path;

use axum::http::StatusCode;
use common::execution_image_resolver::ExecutionImageResolver;
use piping_backend::contexts::playbooks::application::CreateProjectInput;
use piping_backend::contexts::playbooks::application::catalog_loader::load_system_catalog as load_catalog_with_owner;
use piping_backend::contexts::playbooks::domain::{ProjectSource, job_id, project_id};
use piping_backend::contexts::playbooks::infrastructure::persistence::PlaybookRepository;
use piping_backend::contexts::playbooks::infrastructure::persistence::SqlxPlaybookRepository;
use uuid::Uuid;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn schedule_history_is_addressed_and_contains_only_its_occurrences() -> TestResult {
    use chrono::{DateTime, Timelike, Utc};
    use piping_backend::contexts::playbooks::domain::InventorySelection;
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};
    use serde_json::{Value, json};
    use std::time::Duration;

    let (harness, _resolver) = harness_with_image_resolver(|settings| {
        settings.server.bind = "127.0.0.1:0".into();
        settings.playbook_runtime.self_callback_base_url = "http://127.0.0.1:1".into();
        settings.playbook_runtime.schedule_poll_interval_ms = 100;
        settings.license.base_url.clear();
    })
    .await?;
    let (stop, shutdown) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(piping_backend::app::serve(harness.state.clone(), async {
        let _ = shutdown.await;
    }));
    let result = async {
        let pool = &harness.state.db_pool;
        let target = insert_inventory_vm(pool, "history-target", "198.18.61.10/24").await?;
        let target_set = Uuid::now_v7();
        sqlx::query("INSERT INTO playbook_target_set (id,name,mode) VALUES ($1,'history-targets','static')")
            .bind(target_set).execute(pool).await?;
        let workspace = project_workspace::seed_workspace(pool, InventorySelection::Managed { target_set_id: target_set }).await?;
        let template = workspace.template.id;
        let mut redis = harness.state.redis.clone();

        let owner = Uuid::now_v7();
        let owner_name = format!("history-owner-{}", owner.simple());
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
            .bind(owner).bind(&owner_name).bind(format!("{owner_name}@example.invalid")).execute(pool).await?;
        sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
            .bind(owner).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
        sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ('history-owner','allow',$1,$2,$3,'[]')")
            .bind(json!([Action::Create, Action::Read, Action::Execute, Action::ExecuteNative, Action::Connect, Action::DelegateCredentials]))
            .bind(json!([ResourceType::PlaybookSchedule, ResourceType::PlaybookJobTemplate, ResourceType::PlaybookProject,
                ResourceType::PlaybookProjectRevision, ResourceType::PlaybookExecutionEnvironment, ResourceType::PlaybookTargetSet, ResourceType::ConnectionTarget]))
            .bind(json!([format!("user:{owner}")])).execute(pool).await?;
        let _: i64 = redis::cmd("INCR").arg("access_control:policies:version").query_async(&mut redis).await?;
        let owner_cookie = common::login_and_get_cookie(&harness.app, &owner_name, common::TEST_ADMIN_PASSWORD)
            .await.ok_or("owner login failed")?;
        let schedule_request = |name| json!({
            "template_id":template, "name":name, "cron_expression":"0 3 * * *",
            "timezone":"Europe/Paris", "enabled":true,
            "metadata":{"pre_dispatch_refusal":"credentials_unavailable"},
            "targets":{"kind":"fixed","targets":[{"hostname":"history-target","target_id":target,"source_id":target}]}
        }).to_string();
        let mut schedules = Vec::new();
        let before = Utc::now();
        for name in ["history-one", "history-two"] {
            let (status, body) = common::request(&harness.app, "POST", "/api/v1/playbooks/schedules", Some(&schedule_request(name)), Some(&owner_cookie)).await?;
            assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
            let schedule: Value = serde_json::from_slice(&body)?;
            assert_eq!(schedule["owner_user_id"], owner.to_string());
            assert_eq!(schedule["targets"]["kind"], "fixed");
            let next: DateTime<Utc> = serde_json::from_value(schedule["next_run_at"].clone())?;
            let local = next.with_timezone(&chrono_tz::Europe::Paris);
            assert!(next > before);
            assert_eq!((local.hour(), local.minute()), (3, 0));
            schedules.push(Uuid::parse_str(schedule["id"].as_str().ok_or("schedule id missing")?)?);
        }
        // Move only the isolated cursor; the production scheduler leases and fires it.
        sqlx::query("UPDATE playbook_schedule SET next_run_at=now() WHERE id=ANY($1)")
            .bind(&schedules).execute(pool).await?;
        tokio::time::timeout(Duration::from_secs(8), async {
            let mut tick = tokio::time::interval(Duration::from_millis(50));
            loop {
                tick.tick().await;
                let count: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_run_group WHERE schedule_id=ANY($1)")
                    .bind(&schedules).fetch_one(pool).await?;
                if count == 2 { return Ok::<_, sqlx::Error>(()); }
            }
        }).await??;
        let (group, child): (Uuid, Uuid) = sqlx::query_as(
            "SELECT g.id, r.id FROM playbook_run_group g JOIN playbook_run r ON r.run_group_id=g.id WHERE g.schedule_id=$1"
        ).bind(schedules[0]).fetch_one(pool).await?;
        let manual = Uuid::now_v7();
        sqlx::query("INSERT INTO playbook_run_group (id,template_id,launch_spec,requested_by_user_id,trigger_kind,status,total_runs) SELECT $2,template_id,launch_spec,requested_by_user_id,'manual','queued',0 FROM playbook_run_group WHERE id=$1")
            .bind(group).bind(manual).execute(pool).await?;

        let uri = format!("/api/v1/playbooks/run-groups?schedule_id={}&template_id={template}", schedules[0]);
        let (status, body) = common::request(&harness.app, "GET", &uri, None, Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let history: Value = serde_json::from_slice(&body)?;
        assert_eq!(history["total"], 1);
        assert_eq!(history["items"].as_array().ok_or("items missing")?.len(), 1);
        assert_eq!(history["items"][0]["id"], group.to_string());
        assert_eq!(history["items"][0]["schedule_id"], schedules[0].to_string());
        assert_eq!(history["items"][0]["requested_by_user_id"], owner.to_string());
        let (status, body) = common::request(&harness.app, "GET", &format!("/api/v1/playbooks/run-groups/{group}"), None, Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        let detail: Value = serde_json::from_slice(&body)?;
        assert_eq!(detail["run_group"]["id"], group.to_string());
        assert_eq!(detail["runs"].as_array().ok_or("runs missing")?.len(), 1);
        assert_eq!(detail["runs"][0]["id"], child.to_string());
        assert_eq!(detail["runs"][0]["target_id"], target.to_string());
        let (status, body) = common::request(&harness.app, "GET", &format!("{uri}&limit=1&offset=1"), None, Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        let tail: Value = serde_json::from_slice(&body)?;
        assert_eq!(tail["total"], 1);
        assert_eq!(tail["items"], json!([]));

        let reader = Uuid::now_v7();
        let username = format!("history-reader-{}", reader.simple());
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
            .bind(reader).bind(&username).bind(format!("{username}@example.invalid")).execute(pool).await?;
        sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
            .bind(reader).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
        for (resource_type, resources) in [
            (ResourceType::PlaybookRunGroup, json!([])),
            (ResourceType::PlaybookSchedule, json!([schedules[0]])),
        ] {
            sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ($1,'allow',$2,$3,$4,$5)")
                .bind(format!("{username}-{resource_type:?}")).bind(json!([Action::Read]))
                .bind(json!([resource_type])).bind(json!([format!("user:{reader}")])).bind(resources).execute(pool).await?;
        }
        let cookie = common::login_and_get_cookie(&harness.app, &username, common::TEST_ADMIN_PASSWORD).await.ok_or("reader login failed")?;
        let (status, body) = common::request(&harness.app, "GET", &uri, None, Some(&cookie)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let visible: Value = serde_json::from_slice(&body)?;
        assert_eq!(visible["total"], 1);
        assert_eq!(visible["items"][0]["id"], group.to_string());
        for denied in [schedules[1], Uuid::now_v7()] {
            let (status, _) = common::request(&harness.app, "GET", &format!("/api/v1/playbooks/run-groups?schedule_id={denied}"), None, Some(&cookie)).await?;
            assert_eq!(status, StatusCode::FORBIDDEN);
        }
        sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ('history-denied','deny',$1,$2,$3,$4)")
            .bind(json!([Action::Read])).bind(json!([ResourceType::PlaybookSchedule]))
            .bind(json!([format!("user:{reader}")])).bind(json!([format!("playbook_schedule:{}", schedules[0])]))
            .execute(pool).await?;
        sqlx::query("UPDATE rbac_policy SET actions=$1 WHERE name='history-owner'")
            .bind(json!([Action::Create, Action::Read, Action::ExecuteNative, Action::Connect, Action::DelegateCredentials]))
            .execute(pool).await?;
        let _: i64 = redis::cmd("INCR").arg("access_control:policies:version").query_async(&mut redis).await?;
        let (status, _) = common::request(&harness.app, "GET", &uri, None, Some(&cookie)).await?;
        assert_eq!(status, StatusCode::FORBIDDEN);

        sqlx::query("UPDATE playbook_schedule SET next_run_at=now() WHERE id=$1")
            .bind(schedules[0]).execute(pool).await?;
        tokio::time::timeout(Duration::from_secs(8), async {
            let mut tick = tokio::time::interval(Duration::from_millis(50));
            loop {
                tick.tick().await;
                let enabled: bool = sqlx::query_scalar("SELECT enabled FROM playbook_schedule WHERE id=$1")
                    .bind(schedules[0]).fetch_one(pool).await?;
                if !enabled { return Ok::<_, sqlx::Error>(()); }
            }
        }).await??;
        let (status, body) = common::request(&harness.app, "GET", &format!("/api/v1/playbooks/schedules/{}", schedules[0]), None, Some(&owner_cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        let paused: Value = serde_json::from_slice(&body)?;
        assert_eq!(paused["enabled"], false);
        assert_eq!(paused["metadata"]["owner_migration_pause_reason"], "owner_access_revoked");
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_run_group WHERE schedule_id=$1").bind(schedules[0]).fetch_one(pool).await?;
        assert_eq!(count, 1);
        Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
    }.await;
    let _ = stop.send(());
    tokio::time::timeout(Duration::from_secs(10), server).await???;
    isolated_app::shutdown(harness).await?;
    result
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn run_group_views_project_the_template_name_only_under_the_job_template_read_gate()
-> TestResult {
    use piping_backend::contexts::playbooks::domain::{InventorySelection, PlaybookRunTriggerKind};
    use piping_backend::contexts::playbooks::infrastructure::persistence::{
        CreateRunGroupRecord, PlaybookRepository, SqlxPlaybookRepository,
    };
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};
    use serde_json::{Value, json};

    let (harness, _resolver) = harness_with_image_resolver(|settings| {
        settings.server.bind = "127.0.0.1:0".into();
        settings.playbook_runtime.self_callback_base_url = "http://127.0.0.1:1".into();
        settings.license.base_url.clear();
    })
    .await?;
    let result = async {
        let pool = &harness.state.db_pool;
        let target_set = Uuid::now_v7();
        sqlx::query("INSERT INTO playbook_target_set (id,name,mode) VALUES ($1,'template-name-targets','static')")
            .bind(target_set)
            .execute(pool)
            .await?;
        let workspace = project_workspace::seed_workspace(
            pool,
            InventorySelection::Managed {
                target_set_id: target_set,
            },
        )
        .await?;
        let template = workspace.template.id;
        let template_name = workspace.template.name.clone();
        let group = SqlxPlaybookRepository::new(pool.clone())
            .create_run_group(CreateRunGroupRecord {
                launch_spec: workspace.launch_spec(Vec::new()),
                schedule_id: None,
                scheduled_for: None,
                trigger_kind: PlaybookRunTriggerKind::Manual,
                requested_by_user_id: None,
                requested_by_api_token_id: None,
                service_principal_id: None,
                metadata: json!({}),
                secret_env_authorization: None,
                ssh_record_contexts: Vec::new(),
            })
            .await?
            .run_group
            .id;
        let list_uri = format!("/api/v1/playbooks/run-groups?template_id={template}");
        let detail_uri = format!("/api/v1/playbooks/run-groups/{group}");
        let template_uri = format!("/api/v1/playbooks/job-templates/{template}");
        let mut redis = harness.state.redis.clone();

        let reader = Uuid::now_v7();
        let username = format!("template-name-reader-{}", reader.simple());
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
            .bind(reader)
            .bind(&username)
            .bind(format!("{username}@example.invalid"))
            .execute(pool)
            .await?;
        sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
            .bind(reader)
            .bind(common::TEST_ADMIN_USERNAME)
            .execute(pool)
            .await?;
        sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ('template-name-reader-runs','allow',$1,$2,$3,'[]')")
            .bind(json!([Action::Read]))
            .bind(json!([ResourceType::PlaybookRunGroup]))
            .bind(json!([format!("user:{reader}")]))
            .execute(pool)
            .await?;
        // Addressed to an unrelated template: the group stays visible and unnamed.
        let other_template = Uuid::now_v7();
        sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ('template-name-reader-template','allow',$1,$2,$3,$4)")
            .bind(json!([Action::Read]))
            .bind(json!([ResourceType::PlaybookJobTemplate]))
            .bind(json!([format!("user:{reader}")]))
            .bind(json!([other_template.to_string()]))
            .execute(pool)
            .await?;
        let _: i64 = redis::cmd("INCR")
            .arg("access_control:policies:version")
            .query_async(&mut redis)
            .await?;
        let cookie = common::login_and_get_cookie(&harness.app, &username, common::TEST_ADMIN_PASSWORD)
            .await
            .ok_or("reader login failed")?;

        let denied_view = |body: &[u8], at: &str| -> TestResult<Value> {
            let value: Value = serde_json::from_slice(body)?;
            let group = if at == "detail" {
                &value["run_group"]
            } else {
                &value["items"][0]
            };
            assert!(
                group.get("template_name").is_none(),
                "a denied template must not be named at {at}: {value}"
            );
            Ok(value)
        };
        let (status, body) = common::request(&harness.app, "GET", &list_uri, None, Some(&cookie)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let page = denied_view(&body, "list")?;
        assert_eq!(page["total"], 1, "group visibility must not change");
        let (status, body) = common::request(&harness.app, "GET", &detail_uri, None, Some(&cookie)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        denied_view(&body, "detail")?;

        // Grant the exact addressed template and both views expose its current name.
        sqlx::query("UPDATE rbac_policy SET resources=$1 WHERE name='template-name-reader-template'")
            .bind(json!([template.to_string()]))
            .execute(pool)
            .await?;
        let _: i64 = redis::cmd("INCR")
            .arg("access_control:policies:version")
            .query_async(&mut redis)
            .await?;
        let (status, body) = common::request(&harness.app, "GET", &list_uri, None, Some(&cookie)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let page: Value = serde_json::from_slice(&body)?;
        assert_eq!(page["items"][0]["template_name"], template_name);
        let (status, body) = common::request(&harness.app, "GET", &detail_uri, None, Some(&cookie)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let detail: Value = serde_json::from_slice(&body)?;
        assert_eq!(detail["run_group"]["template_name"], template_name);

        // An API token with the same address is permitted in both views and can
        // read the template itself.
        async fn issue_token(
            app: &axum::Router,
            cookie: &str,
            name: &str,
            scopes: Value,
        ) -> TestResult<String> {
            let body = json!({"name": name, "scopes": scopes}).to_string();
            let (status, body) = common::request(
                app,
                "POST",
                "/api/v1/user/settings/api-tokens",
                Some(&body),
                Some(cookie),
            )
            .await?;
            assert_eq!(
                status,
                StatusCode::CREATED,
                "{}",
                String::from_utf8_lossy(&body)
            );
            let issued: Value = serde_json::from_slice(&body)?;
            issued["token_value"]
                .as_str()
                .map(str::to_owned)
                .ok_or("missing test token".into())
        }
        let permitted = issue_token(
            &harness.app,
            &cookie,
            "template-name-scope",
            json!([
                {"action":"read","resource_type":"playbook_run_group","resource_pattern":"*"},
                {"action":"read","resource_type":"playbook_job_template","resource_pattern":"*"},
            ]),
        )
        .await?;
        let (status, body) = common::request_with_auth(&harness.app, "GET", &list_uri, None, None, Some(&permitted)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let page: Value = serde_json::from_slice(&body)?;
        assert_eq!(page["items"][0]["template_name"], template_name);
        let (status, body) = common::request_with_auth(&harness.app, "GET", &detail_uri, None, None, Some(&permitted)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let detail: Value = serde_json::from_slice(&body)?;
        assert_eq!(detail["run_group"]["template_name"], template_name);
        let (status, body) = common::request_with_auth(&harness.app, "GET", &template_uri, None, None, Some(&permitted)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));

        // A token without the job-template Read scope sees the group and no name,
        // and the same gate refuses the template read itself.
        let denied = issue_token(
            &harness.app,
            &cookie,
            "template-name-scope-denied",
            json!([
                {"action":"read","resource_type":"playbook_run_group","resource_pattern":"*"},
            ]),
        )
        .await?;
        let (status, body) = common::request_with_auth(&harness.app, "GET", &list_uri, None, None, Some(&denied)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let page = denied_view(&body, "list")?;
        assert_eq!(page["total"], 1);
        let (status, body) = common::request_with_auth(&harness.app, "GET", &detail_uri, None, None, Some(&denied)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        denied_view(&body, "detail")?;
        let (status, _) = common::request_with_auth(&harness.app, "GET", &template_uri, None, None, Some(&denied)).await?;
        assert_eq!(status, StatusCode::FORBIDDEN);

        sqlx::query("DELETE FROM playbook_run_group WHERE id=$1")
            .bind(group)
            .execute(pool)
            .await?;
        workspace.cleanup(pool).await?;
        sqlx::query("DELETE FROM playbook_target_set WHERE id=$1")
            .bind(target_set)
            .execute(pool)
            .await?;
        Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
    }
    .await;
    isolated_app::shutdown(harness).await?;
    result
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn authorized_enable_clears_only_owner_revoked_pause_marker() -> TestResult {
    use piping_backend::contexts::playbooks::domain::InventorySelection;
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};
    use serde_json::{Value, json};

    let (harness, _resolver) = harness_with_image_resolver(|settings| {
        settings.server.bind = "127.0.0.1:0".into();
        settings.playbook_runtime.self_callback_base_url = "http://127.0.0.1:1".into();
        settings.license.base_url.clear();
    })
    .await?;
    let result = async {
        let pool = &harness.state.db_pool;
        let target = insert_inventory_vm(pool, "pause-target", "198.18.62.10/24").await?;
        let target_set = Uuid::now_v7();
        sqlx::query("INSERT INTO playbook_target_set (id,name,mode) VALUES ($1,'pause-targets','static')")
            .bind(target_set).execute(pool).await?;
        let workspace = project_workspace::seed_workspace(
            pool,
            InventorySelection::Managed { target_set_id: target_set },
        )
        .await?;
        let template = workspace.template.id;
        let mut redis = harness.state.redis.clone();

        let owner = Uuid::now_v7();
        let owner_name = format!("pause-owner-{}", owner.simple());
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
            .bind(owner).bind(&owner_name).bind(format!("{owner_name}@example.invalid")).execute(pool).await?;
        sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
            .bind(owner).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
        sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ('pause-owner','allow',$1,$2,$3,'[]')")
            .bind(json!([Action::Create, Action::Read, Action::Update, Action::Execute, Action::ExecuteNative, Action::Connect, Action::DelegateCredentials]))
            .bind(json!([ResourceType::PlaybookSchedule, ResourceType::PlaybookJobTemplate, ResourceType::PlaybookProject,
                ResourceType::PlaybookProjectRevision, ResourceType::PlaybookExecutionEnvironment, ResourceType::PlaybookTargetSet, ResourceType::ConnectionTarget]))
            .bind(json!([format!("user:{owner}")])).execute(pool).await?;
        let _: i64 = redis::cmd("INCR").arg("access_control:policies:version").query_async(&mut redis).await?;
        let owner_cookie = common::login_and_get_cookie(&harness.app, &owner_name, common::TEST_ADMIN_PASSWORD)
            .await.ok_or("owner login failed")?;

        let schedule_body = |name: &str, metadata: Value| json!({
            "template_id": template,
            "name": name,
            "cron_expression": "0 3 * * *",
            "timezone": "Europe/Paris",
            "enabled": false,
            "metadata": metadata,
            "targets": {"kind": "fixed", "targets": [{"hostname": "pause-target", "target_id": target, "source_id": target}]}
        }).to_string();
        let mut created = Vec::new();
        for (name, metadata) in [
            ("pause-refused", json!({
                "owner_migration_paused": true,
                "owner_migration_pause_reason": "owner_access_revoked",
                "kept_note": "stay",
                "migrated_from_service_principal_id": "02530000-0000-7000-8000-0000000000aa"
            })),
            ("pause-other", json!({
                "owner_migration_paused": true,
                "owner_migration_pause_reason": "owner_missing_or_inactive",
                "kept_note": "stay"
            })),
            ("pause-guarded", json!({
                "owner_migration_paused": true,
                "owner_migration_pause_reason": "owner_access_revoked"
            })),
        ] {
            let (status, body) = common::request(&harness.app, "POST", "/api/v1/playbooks/schedules", Some(&schedule_body(name, metadata)), Some(&owner_cookie)).await?;
            assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
            let schedule: Value = serde_json::from_slice(&body)?;
            assert_eq!(schedule["enabled"], false);
            assert_eq!(schedule["metadata"]["owner_migration_paused"], json!(true));
            created.push(Uuid::parse_str(schedule["id"].as_str().ok_or("schedule id missing")?)?);
        }
        let (refused, other, guarded) = (created[0], created[1], created[2]);

        // A successfully authorized enable clears exactly the refusal marker and
        // keeps unrelated metadata in both the response and the stored row.
        let (status, enabled) = update_schedule_json(&harness.app, &owner_cookie, refused, json!({"enabled": true})).await?;
        assert_eq!(status, StatusCode::OK, "{enabled}");
        assert_eq!(enabled["enabled"], true);
        assert_eq!(enabled["metadata"]["owner_migration_paused"], Value::Null);
        assert_eq!(enabled["metadata"]["owner_migration_pause_reason"], Value::Null);
        assert_eq!(enabled["metadata"]["kept_note"], "stay");
        assert_eq!(enabled["metadata"]["migrated_from_service_principal_id"], "02530000-0000-7000-8000-0000000000aa");
        let stored: Value = sqlx::query_scalar("SELECT metadata FROM playbook_schedule WHERE id=$1").bind(refused).fetch_one(pool).await?;
        assert_eq!(stored["owner_migration_paused"], Value::Null);
        assert_eq!(stored["owner_migration_pause_reason"], Value::Null);
        assert_eq!(stored["kept_note"], "stay");

        // A later manual disable must not resurrect the old refusal reason.
        let (status, disabled) = update_schedule_json(&harness.app, &owner_cookie, refused, json!({"enabled": false})).await?;
        assert_eq!(status, StatusCode::OK, "{disabled}");
        assert_eq!(disabled["enabled"], false);
        assert_eq!(disabled["metadata"]["owner_migration_paused"], Value::Null);
        assert_eq!(disabled["metadata"]["owner_migration_pause_reason"], Value::Null);

        // An unrelated edit of a paused schedule keeps the pause reason.
        let (status, renamed) = update_schedule_json(&harness.app, &owner_cookie, other, json!({"name": "pause-renamed"})).await?;
        assert_eq!(status, StatusCode::OK, "{renamed}");
        assert_eq!(renamed["metadata"]["owner_migration_paused"], json!(true));
        assert_eq!(renamed["metadata"]["owner_migration_pause_reason"], "owner_missing_or_inactive");

        // Enabling a schedule paused by another path keeps that historical reason.
        let (status, other_enabled) = update_schedule_json(&harness.app, &owner_cookie, other, json!({"enabled": true})).await?;
        assert_eq!(status, StatusCode::OK, "{other_enabled}");
        assert_eq!(other_enabled["enabled"], true);
        assert_eq!(other_enabled["metadata"]["owner_migration_paused"], json!(true));
        assert_eq!(other_enabled["metadata"]["owner_migration_pause_reason"], "owner_missing_or_inactive");

        // An unauthorized enable is refused before persistence and keeps the marker.
        let intruder = Uuid::now_v7();
        let intruder_name = format!("pause-intruder-{}", intruder.simple());
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
            .bind(intruder).bind(&intruder_name).bind(format!("{intruder_name}@example.invalid")).execute(pool).await?;
        sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
            .bind(intruder).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
        let intruder_cookie = common::login_and_get_cookie(&harness.app, &intruder_name, common::TEST_ADMIN_PASSWORD)
            .await.ok_or("intruder login failed")?;
        let (status, _) = update_schedule_json(&harness.app, &intruder_cookie, guarded, json!({"enabled": true})).await?;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let guarded_row: (bool, Value) = sqlx::query_as("SELECT enabled, metadata FROM playbook_schedule WHERE id=$1").bind(guarded).fetch_one(pool).await?;
        assert_eq!(guarded_row.0, false);
        assert_eq!(guarded_row.1["owner_migration_paused"], json!(true));
        assert_eq!(guarded_row.1["owner_migration_pause_reason"], "owner_access_revoked");

        Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
    }.await;
    isolated_app::shutdown(harness).await?;
    result
}

async fn update_schedule_json(
    app: &axum::Router,
    cookie: &str,
    id: Uuid,
    body: serde_json::Value,
) -> TestResult<(StatusCode, serde_json::Value)> {
    let (status, bytes) = common::request(
        app,
        "PATCH",
        &format!("/api/v1/playbooks/schedules/{id}"),
        Some(&body.to_string()),
        Some(cookie),
    )
    .await?;
    let value = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
    Ok((status, value))
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn project_initial_entries_authorization_and_atomic_snapshot() -> TestResult {
    use piping_contracts::playbook_runner::{SnapshotContent, SnapshotEntry, snapshot_tree_sha256};
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};
    use serde_json::{Value, json};
    use utoipa::OpenApi;

    let emitted = serde_json::to_value(piping_backend::api::openapi::ApiDoc::openapi())?;
    let contract: Value = serde_yml::from_str(include_str!("../contracts/piping.openapi.yaml"))?;
    assert_eq!(
        emitted, contract,
        "stored OpenAPI must match emitted schema"
    );
    let (harness, resolver) = harness_with_image_resolver(|_| {}).await?;
    let result = async {
        let pool = &harness.state.db_pool;
        let endpoint = "/api/v1/playbooks/projects";
        let entry = json!({"path":"site.yml","content":{"kind":"file","bytes":[0,255,10],"executable":false}});
        let create = |name: &str, source: Value, entries: Option<Value>| {
            let mut request = json!({"name": name, "source": source});
            if let Some(entries) = entries { request["initial_entries"] = entries; }
            request.to_string()
        };
        let request = create("first-file", json!({"kind":"editable"}), Some(json!([entry.clone()])));
        let (status, body) = common::request(&harness.app, "POST", endpoint, Some(&request), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
        let project: Value = serde_json::from_slice(&body)?;
        let project_id = project["id"].as_str().ok_or("project id missing")?;
        let revision_id = project["current_revision_id"].as_str().ok_or("revision id missing")?;
        let revision_uri = format!("{endpoint}/{project_id}/revisions/{revision_id}");
        let (status, body) = common::request(&harness.app, "GET", &revision_uri, None, Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        let first: Value = serde_json::from_slice(&body)?;
        assert_eq!(first["entries"], json!([entry.clone()]));
        let digest = snapshot_tree_sha256(&[SnapshotEntry { path: "site.yml".into(), content: SnapshotContent::File { bytes: vec![0,255,10], executable: false } }]).expect("valid tree");
        assert_eq!(first["tree_sha256"], digest);
        let project_uuid = Uuid::parse_str(project_id)?;
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_project_revision WHERE project_id=$1").bind(project_uuid).fetch_one(pool).await?;
        assert_eq!(count, 1);

        let user = Uuid::now_v7();
        let username = format!("initial-author-{}", user.simple());
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
            .bind(user).bind(&username).bind(format!("{username}@example.invalid")).execute(pool).await?;
        sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
            .bind(user).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
        sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ($1,'allow',$2,$3,$4,'[]')")
            .bind(format!("{username}-project")).bind(json!([Action::Create]))
            .bind(json!([ResourceType::PlaybookProject])).bind(json!([format!("user:{user}")])).execute(pool).await?;
        let cookie = common::login_and_get_cookie(&harness.app, &username, common::TEST_ADMIN_PASSWORD).await.ok_or("author login failed")?;
        let denied = create("no-revision-permission", json!({"kind":"editable"}), Some(json!([entry.clone()])));
        let (status, _) = common::request(&harness.app, "POST", endpoint, Some(&denied), Some(&cookie)).await?;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_project WHERE name='no-revision-permission'").fetch_one(pool).await?;
        assert_eq!(count, 0);
        let ordinary = create("ordinary", json!({"kind":"editable"}), None);
        let (status, _) = common::request(&harness.app, "POST", endpoint, Some(&ordinary), Some(&cookie)).await?;
        assert_eq!(status, StatusCode::CREATED);

        let invalid = create("invalid-tree", json!({"kind":"editable"}), Some(json!([{"path":"../escape","content":{"kind":"file","bytes":[1],"executable":false}}])));
        let (status, _) = common::request(&harness.app, "POST", endpoint, Some(&invalid), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_project WHERE name='invalid-tree'").fetch_one(pool).await?;
        assert_eq!(count, 0);
        for (name, source) in [
            ("git-with-entries", json!({"kind":"git","url":"https://example.invalid/repo.git","reference":"main","auth":{"kind":"anonymous"}})),
            ("system-with-entries", json!({"kind":"system","key":"test"})),
        ] {
            let request = create(name, source, Some(json!([entry.clone()])));
            let (status, _) = common::request(&harness.app, "POST", endpoint, Some(&request), Some(&harness.cookie)).await?;
            assert_eq!(status, StatusCode::BAD_REQUEST);
            let count: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_project WHERE name=$1").bind(name).fetch_one(pool).await?;
            assert_eq!(count, 0);
        }
        let null = create("null-entries", json!({"kind":"editable"}), Some(Value::Null));
        let (status, _) = common::request(&harness.app, "POST", endpoint, Some(&null), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::CREATED);

        let editor = Uuid::now_v7();
        let editor_name = format!("revision-author-{}", editor.simple());
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
            .bind(editor).bind(&editor_name).bind(format!("{editor_name}@example.invalid")).execute(pool).await?;
        sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
            .bind(editor).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
        sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ($1,'allow',$2,$3,$4,'[]')")
            .bind(format!("{editor_name}-revision")).bind(json!([Action::Create]))
            .bind(json!([ResourceType::PlaybookProjectRevision])).bind(json!([format!("user:{editor}")])).execute(pool).await?;
        let editor_cookie = common::login_and_get_cookie(&harness.app, &editor_name, common::TEST_ADMIN_PASSWORD).await.ok_or("revision author login failed")?;
        let update_uri = format!("{endpoint}/{project_id}/revisions");
        let update = json!({"base_revision_id":revision_id,"changes":[{"operation":"put","entry":{"path":"site.yml","content":{"kind":"file","bytes":[1],"executable":false}}}]}).to_string();
        let (status, _) = common::request(&harness.app, "POST", &update_uri, Some(&update), Some(&editor_cookie)).await?;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let count: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_project_revision WHERE project_id=$1").bind(project_uuid).fetch_one(pool).await?;
        assert_eq!(count, 1);
        let (status, body) = common::request(&harness.app, "POST", &update_uri, Some(&update), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
        let (status, body) = common::request(&harness.app, "GET", &revision_uri, None, Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        let still_first: Value = serde_json::from_slice(&body)?;
        assert_eq!(still_first["entries"], first["entries"]);
        assert_eq!(still_first["tree_sha256"], first["tree_sha256"]);
        let (groups, runs): (i64, i64) = sqlx::query_as("SELECT (SELECT count(*) FROM playbook_run_group), (SELECT count(*) FROM playbook_run)").fetch_one(pool).await?;
        assert_eq!((groups, runs), (0, 0));

        // A native launch snapshots the current editable tree before a later edit.
        use piping_backend::contexts::playbooks::domain::{
            InventorySelection, JobTemplate, LaunchOptions, RevisionSelection,
        };
        use piping_backend::contexts::playbooks::infrastructure::persistence::{
            CreateExecutionEnvironmentRecord, CreateJobTemplateRecord,
        };
        let playbook = b"- hosts: localhost\n  connection: local\n  gather_facts: false\n  tasks: []\n";
        let inventory = b"all:\n  hosts:\n    localhost:\n      ansible_connection: local\n";
        let launch_entries = json!([
            {"path": "site.yml", "content": {"kind": "file", "bytes": playbook.to_vec(), "executable": false}},
            {"path": "inventory.yml", "content": {"kind": "file", "bytes": inventory.to_vec(), "executable": false}}
        ]);
        let request = create("launch-snapshot", json!({"kind":"editable"}), Some(launch_entries));
        let (status, body) = common::request(&harness.app, "POST", endpoint, Some(&request), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
        let launch_project: Value = serde_json::from_slice(&body)?;
        let launch_project_id = Uuid::parse_str(launch_project["id"].as_str().ok_or("launch project id missing")?)?;
        let launch_revision = Uuid::parse_str(launch_project["current_revision_id"].as_str().ok_or("launch revision missing")?)?;
        let counts_after_create: (i64, i64) = sqlx::query_as("SELECT (SELECT count(*) FROM playbook_run_group), (SELECT count(*) FROM playbook_run)").fetch_one(pool).await?;
        assert_eq!(counts_after_create, (0, 0));
        let repository = SqlxPlaybookRepository::new(pool.clone());
        let launch_tree = repository.get_project_revision(launch_project_id, launch_revision).await?.ok_or("launch tree missing")?.tree_sha256;
        let environment = repository.create_execution_environment(CreateExecutionEnvironmentRecord {
            name: "snapshot-environment".into(),
            description: None,
            image: format!("registry.example/ansible@sha256:{}", "0".repeat(64)),
            pull_policy: "never".into(),
            runner_group: "default".into(),
            enabled: true,
            env: json!({}),
            settings: json!({}),
            metadata: json!({}),
            user_id: None,
        }).await?;
        let template = repository.create_job_template(CreateJobTemplateRecord {
            template: JobTemplate {
                id: Uuid::now_v7(),
                enabled: true,
                name: "snapshot-noop".into(),
                project_id: launch_project_id,
                workdir: ".".into(),
                playbook_paths: vec!["site.yml".into()],
                revision: RevisionSelection::Current,
                inventory: InventorySelection::Native { sources: vec!["inventory.yml".into()], ssh_record_id: None },
                vars_schema: Default::default(),
                options: LaunchOptions {
                    argv: vec![],
                    extra_vars: json!({}),
                    limit: None,
                    env: Default::default(),
                    secret_refs: Default::default(),
                    timeout_seconds: 300,
                },
                execution_environment_id: environment.id,
            },
            user_id: None,
        }).await?;
        assert_eq!(group_and_run_counts(pool, template.id).await?, (0, 0));
        let launch_uri = format!("/api/v1/playbooks/job-templates/{}/launch", template.id);
        let (status, body) = common::request(&harness.app, "POST", &launch_uri, Some("{}"), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
        assert_eq!(resolver.requests().len(), 1);
        let launched: Value = serde_json::from_slice(&body)?;
        let spec = &launched["run_group"]["launch_spec"];
        assert_eq!(spec["revision_id"], launch_revision.to_string());
        assert_eq!(spec["tree_sha256"], launch_tree);
        assert_eq!(spec["inventory"], json!({"kind":"native","sources":["inventory.yml"],"ssh_record_id":null}));
        assert_eq!(spec["targets"], json!([]));
        let group_id = Uuid::parse_str(launched["run_group"]["id"].as_str().ok_or("group missing")?)?;
        let persisted: Value = sqlx::query_scalar("SELECT launch_spec FROM playbook_run_group WHERE id=$1").bind(group_id).fetch_one(pool).await?;
        assert_eq!(&persisted, spec);
        let counts = group_and_run_counts(pool, template.id).await?;
        assert_eq!(counts, (1, 0));
        let status: String = sqlx::query_scalar("SELECT status FROM playbook_run_group WHERE id=$1").bind(group_id).fetch_one(pool).await?;
        assert_eq!(status, "queued");
        let edit = json!({
            "base_revision_id": launch_revision,
            "changes": [{"operation":"put","entry":{"path":"site.yml","content":{"kind":"file","bytes":b"- hosts: localhost\n  gather_facts: false\n  tasks: []\n".to_vec(),"executable":false}}}]
        }).to_string();
        let edit_uri = format!("{endpoint}/{launch_project_id}/revisions");
        let (status, body) = common::request(&harness.app, "POST", &edit_uri, Some(&edit), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
        let edited: Value = serde_json::from_slice(&body)?;
        assert_ne!(edited["revision_id"], launch_revision.to_string());
        assert_ne!(edited["tree_sha256"], launch_tree);
        let (status, body) = common::request(&harness.app, "GET", &format!("{endpoint}/{launch_project_id}"), None, Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        let current: Value = serde_json::from_slice(&body)?;
        assert_eq!(current["current_revision_id"], edited["revision_id"]);
        let after: Value = sqlx::query_scalar("SELECT launch_spec FROM playbook_run_group WHERE id=$1").bind(group_id).fetch_one(pool).await?;
        assert_eq!(after, persisted);
        assert_eq!(group_and_run_counts(pool, template.id).await?, counts);
        let totals: (i64, i64) = sqlx::query_as("SELECT (SELECT count(*) FROM playbook_run_group), (SELECT count(*) FROM playbook_run)").fetch_one(pool).await?;
        assert_eq!(totals, (1, 0));
        Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
    }.await;
    isolated_app::shutdown(harness).await?;
    result
}

async fn load_system_catalog(
    root: &Path,
    environment: Option<Uuid>,
    repository: &dyn piping_backend::contexts::playbooks::infrastructure::persistence::PlaybookRepository,
) -> Result<
    piping_backend::contexts::playbooks::domain::LoadedSystemCatalog,
    piping_inventory_domain::errors::AppError,
> {
    load_catalog_with_owner(root, environment, repository, None, false).await
}

fn shipped_catalog() -> String {
    Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../ansible/playbooks")
        .to_string_lossy()
        .into_owned()
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn repeat_draft_filters_old_inputs_and_confirms_a_new_run() -> TestResult {
    use axum::{
        body::{Body, to_bytes},
        http::{Request, header},
    };
    use piping_backend::contexts::playbooks::domain::{
        InventorySelection, ProjectEntry, ProjectEntryContent, ResolvedTarget, RevisionChange,
        RevisionSelection, VarsSchemaSource, compile_vars_schema,
    };
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};
    use serde_json::{Value, json};
    use tower::ServiceExt;

    let (harness, _resolver) = harness_with_image_resolver(|_| {}).await?;
    let result = async {
        let pool = &harness.state.db_pool;
        let keep = insert_inventory_vm(pool, "repeat-visible", "198.18.61.11/24").await?;
        let revoked = insert_inventory_vm(pool, "repeat-revoked", "198.18.61.12/24").await?;
        let target_set = Uuid::now_v7();
        sqlx::query("INSERT INTO playbook_target_set (id,name,mode) VALUES ($1,'repeat-targets','static')")
            .bind(target_set).execute(pool).await?;
        for id in [keep, revoked] {
            sqlx::query("INSERT INTO playbook_target_set_member (target_set_id,target_kind,target_id,source_kind,source_id) VALUES ($1,'connection_target',$2,'virtual_machine',$2)")
                .bind(target_set).bind(id).execute(pool).await?;
        }
        let workspace = project_workspace::seed_workspace(pool, InventorySelection::Managed { target_set_id: target_set }).await?;
        let template = workspace.template.id;
        let project = workspace.project.id;
        let original_revision = workspace.revision.revision_id;
        let mut spec = workspace.launch_spec([(keep, "repeat-visible"), (revoked, "repeat-revoked")].into_iter()
            .map(|(id, name)| ResolvedTarget { hostname: name.into(), target_id: Some(id), source_id: Some(id) })
            .collect());

        let mut schema = json!({
            "type":"object", "additionalProperties": false,
            "properties":{"message":{"type":"string"}, "API_TOKEN":{"type":"string","format":"secret-reference","writeOnly":true}},
        });
        spec.vars_schema = Some(compile_vars_schema(&schema)?);
        // Model a historical value that must not become readable when a job's
        // new schema classifies the same field as ordinary text.
        let marker = Uuid::now_v7();
        spec.options.secret_refs.insert("API_TOKEN".into(), marker);
        spec.options.extra_vars = json!({"message":"previous", "API_TOKEN":marker});
        schema["properties"]["API_TOKEN"] = json!({"type":"string"});
        sqlx::query("UPDATE playbook_job_template SET vars_schema=$2 WHERE id=$1")
            .bind(template).bind(serde_json::to_value(VarsSchemaSource::Inline { schema })?)
            .execute(pool).await?;

        let schedule_request = json!({
            "template_id":template, "name":"previous schedule", "cron_expression":"0 3 * * *",
            "timezone":"UTC", "enabled":false,
            "targets":{"kind":"fixed","targets":spec.targets}
        }).to_string();
        let (status, body) = common::request(&harness.app, "POST", "/api/v1/playbooks/schedules", Some(&schedule_request), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
        let schedule: Value = serde_json::from_slice(&body)?;
        let schedule_id = serde_json::from_value::<Uuid>(schedule["id"].clone())?;
        let scheduled_for: chrono::DateTime<chrono::Utc> = sqlx::query_scalar(
            "INSERT INTO playbook_schedule_occurrence (schedule_id,scheduled_for,fired_at,created_at,updated_at)
             VALUES ($1,now(),now(),now(),now()) RETURNING scheduled_for",
        )
        .bind(schedule_id).fetch_one(pool).await?;
        let group = Uuid::now_v7();
        let original: Value = sqlx::query_scalar(
            "INSERT INTO playbook_run_group AS g (id,template_id,launch_spec,requested_by_user_id,schedule_id,scheduled_for,trigger_kind,status,total_runs)
             VALUES ($1,$2,$3,$4,$5,$6,'schedule','failed',2) RETURNING to_jsonb(g)",
        )
        .bind(group).bind(template).bind(serde_json::to_value(&spec)?)
        .bind(serde_json::from_value::<Uuid>(schedule["owner_user_id"].clone())?)
        .bind(schedule_id).bind(scheduled_for).fetch_one(pool).await?;

        let operator = Uuid::now_v7();
        let username = format!("repeat-operator-{}", operator.simple());
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
            .bind(operator).bind(&username).bind(format!("{username}@example.invalid")).execute(pool).await?;
        sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
            .bind(operator).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
        let subjects = json!([format!("user:{operator}")]);
        sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ('repeat-sources','allow',$1,$2,$3,'[]'), ('repeat-group','allow',$4,$5,$3,$6)")
            .bind(json!([Action::Read, Action::Execute, Action::ExecuteNative, Action::Connect, Action::DelegateCredentials]))
            .bind(json!([ResourceType::PlaybookJobTemplate, ResourceType::PlaybookProject, ResourceType::PlaybookProjectRevision,
                ResourceType::PlaybookExecutionEnvironment, ResourceType::PlaybookTargetSet, ResourceType::ConnectionTarget]))
            .bind(&subjects).bind(json!([Action::Read])).bind(json!([ResourceType::PlaybookRunGroup]))
            .bind(json!([group])).execute(pool).await?;
        let bump_policies = || {
            let mut redis = harness.state.redis.clone();
            async move { redis::cmd("INCR").arg("access_control:policies:version").query_async::<i64>(&mut redis).await }
        };
        bump_policies().await?;
        let cookie = common::login_and_get_cookie(&harness.app, &username, common::TEST_ADMIN_PASSWORD)
            .await.ok_or("repeat operator login failed")?;
        let uri = format!("/api/v1/playbooks/run-groups/{group}/repeat-draft");

        let other = format!("/api/v1/playbooks/run-groups/{}/repeat-draft", Uuid::now_v7());
        assert_eq!(common::request(&harness.app, "GET", &other, None, Some(&cookie)).await?.0, StatusCode::FORBIDDEN);
        let response = harness.app.clone().oneshot(Request::builder().uri(&uri)
            .header(header::COOKIE, &cookie).body(Body::empty())?).await?;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(response.headers().get(header::CACHE_CONTROL).and_then(|value| value.to_str().ok()), Some("no-store"));
        let body = to_bytes(response.into_body(), usize::MAX).await?;
        let draft: Value = serde_json::from_slice(&body)?;
        assert_eq!(draft["source"], json!({"kind":"template","template_id":template,"revision_id":original_revision}));
        assert_eq!(draft["project_id"], project.to_string());
        assert_eq!(draft["targets"].as_array().map(Vec::len), Some(2));
        assert_eq!(draft["extra_vars"], json!({"message":"previous"}));
        assert!(!String::from_utf8_lossy(&body).contains(&marker.to_string()));
        assert_eq!(group_and_run_counts(pool, template).await?, (1, 0));

        sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources,constraints) VALUES ('repeat-revocation','deny',$1,$2,$3,$4,$5)")
            .bind(json!([Action::Read])).bind(json!([ResourceType::ConnectionTarget]))
            .bind(&subjects).bind(json!([format!("connection_target:{revoked}")]))
            .bind(json!({"attributes":{"status":"active"}})).execute(pool).await?;
        bump_policies().await?;
        let (status, body) = common::request(&harness.app, "GET", &uri, None, Some(&cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        let draft: Value = serde_json::from_slice(&body)?;
        assert_eq!(draft["targets"], json!([{"target_id":keep, "source_id":keep, "source_kind":"virtual_machine", "name":"repeat-visible"}]));
        assert_eq!(draft["omitted_targets"], 1);
        assert!(!String::from_utf8_lossy(&body).contains(&revoked.to_string()));
        assert!(!String::from_utf8_lossy(&body).contains("repeat-revoked"));

        let repo = SqlxPlaybookRepository::new(pool.clone());
        let next = repo.change_project_revision(project, original_revision, vec![
            RevisionChange::Put { entry: ProjectEntry {
                path: "site.yml".into(),
                content: ProjectEntryContent::File {
                    bytes: b"- hosts: all\n  tasks: []\n".to_vec(),
                    executable: false,
                },
            } },
        ], None).await?;
        sqlx::query("UPDATE playbook_job_template SET revision_selection=$2 WHERE id=$1")
            .bind(template).bind(serde_json::to_value(RevisionSelection::Current)?)
            .execute(pool).await?;
        let (status, body) = common::request(&harness.app, "GET", &uri, None, Some(&cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        let blocked: Value = serde_json::from_slice(&body)?;
        assert!(blocked["source"].is_null());
        assert_eq!(blocked["blocked_reason"], "revision_unavailable");
        assert_eq!(blocked["targets"], draft["targets"]);
        assert_eq!(blocked["extra_vars"], json!({}));

        let mut launch = json!({
            "source":{"kind":"template","template_id":template,"revision_id":original_revision},
            "target_ids":[keep], "overrides":{"extra_vars":{"message":"edited"}}
        });
        let preview_path = "/api/v1/playbooks/managed-launches/preview";
        assert_eq!(common::request(&harness.app, "POST", preview_path, Some(&launch.to_string()), Some(&cookie)).await?.0, StatusCode::CONFLICT);
        launch["source"]["revision_id"] = json!(next.revision_id);
        let mut denied = launch.clone();
        denied["target_ids"] = json!([keep, revoked]);
        assert_eq!(common::request(&harness.app, "POST", preview_path, Some(&denied.to_string()), Some(&cookie)).await?.0, StatusCode::FORBIDDEN);
        let (status, body) = common::request(&harness.app, "POST", preview_path, Some(&launch.to_string()), Some(&cookie)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let preview: Value = serde_json::from_slice(&body)?;
        assert_eq!(group_and_run_counts(pool, template).await?, (1, 0));
        let confirmation = json!({"launch":launch,"expected_launch_digest":preview["launch_digest"]}).to_string();
        let (status, body) = common::request(&harness.app, "POST", "/api/v1/playbooks/managed-launches", Some(&confirmation), Some(&cookie)).await?;
        assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
        let created: Value = serde_json::from_slice(&body)?;
        let new_group = serde_json::from_value::<Uuid>(created["run_group"]["id"].clone())?;
        assert_ne!(new_group, group);
        assert_eq!(created["runs"].as_array().map(Vec::len), Some(1));
        assert_eq!(created["runs"][0]["target_id"], keep.to_string());
        let (requester, stored, kind): (Uuid, Value, String) = sqlx::query_as(
            "SELECT requested_by_user_id,launch_spec,trigger_kind FROM playbook_run_group WHERE id=$1"
        ).bind(new_group).fetch_one(pool).await?;
        assert_eq!((requester, kind.as_str()), (operator, "manual"));
        assert_eq!(stored["revision_id"], next.revision_id.to_string());
        assert_eq!(stored["options"]["extra_vars"], json!({"message":"edited"}));
        assert_eq!(stored["options"]["secret_refs"], json!({}));
        assert_eq!(sqlx::query_scalar::<_, Value>("SELECT to_jsonb(g) FROM playbook_run_group AS g WHERE id=$1")
            .bind(group).fetch_one(pool).await?, original);
        assert_eq!(group_and_run_counts(pool, template).await?, (2, 1));
        Ok::<(), Box<dyn std::error::Error + Send + Sync>>(())
    }.await;
    isolated_app::shutdown(harness).await?;
    result
}

/// Boot the isolated HTTP harness with a loopback execution-image resolver that
/// lives as long as the returned value. A launch resolves the template's
/// execution environment through that contract before it persists a run group,
/// so an authorization suite must not depend on an unreachable default runner;
/// returning the resolver keeps its listener bound for the app's whole lifetime.
async fn harness_with_image_resolver(
    configure: impl FnOnce(&mut piping_inventory_domain::config::Settings),
) -> TestResult<(isolated_app::Harness, ExecutionImageResolver)> {
    let resolver = ExecutionImageResolver::start().await?;
    let harness = isolated_app::harness_with("playbook_catalog_api", 15, |settings| {
        resolver.configure(settings);
        configure(settings);
    })
    .await?;
    Ok((harness, resolver))
}

fn copy_catalog(source: &Path, destination: &Path) -> TestResult {
    std::fs::create_dir_all(destination)?;
    for entry in std::fs::read_dir(source)? {
        let entry = entry?;
        let target = destination.join(entry.file_name());
        if entry.file_type()?.is_dir() {
            copy_catalog(&entry.path(), &target)?;
        } else {
            std::fs::copy(entry.path(), target)?;
        }
    }
    Ok(())
}

async fn group_and_run_counts(pool: &sqlx::PgPool, template: Uuid) -> TestResult<(i64, i64)> {
    let groups =
        sqlx::query_scalar("SELECT count(*) FROM playbook_run_group WHERE template_id = $1")
            .bind(template)
            .fetch_one(pool)
            .await?;
    let runs = sqlx::query_scalar("SELECT count(*) FROM playbook_run r JOIN playbook_run_group g ON g.id = r.run_group_id WHERE g.template_id = $1")
        .bind(template).fetch_one(pool).await?;
    Ok((groups, runs))
}

async fn insert_inventory_vm(pool: &sqlx::PgPool, name: &str, address: &str) -> TestResult<Uuid> {
    let vm = Uuid::now_v7();
    let interface = Uuid::now_v7();
    let ip = Uuid::now_v7();
    let mut tx = pool.begin().await?;
    sqlx::query("SELECT set_config('piping.inventory_origin','native',true)")
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO virtualization_virtualmachine (id, custom_field_data, name, status, comments, description, interface_count, virtual_disk_count, serial, start_on_boot) VALUES ($1,'{}',$2,'active','','',1,0,'','enabled')")
        .bind(vm).bind(name).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO virtualization_vminterface (id,custom_field_data,virtual_machine_id,name,_name,enabled,description) VALUES ($1,'{}',$2,'eth0','eth0',true,'')")
        .bind(interface).bind(vm).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO ipam_ipaddress (id,custom_field_data,address,status,dns_name,description,comments,assigned_object_id,assigned_object_type_id) VALUES ($1,'{}',$2::inet,'active','','','',$3,(SELECT id FROM inventory_content_type WHERE app_label='virtualization' AND model='vminterface'))")
        .bind(ip).bind(address).bind(interface).execute(&mut *tx).await?;
    sqlx::query("UPDATE virtualization_virtualmachine SET primary_ip4_id = $2 WHERE id = $1")
        .bind(vm)
        .bind(ip)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    Ok(vm)
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn compose_catalog_keeps_an_explicit_default_environment() -> TestResult {
    use piping_backend::contexts::playbooks::domain::InventorySelection;
    use piping_backend::contexts::playbooks::domain::catalog::{
        EXPORTER_DISCOVERY_SLUG, INVENTORY_SLUG, packaged_environment_id,
    };

    let explicit = Uuid::parse_str("00000000-0000-7000-8000-000000000301")?;
    let (harness, _resolver) = harness_with_image_resolver(|settings| {
        settings.ansible_runner.local_replicas = Some(1);
        settings.ansible_runner.bundled_image = Some(format!(
            "registry.example/ansible@sha256:{}",
            "1".repeat(64)
        ));
        settings.playbook_runtime.catalog_path = Some(shipped_catalog());
        settings.playbook_runtime.default_execution_environment_id = Some(explicit);
    })
    .await?;
    let outcome = async {
        let service = &harness.state.services.playbooks;
        let row = service
            .get_execution_environment(explicit)
            .await?
            .expect("explicit environment");
        assert_eq!(row.image, "piping-ansible-runner:local");
        assert!(
            service
                .get_execution_environment(packaged_environment_id())
                .await?
                .is_none()
        );
        for slug in [INVENTORY_SLUG, EXPORTER_DISCOVERY_SLUG] {
            let job = service
                .get_job_template(job_id(slug))
                .await?
                .expect("system job");
            assert_eq!(job.execution_environment_id, explicit);
            assert!(matches!(job.inventory, InventorySelection::Managed { .. }));
        }
        Ok(())
    }
    .await;
    isolated_app::shutdown(harness).await?;
    outcome
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn compose_catalog_keeps_the_packaged_environment_installation_owned() -> TestResult {
    use piping_backend::contexts::playbooks::domain::catalog::packaged_environment_id;
    let image = format!("registry.example/ansible@sha256:{}", "1".repeat(64));
    let (harness, _resolver) = harness_with_image_resolver(|settings| {
        settings.playbook_runtime.catalog_path = Some(shipped_catalog());
    })
    .await?;
    let outcome = async {
        let payload =
            serde_json::json!({"name":"PACKAGED ANSIBLE","image":"registry.example/custom:fixed"});
        let (status, body) = common::request(
            &harness.app,
            "POST",
            "/api/v1/playbooks/execution-environments",
            Some(&payload.to_string()),
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::CREATED);
        let custom: serde_json::Value = serde_json::from_slice(&body)?;
        let custom_id = serde_json::from_value::<Uuid>(custom["id"].clone())?;
        let mut settings = (*harness.state.settings).clone();
        settings.ansible_runner.local_replicas = Some(1);
        settings.ansible_runner.bundled_image = Some(image.clone());
        let installed = piping_backend::app::AppState::build(
            std::sync::Arc::new(settings),
            harness.state.db_pool.clone(),
            harness.state.redis.clone(),
        )
        .await?;
        let app = piping_backend::app::build_router(installed.clone());
        let id = packaged_environment_id();
        let path = format!("/api/v1/playbooks/execution-environments/{id}");
        let (status, _) = common::request(
            &app,
            "PATCH",
            &path,
            Some(r#"{"metadata":{"note":"Production runner"}}"#),
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let row = installed
            .services
            .playbooks
            .get_execution_environment(id)
            .await?
            .expect("packaged environment");
        assert_eq!(row.image, image);
        assert_eq!(row.metadata["owner"], "packaged_runner");
        let existing = installed
            .services
            .playbooks
            .get_execution_environment(custom_id)
            .await?
            .expect("custom environment");
        assert_eq!(existing.name, "PACKAGED ANSIBLE");
        assert_eq!(existing.image, "registry.example/custom:fixed");
        Ok(())
    }
    .await;
    isolated_app::shutdown(harness).await?;
    outcome
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn inventory_enable_requires_admin_only_on_disabled_transition() -> TestResult {
    use piping_backend::contexts::playbooks::domain::catalog::inventory_schedule_id;
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};
    let ee = Uuid::parse_str("00000000-0000-7000-8000-000000000301")?;
    let (harness, _resolver) = harness_with_image_resolver(|settings| {
        settings.playbook_runtime.catalog_path = Some(shipped_catalog());
        settings.playbook_runtime.default_execution_environment_id = Some(ee);
        settings.auth.local_admin_password = Some(common::TEST_ADMIN_PASSWORD.to_string());
    })
    .await?;
    let outcome = async {
        let pool = &harness.state.db_pool;
        let user = Uuid::now_v7();
        let username = format!("inventory-editor-{}", user.simple());
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
            .bind(user).bind(&username).bind(format!("{username}@example.invalid")).execute(pool).await?;
        sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
            .bind(user).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
        sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ($1,'allow',$2,$3,$4,'[]')")
            .bind(format!("{username}-playbooks"))
            .bind(serde_json::json!([Action::Read, Action::Update, Action::Execute, Action::ExecuteNative, Action::Connect, Action::DelegateCredentials]))
            .bind(serde_json::json!([ResourceType::PlaybookJobTemplate, ResourceType::PlaybookSchedule, ResourceType::PlaybookProject, ResourceType::PlaybookTargetSet, ResourceType::PlaybookExecutionEnvironment, ResourceType::ConnectionTarget]))
            .bind(serde_json::json!([format!("user:{user}")])).execute(pool).await?;
        let cookie = common::login_and_get_cookie(&harness.app, &username, common::TEST_ADMIN_PASSWORD).await.ok_or("editor login failed")?;
        let job = job_id("system-auto-update-inventory");
        let job_uri = format!("/api/v1/playbooks/job-templates/{job}");
        let schedule_id = inventory_schedule_id();
        let schedule_uri = format!("/api/v1/playbooks/schedules/{schedule_id}");
        let admin_owner: Uuid = sqlx::query_scalar("SELECT owner_user_id FROM playbook_schedule WHERE id=$1").bind(schedule_id).fetch_one(pool).await?;
        let owner_username: String = sqlx::query_scalar("SELECT username FROM identity_user WHERE id=$1").bind(admin_owner).fetch_one(pool).await?;
        let owner_cookie = common::login_and_get_cookie(&harness.app, &owner_username, common::TEST_ADMIN_PASSWORD).await.ok_or("schedule owner login failed")?;
        sqlx::query("UPDATE playbook_schedule SET owner_user_id=$2 WHERE id=$1").bind(schedule_id).bind(user).execute(pool).await?;
        let (status, _) = common::request(&harness.app,"PATCH",&job_uri,Some("{\"enabled\":true}"),Some(&cookie)).await?;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let enabled: bool = sqlx::query_scalar("SELECT enabled FROM playbook_job_template WHERE id=$1").bind(job).fetch_one(pool).await?;
        assert!(!enabled);
        let (status, _) = common::request(&harness.app,"PATCH",&schedule_uri,Some("{\"enabled\":true}"),Some(&cookie)).await?;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let enabled: bool = sqlx::query_scalar("SELECT enabled FROM playbook_schedule WHERE id=$1").bind(schedule_id).fetch_one(pool).await?;
        assert!(!enabled);
        sqlx::query("UPDATE playbook_schedule SET owner_user_id=$2 WHERE id=$1").bind(schedule_id).bind(admin_owner).execute(pool).await?;
        let (status, body) = common::request(&harness.app,"PATCH",&job_uri,Some("{\"enabled\":true}"),Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let (status, body) = common::request(&harness.app,"PATCH",&job_uri,Some("{\"enabled\":true,\"revision\":{\"kind\":\"current\"}}"),Some(&cookie)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        sqlx::query("UPDATE playbook_execution_environment SET image=$2 WHERE id=$1")
            .bind(ee).bind(format!("registry.example/ansible@sha256:{}", "0".repeat(64))).execute(pool).await?;
        let record = Uuid::now_v7();
        sqlx::query("INSERT INTO connconf_record (id,name,protocol,enabled) VALUES ($1,'inventory-admin-enable','ssh',true)").bind(record).execute(pool).await?;
        sqlx::query("INSERT INTO connconf_assignment (id,record_id,scope_type,scope_id,enabled) VALUES ($1,$2,'global',NULL,true)")
            .bind(Uuid::now_v7()).bind(record).execute(pool).await?;
        insert_inventory_vm(pool,"inventory-enable-host","198.18.58.1/24").await?;
        let target_set = piping_backend::contexts::playbooks::domain::catalog::inventory_target_set_id();
        let (status, response) = common::request(&harness.app, "GET",
            &format!("/api/v1/playbooks/target-sets/{target_set}/preview?check_connections=true"), None, Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        let precheck: serde_json::Value = serde_json::from_slice(&response)?;
        assert!(precheck["total"].as_i64().is_some_and(|count| count > 0));
        assert_eq!(precheck["connection_readiness"]["ready_hosts"], 0);
        assert!(precheck["connection_readiness"]["unprepared_hosts"].as_i64().is_some_and(|count| count > 0));
        let initial: Option<chrono::DateTime<chrono::Utc>> = sqlx::query_scalar("SELECT next_run_at FROM playbook_schedule WHERE id=$1").bind(schedule_id).fetch_one(pool).await?;
        assert!(initial.is_none());
        let before_enable = chrono::Utc::now();
        let (status, response) = common::request(&harness.app,"PATCH",&schedule_uri,Some("{\"enabled\":true}"),Some(&owner_cookie)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&response));
        let cursor: chrono::DateTime<chrono::Utc> = sqlx::query_scalar("SELECT next_run_at FROM playbook_schedule WHERE id=$1").bind(schedule_id).fetch_one(pool).await?;
        assert!(cursor > before_enable && cursor <= before_enable + chrono::Duration::hours(25));
        assert_eq!(cursor.time(), chrono::NaiveTime::from_hms_opt(0, 0, 0).expect("midnight"));
        sqlx::query("UPDATE playbook_schedule SET owner_user_id=$2 WHERE id=$1").bind(schedule_id).bind(user).execute(pool).await?;
        let (status, response) = common::request(&harness.app,"PATCH",&schedule_uri,Some("{\"enabled\":true,\"name\":\"Inventory schedule\"}"),Some(&cookie)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&response));
        let preserved: chrono::DateTime<chrono::Utc> = sqlx::query_scalar("SELECT next_run_at FROM playbook_schedule WHERE id=$1").bind(schedule_id).fetch_one(pool).await?;
        assert_eq!(preserved, cursor);
        Ok(())
    }.await;
    isolated_app::shutdown(harness).await?;
    outcome
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn builtin_inventory_instance_seed_is_dynamic_and_preserves_operator_edits() -> TestResult {
    use piping_backend::contexts::playbooks::domain::catalog::{
        inventory_schedule_id, inventory_target_set_id,
    };
    let ee = Uuid::parse_str("00000000-0000-7000-8000-000000000301")?;
    let (harness, _resolver) = harness_with_image_resolver(|settings| {
        settings.playbook_runtime.catalog_path = Some(shipped_catalog());
        settings.playbook_runtime.default_execution_environment_id = Some(ee);
    })
    .await?;
    let outcome = async {
        let pool = &harness.state.db_pool;
        let repo = SqlxPlaybookRepository::new(pool.clone());
        let job_id = job_id("system-auto-update-inventory");
        let schedule_id = inventory_schedule_id();
        let target_id = inventory_target_set_id();
        for path in [format!("/api/v1/playbooks/job-templates/{job_id}"), format!("/api/v1/playbooks/schedules/{schedule_id}")] {
            let (status, body) = common::request(&harness.app, "GET", &path, None, Some(&harness.cookie)).await?;
            assert_eq!(status, StatusCode::OK);
            let object: serde_json::Value = serde_json::from_slice(&body)?;
            assert_eq!(object["enabled"], false, "fresh startup object must be disabled: {path}");
        }
        let job = repo.get_job_template(job_id).await?.expect("builtin job");
        assert!(!job.enabled);
        assert!(matches!(job.revision, piping_backend::contexts::playbooks::domain::RevisionSelection::Current));
        let schedule = repo.get_schedule(schedule_id).await?.expect("builtin schedule");
        assert!(!schedule.enabled);
        assert_eq!(schedule.metadata["builtin_catalog_slug"], "system-auto-update-inventory");
        let is_admin: bool = sqlx::query_scalar("SELECT EXISTS(SELECT 1 FROM identity_user u JOIN rbac_role_assignment a ON a.user_id=u.id JOIN rbac_role r ON r.id=a.role_id WHERE u.id=$1 AND u.status='active' AND r.name='admin')")
            .bind(schedule.owner_user_id).fetch_one(pool).await?;
        assert!(is_admin);

        let record = Uuid::now_v7();
        sqlx::query("INSERT INTO connconf_record (id,name,protocol,enabled) VALUES ($1,'inventory-test-winrm','winrm',true)")
            .bind(record).execute(pool).await?;
        sqlx::query("INSERT INTO connconf_assignment (id,record_id,scope_type,scope_id,enabled) VALUES ($1,$2,'global',NULL,true)")
            .bind(Uuid::now_v7()).bind(record).execute(pool).await?;
        let first = insert_inventory_vm(pool, "inventory-first", "198.18.57.1/24").await?;
        let before = repo.preview_target_set(target_id, 100).await?.expect("target set");
        assert!(before.items.iter().any(|item| item.target_id == first));
        let later = insert_inventory_vm(pool, "inventory-later", "198.18.57.2/24").await?;
        let after = repo.preview_target_set(target_id, 100).await?.expect("target set");
        assert!(after.items.iter().any(|item| item.target_id == later));
        let selector = match &schedule.targets {
            piping_backend::contexts::playbooks::domain::ScheduleTargets::Dynamic { selector, .. } => selector,
            _ => panic!("builtin schedule must use a dynamic selector"),
        };
        let scheduled_targets = repo.resolve_target_selector(selector, 100).await?;
        assert!(scheduled_targets.iter().any(|item| item.target_id == later));

        let fixed = harness.state.services.playbooks.get_project(project_id()).await?.expect("project").current_revision_id.expect("revision");
        sqlx::query("UPDATE playbook_job_template SET enabled=true, revision_selection=$2, options=jsonb_set(options,'{extra_vars}','{\"operator\":true}') WHERE id=$1")
            .bind(job_id).bind(serde_json::json!({"kind":"fixed","revision_id":fixed})).execute(pool).await?;
        sqlx::query("UPDATE playbook_target_set SET selector = selector || '{\"status\":[\"active\"]}'::jsonb WHERE id=$1")
            .bind(target_id).execute(pool).await?;
        let replacement_owner = Uuid::now_v7();
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,'inventory-owner','inventory-owner@example.invalid','active','local')")
            .bind(replacement_owner).execute(pool).await?;
        sqlx::query("UPDATE playbook_schedule SET owner_user_id=$2,enabled=true,next_run_at=now()+interval '1 day',cron_expression='15 3 * * *',overrides='{\"extra_vars\":{\"operator\":true}}',targets=targets || '{\"selector\":{\"status\":[\"active\"]}}'::jsonb WHERE id=$1")
            .bind(schedule_id).bind(replacement_owner).execute(pool).await?;
        let before_job: serde_json::Value = sqlx::query_scalar("SELECT to_jsonb(t) FROM playbook_job_template t WHERE id=$1").bind(job_id).fetch_one(pool).await?;
        let before_set: serde_json::Value = sqlx::query_scalar("SELECT to_jsonb(t) FROM playbook_target_set t WHERE id=$1").bind(target_id).fetch_one(pool).await?;
        let before_schedule: serde_json::Value = sqlx::query_scalar("SELECT to_jsonb(s) FROM playbook_schedule s WHERE id=$1").bind(schedule_id).fetch_one(pool).await?;
        load_catalog_with_owner(Path::new(&shipped_catalog()), Some(ee), &repo, schedule.owner_user_id, false).await?;
        let after_job: serde_json::Value = sqlx::query_scalar("SELECT to_jsonb(t) FROM playbook_job_template t WHERE id=$1").bind(job_id).fetch_one(pool).await?;
        let after_set: serde_json::Value = sqlx::query_scalar("SELECT to_jsonb(t) FROM playbook_target_set t WHERE id=$1").bind(target_id).fetch_one(pool).await?;
        let after_schedule: serde_json::Value = sqlx::query_scalar("SELECT to_jsonb(s) FROM playbook_schedule s WHERE id=$1").bind(schedule_id).fetch_one(pool).await?;
        assert_eq!(before_job, after_job);
        assert_eq!(before_set, after_set);
        assert_eq!(before_schedule, after_schedule);
        Ok(())
    }.await;
    isolated_app::shutdown(harness).await?;
    outcome
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn builtin_lookup_reports_startup_seed_and_requires_permission() -> TestResult {
    let catalog = shipped_catalog();
    let (harness, _resolver) = harness_with_image_resolver(|settings| {
        // The packaged tree is at a different absolute path in the test process.
        settings.playbook_runtime.catalog_path = Some(catalog);
        // No execution environment is enabled for builtin jobs in this instance.
        settings.playbook_runtime.default_execution_environment_id = None;
    })
    .await?;
    let outcome = async {
        let (status, body) = common::request(
            &harness.app,
            "GET",
            "/api/v1/playbooks/catalog/system-auto-update-inventory",
            None,
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        let body: serde_json::Value = serde_json::from_slice(&body)?;
        assert_eq!(body["slug"], "system-auto-update-inventory");
        assert_eq!(body["available"], false);
        assert_eq!(
            body["unavailable_reason"],
            "execution_environment_not_configured"
        );
        assert!(body["template_id"].is_null());

        let (status, body) = common::request(
            &harness.app,
            "GET",
            "/api/v1/playbooks/catalog",
            None,
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        let catalogue: serde_json::Value = serde_json::from_slice(&body)?;
        assert_eq!(catalogue["total"], 5);
        assert!(catalogue["builtin_unavailable"].is_null());
        let items = catalogue["items"].as_array().expect("catalogue items");
        assert_eq!(
            items
                .iter()
                .filter(|row| row["source"] == "example")
                .count(),
            3
        );
        for row in items {
            assert!(row["template_id"].is_null());
            if row["source"] == "example" {
                assert_eq!(row["configuration"]["status"], "requires_setup");
            } else {
                assert_eq!(row["source"], "system");
                assert_eq!(
                    row["configuration"]["reason"],
                    "execution_environment_not_configured"
                );
            }
        }
        let (status, raw) = common::request(
            &harness.app,
            "GET",
            "/api/v1/playbooks/catalog?search=certificate",
            None,
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        let found: serde_json::Value = serde_json::from_slice(&raw)?;
        assert_eq!(found["total"], 1);
        assert_eq!(found["items"][0]["slug"], "x509-certificate-inspection");
        let (anonymous, _) =
            common::request(&harness.app, "GET", "/api/v1/playbooks/catalog", None, None).await?;
        assert_eq!(anonymous, StatusCode::UNAUTHORIZED);

        // The lookup stays behind the existing authorization gate.
        let (anonymous, _) = common::request(
            &harness.app,
            "GET",
            "/api/v1/playbooks/catalog/system-auto-update-inventory",
            None,
            None,
        )
        .await?;
        assert_eq!(anonymous, StatusCode::UNAUTHORIZED);

        // A slug outside the catalog is not a builtin job.
        let (missing, _) = common::request(
            &harness.app,
            "GET",
            "/api/v1/playbooks/catalog/not-a-catalog-entry",
            None,
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(missing, StatusCode::NOT_FOUND);

        // Startup seeded the project and its immutable revision, and no job
        // template without a configured execution environment.
        let projects: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM playbook_project WHERE source->>'kind' = 'system'",
        )
        .fetch_one(&harness.state.db_pool)
        .await?;
        assert_eq!(projects, 1);
        let revisions: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_project_revision")
            .fetch_one(&harness.state.db_pool)
            .await?;
        assert_eq!(revisions, 1);
        let templates: i64 = sqlx::query_scalar("SELECT count(*) FROM playbook_job_template")
            .fetch_one(&harness.state.db_pool)
            .await?;
        assert_eq!(templates, 0);
        Ok(())
    }
    .await;
    isolated_app::shutdown(harness).await?;
    outcome
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn catalogue_reports_configuration_without_disclosing_denied_rows() -> TestResult {
    use piping_backend::contexts::playbooks::application::CreateJobTemplateInput;
    use piping_backend::contexts::playbooks::domain::{
        InventorySelection, ProjectEntry, ProjectEntryContent, RevisionChange, VarsSchemaSource,
    };
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};
    use serde_json::{Value, json};

    let environment = Uuid::parse_str("00000000-0000-7000-8000-000000000301")?;
    let (harness, _resolver) = harness_with_image_resolver(|settings| {
        settings.playbook_runtime.catalog_path = Some(shipped_catalog());
        settings.playbook_runtime.default_execution_environment_id = Some(environment);
    })
    .await?;
    let outcome = async {
        let service = &harness.state.services.playbooks;
        let pool = &harness.state.db_pool;
        let project = service.create_project(CreateProjectInput {
            initial_entries: None,
            name: "Fixture catalogue project".into(),
            description: None,
            source: ProjectSource::Editable,
            new_credential: None,
        }, None).await?;
        let revision = service.change_project_revision(
            project.id,
            project.current_revision_id.expect("editable base"),
            [
                ("inventory.ini", "localhost ansible_connection=local\n"),
                ("report.yml", "---\n- hosts: all\n  gather_facts: false\n  tasks: []\n"),
            ].into_iter().map(|(path, body)| RevisionChange::Put {
                entry: ProjectEntry {
                    path: path.into(),
                    content: ProjectEntryContent::File {bytes: body.as_bytes().to_vec(), executable: false},
                },
            }).collect(),
            None,
        ).await?;
        let mut template = service.get_job_template(job_id("system-exporter-discovery"))
            .await?.expect("seeded exporter");
        template.enabled = true;
        template.project_id = project.id;
        template.name = "A hidden fixture job".into();
        template.playbook_paths = vec!["report.yml".into()];
        template.vars_schema = VarsSchemaSource::None;
        template.options.env.insert("FIXTURE_ENV".into(), "fixture-env-must-not-be-returned".into());
        template.inventory = InventorySelection::Native { sources: Vec::new(), ssh_record_id: None };
        let hidden = service.create_job_template(CreateJobTemplateInput { template: template.clone() }, None).await?;
        template.name = "B readable fixture job".into();
        template.inventory = InventorySelection::Native { sources: vec!["inventory.ini".into()], ssh_record_id: None };
        let visible = service.create_job_template(CreateJobTemplateInput { template }, None).await?;

        let (status, raw) = common::request(&harness.app, "GET",
            "/api/v1/playbooks/catalog?source=own", None, Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        assert!(!String::from_utf8_lossy(&raw).contains("fixture-env-must-not-be-returned"));
        let page: Value = serde_json::from_slice(&raw)?;
        assert_eq!(page["total"], 2);
        assert_eq!(page["items"][0]["configuration"]["reason"], "targets_not_configured");
        assert_eq!(page["items"][0]["revision"]["id"], revision.revision_id.to_string());
        assert_eq!(page["items"][1]["configuration"]["status"], "configured");
        assert_eq!(page["items"][1]["source"], "editable");
        assert_eq!(page["items"][1]["revision"]["id"], revision.revision_id.to_string());

        let user = Uuid::now_v7();
        let username = format!("catalogue-reader-{}", user.simple());
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
            .bind(user).bind(&username).bind(format!("{username}@example.invalid")).execute(pool).await?;
        sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
            .bind(user).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
        let subjects = json!([format!("user:{user}")]);
        for (effect, suffix, resource_types, resources) in [
            ("allow", "read", json!([ResourceType::PlaybookProject, ResourceType::PlaybookJobTemplate, ResourceType::PlaybookExecutionEnvironment, ResourceType::PlaybookProjectRevision]), json!([])),
            ("deny", "hide-job", json!([ResourceType::PlaybookJobTemplate]), json!([hidden.id.to_string()])),
            ("deny", "hide-revision", json!([ResourceType::PlaybookProjectRevision]), json!([revision.revision_id.to_string()])),
        ] {
            sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ($1,$2,$3,$4,$5,$6)")
                .bind(format!("{username}-{suffix}")).bind(effect).bind(json!([Action::Read]))
                .bind(resource_types).bind(&subjects).bind(resources).execute(pool).await?;
        }
        let cookie = common::login_and_get_cookie(&harness.app, &username, common::TEST_ADMIN_PASSWORD)
            .await.ok_or("catalogue reader login failed")?;
        let (status, raw) = common::request(&harness.app, "GET",
            "/api/v1/playbooks/catalog?source=own&limit=1", None, Some(&cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        let page: Value = serde_json::from_slice(&raw)?;
        assert_eq!(page["total"], 1);
        assert_eq!(page["items"][0]["id"], visible.id.to_string());
        assert_eq!(page["items"][0]["configuration"]["status"], "read_access_required");
        assert!(page["items"][0]["revision"].is_null());
        assert!(!String::from_utf8_lossy(&raw).contains(&revision.revision_id.to_string()));
        for (path, total) in [
            ("/api/v1/playbooks/catalog?source=own&limit=1&offset=1", 1),
            ("/api/v1/playbooks/catalog?source=own&search=hidden", 0),
        ] {
            let (status, body) = common::request(&harness.app, "GET", path, None, Some(&cookie)).await?;
            assert_eq!(status, StatusCode::OK);
            let page: Value = serde_json::from_slice(&body)?;
            assert_eq!(page["total"], total);
            assert_eq!(page["items"], json!([]));
        }
        sqlx::query("UPDATE playbook_execution_environment SET enabled=false WHERE id=$1")
            .bind(environment).execute(pool).await?;
        let (status, body) = common::request(&harness.app, "GET",
            "/api/v1/playbooks/catalog?source=own&search=readable", None, Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        let page: Value = serde_json::from_slice(&body)?;
        assert_eq!(page["items"][0]["configuration"]["reason"], "execution_environment_unavailable");
        assert_eq!(group_and_run_counts(pool, visible.id).await?, (0, 0));
        Ok(())
    }.await;
    isolated_app::shutdown(harness).await?;
    outcome
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn builtin_revision_selection_obeys_project_boundary() -> TestResult {
    let (harness, _resolver) = harness_with_image_resolver(|settings| {
        settings.playbook_runtime.catalog_path = Some(shipped_catalog());
        settings.playbook_runtime.default_execution_environment_id =
            Some(Uuid::parse_str("00000000-0000-7000-8000-000000000301").expect("seeded EE"));
    })
    .await?;
    let outcome = async {
        let service = &harness.state.services.playbooks;
        let builtin = service
            .get_project(project_id())
            .await?
            .expect("system project");
        let fixed = builtin.current_revision_id.expect("system revision");
        let other = service
            .create_project(
                CreateProjectInput {
                    initial_entries: None,
                    name: "Operator project".into(),
                    description: None,
                    source: ProjectSource::Editable,
                    new_credential: None,
                },
                None,
            )
            .await?;
        let foreign = other.current_revision_id.expect("editable revision");
        let uri = format!(
            "/api/v1/playbooks/job-templates/{}",
            job_id("system-auto-update-inventory")
        );
        let patch = |revision: Uuid| {
            serde_json::json!({"revision": {"kind": "fixed", "revision_id": revision}}).to_string()
        };
        let (status, _) = common::request(
            &harness.app,
            "PATCH",
            &uri,
            Some(&patch(fixed)),
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = common::request(
            &harness.app,
            "PATCH",
            &uri,
            Some(&patch(foreign)),
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let stored = service
            .get_job_template(job_id("system-auto-update-inventory"))
            .await?
            .expect("builtin job");
        assert_eq!(
            stored.revision,
            piping_backend::contexts::playbooks::domain::RevisionSelection::Fixed {
                revision_id: fixed
            }
        );
        Ok(())
    }
    .await;
    isolated_app::shutdown(harness).await?;
    outcome
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn builtin_fixed_launch_uses_selected_snapshot_and_rejects_incompatible_snapshots()
-> TestResult {
    let scratch = tempfile::tempdir()?;
    copy_catalog(Path::new(&shipped_catalog()), scratch.path())?;
    let root = scratch.path().to_path_buf();
    let ee = Uuid::parse_str("00000000-0000-7000-8000-000000000301")?;
    let catalog_path = root.to_string_lossy().into_owned();
    let (harness, resolver) = harness_with_image_resolver(|settings| {
        settings.playbook_runtime.catalog_path = Some(catalog_path);
        settings.playbook_runtime.default_execution_environment_id = Some(ee);
    })
    .await?;
    let outcome = async {
        let pool = &harness.state.db_pool;
        let service = &harness.state.services.playbooks;
        let template = job_id("system-auto-update-inventory");
        let uri = format!("/api/v1/playbooks/job-templates/{template}");
        let launch_uri = format!("{uri}/launch");
        let (status, body) = common::request(&harness.app, "GET", &uri, None, Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        let job: serde_json::Value = serde_json::from_slice(&body)?;
        assert_eq!(job["enabled"], false);
        let (status, _) = common::request(&harness.app, "POST", &launch_uri, Some("{}"), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::FORBIDDEN);
        let project = service.get_project(project_id()).await?.expect("system project");
        let revision_a = project.current_revision_id.expect("catalog revision A");
        let tree_a = service.get_project_revision(project.id, revision_a).await?.expect("revision A").tree_sha256;
        // The stock migration uses an unpinned local image; this isolated fixture
        // sets the same digest-shaped image used by the native launch tests.
        sqlx::query("UPDATE playbook_execution_environment SET image = $2 WHERE id = $1")
            .bind(ee).bind(format!("registry.example/ansible@sha256:{}", "0".repeat(64)))
            .execute(pool).await?;
        let update = serde_json::json!({
            "enabled": true,
            "revision": {"kind": "fixed", "revision_id": revision_a},
            "inventory": {"kind": "native", "sources": ["inventory/instance.yml"], "ssh_record_id": null}
        }).to_string();
        let (status, body) = common::request(&harness.app, "PATCH", &uri, Some(&update), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let schema_a = service.get_job_template_vars_schema(template, None, |_, _| Ok(true)).await?
            .expect("template schema").revision.expect("schema revision");

        let playbook = root.join("system/auto-update-inventory.yml");
        let mut contents = std::fs::read_to_string(&playbook)?;
        contents.push_str("\n# catalog revision B\n");
        std::fs::write(&playbook, contents)?;
        let schema_path = root.join("system/auto-update-inventory.vars-schema.json");
        let schema = std::fs::read_to_string(&schema_path)?;
        std::fs::write(&schema_path, schema.replace("Update OS platform", "Updated OS platform"))?;
        let repository = SqlxPlaybookRepository::new(pool.clone());
        let second = load_system_catalog(&root, Some(ee), &repository).await?;
        assert!(service.get_job_template(template).await?.expect("job").enabled);
        assert_ne!(revision_a, second.revision_id);
        assert_ne!(tree_a, second.tree_sha256);
        let (status, body) = common::request(&harness.app, "POST", &launch_uri, Some("{}"), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::CREATED, "{}", String::from_utf8_lossy(&body));
        // The accepted launch went through the runner contract: the resolver saw
        // the template's configured execution image, and its answer had to pass
        // `validate_for` for the run group to be persisted at all.
        let configured_image = format!("registry.example/ansible@sha256:{}", "0".repeat(64));
        let resolved = resolver.requests();
        assert!(
            !resolved.is_empty()
                && resolved
                    .iter()
                    .all(|request| request.image == configured_image),
            "the launch must resolve the template's configured execution image: {resolved:?}"
        );
        let created: serde_json::Value = serde_json::from_slice(&body)?;
        let spec = &created["run_group"]["launch_spec"];
        assert_eq!(spec["revision_id"], revision_a.to_string());
        assert_eq!(spec["tree_sha256"], tree_a);
        assert_eq!(spec["vars_schema"]["revision"], schema_a);
        let group_id = Uuid::parse_str(created["run_group"]["id"].as_str().ok_or("missing run group id")?)?;
        let persisted: serde_json::Value = sqlx::query_scalar("SELECT launch_spec FROM playbook_run_group WHERE id = $1")
            .bind(group_id).fetch_one(pool).await?;
        assert_eq!(&persisted, spec);
        let counts = group_and_run_counts(pool, template).await?;
        assert_eq!(counts.0, 1);

        let other = service.create_project(CreateProjectInput {
            initial_entries: None,
            name: "Foreign project for revision test".into(), description: None, source: ProjectSource::Editable, new_credential: None,
        }, None).await?;
        let foreign = other.current_revision_id.expect("foreign revision");
        let foreign_patch = serde_json::json!({"revision": {"kind": "fixed", "revision_id": foreign}}).to_string();
        let (status, _) = common::request(&harness.app, "PATCH", &uri, Some(&foreign_patch), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert_eq!(group_and_run_counts(pool, template).await?, counts);

        let manifest_path = root.join("piping-playbooks.yaml");
        let manifest = std::fs::read_to_string(&manifest_path)?;
        std::fs::copy(&playbook, root.join("system/renamed-inventory.yml"))?;
        std::fs::write(&manifest_path, manifest.replace("entrypoint_file: system/auto-update-inventory.yml", "entrypoint_file: system/renamed-inventory.yml"))?;
        load_system_catalog(&root, Some(ee), &repository).await?;
        let (status, body) = common::request(&harness.app, "POST", &launch_uri, Some("{}"), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{}", String::from_utf8_lossy(&body));
        assert_eq!(group_and_run_counts(pool, template).await?, counts);

        let schema = root.join("system/auto-update-inventory.vars-schema.json");
        std::fs::copy(&schema, root.join("system/renamed-inventory.vars-schema.json"))?;
        let manifest = std::fs::read_to_string(&manifest_path)?;
        let manifest = manifest.replace("entrypoint_file: system/renamed-inventory.yml", "entrypoint_file: system/auto-update-inventory.yml")
            .replace("vars_schema_file: system/auto-update-inventory.vars-schema.json", "vars_schema_file: system/renamed-inventory.vars-schema.json");
        std::fs::write(&manifest_path, manifest)?;
        load_system_catalog(&root, Some(ee), &repository).await?;
        let (status, body) = common::request(&harness.app, "POST", &launch_uri, Some("{}"), Some(&harness.cookie)).await?;
        assert_eq!(status, StatusCode::BAD_REQUEST, "{}", String::from_utf8_lossy(&body));
        assert_eq!(group_and_run_counts(pool, template).await?, counts);
        Ok(())
    }.await;
    isolated_app::shutdown(harness).await?;
    outcome
}

fn vars_schema_file(
    path: &str,
    body: &str,
) -> piping_backend::contexts::playbooks::domain::ProjectEntry {
    use piping_backend::contexts::playbooks::domain::{ProjectEntry, ProjectEntryContent};
    ProjectEntry {
        path: path.into(),
        content: ProjectEntryContent::File {
            bytes: body.as_bytes().to_vec(),
            executable: false,
        },
    }
}

fn vars_schema_template(
    project_id: Uuid,
    execution_environment_id: Uuid,
    name: &str,
    revision: piping_backend::contexts::playbooks::domain::RevisionSelection,
    vars_schema: piping_backend::contexts::playbooks::domain::VarsSchemaSource,
) -> piping_backend::contexts::playbooks::domain::JobTemplate {
    use piping_backend::contexts::playbooks::domain::{
        InventorySelection, JobTemplate, LaunchOptions,
    };
    JobTemplate {
        enabled: true,
        id: Uuid::now_v7(),
        name: name.into(),
        project_id,
        workdir: ".".into(),
        playbook_paths: vec!["site.yml".into()],
        revision,
        inventory: InventorySelection::Native {
            sources: vec!["inventory.ini".into()],
            ssh_record_id: None,
        },
        vars_schema,
        options: LaunchOptions {
            argv: Vec::new(),
            extra_vars: serde_json::json!({}),
            limit: None,
            env: Default::default(),
            secret_refs: Default::default(),
            timeout_seconds: 300,
        },
        execution_environment_id,
    }
}

async fn get_with_headers(
    app: &axum::Router,
    uri: &str,
    cookie: &str,
) -> TestResult<(StatusCode, Vec<u8>, axum::http::HeaderMap)> {
    use axum::body::Body;
    use axum::http::Request;
    use tower::ServiceExt;
    let request = Request::builder()
        .method("GET")
        .uri(uri)
        .header("cookie", cookie)
        .body(Body::empty())?;
    let response = app.clone().oneshot(request).await?;
    let status = response.status();
    let headers = response.headers().clone();
    let body = axum::body::to_bytes(response.into_body(), usize::MAX).await?;
    Ok((status, body.to_vec(), headers))
}

/// The schema read proves the job, its project and the selected revision remain
/// readable, never resolves a revision other than the expected one, and records
/// the exact snapshot it checked.
#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn vars_schema_proves_selected_revision_and_requires_addressed_reads() -> TestResult {
    use piping_backend::contexts::playbooks::application::CreateJobTemplateInput;
    use piping_backend::contexts::playbooks::domain::{
        ProjectAuth, RevisionSelection, VarsSchemaSource,
    };
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};
    use serde_json::{Value, json};

    let environment = Uuid::parse_str("00000000-0000-7000-8000-000000000301")?;
    let harness = isolated_app::harness("playbook_vars_schema", 15).await?;
    let outcome = async {
        let service = &harness.state.services.playbooks;
        let pool = &harness.state.db_pool;
        let project = service
            .create_project(
                CreateProjectInput {
                    initial_entries: None,
                    name: "Guard schema project".into(),
                    description: None,
                    source: ProjectSource::Git {
                        url: "https://example.invalid/guard.git".into(),
                        reference: "main".into(),
                        auth: ProjectAuth::Anonymous,
                    },
                    new_credential: None,
                },
                None,
            )
            .await?;
        let repo = SqlxPlaybookRepository::new(pool.clone());
        let port_schema = r#"{"type":"object","properties":{"server_port":{"type":"integer","minimum":1}}}"#;
        let first = repo
            .import_project_revision(
                project.id,
                None,
                project.updated_at,
                "a".repeat(40),
                vec![
                    vars_schema_file("inventory.ini", "localhost ansible_connection=local\n"),
                    vars_schema_file("site.yml", "---\n- hosts: all\n  gather_facts: false\n  tasks: []\n"),
                    vars_schema_file("vars/site.json", port_schema),
                ],
                None,
            )
            .await?;
        let project_file = service
            .create_job_template(
                CreateJobTemplateInput {
                    template: vars_schema_template(
                        project.id,
                        environment,
                        "Pinned project file",
                        RevisionSelection::Fixed {
                            revision_id: first.revision_id,
                        },
                        VarsSchemaSource::ProjectFile {
                            path: "vars/site.json".into(),
                        },
                    ),
                },
                None,
            )
            .await?;
        let following = service
            .create_job_template(
                CreateJobTemplateInput {
                    template: vars_schema_template(
                        project.id,
                        environment,
                        "Following inline",
                        RevisionSelection::Current,
                        VarsSchemaSource::Inline {
                            schema: json!({"type":"object","properties":{}}),
                        },
                    ),
                },
                None,
            )
            .await?;
        let inline = service
            .create_job_template(
                CreateJobTemplateInput {
                    template: vars_schema_template(
                        project.id,
                        environment,
                        "Pinned inline",
                        RevisionSelection::Fixed {
                            revision_id: first.revision_id,
                        },
                        VarsSchemaSource::Inline {
                            schema: json!({"type":"object","properties":{}}),
                        },
                    ),
                },
                None,
            )
            .await?;
        let ghost_revision = Uuid::now_v7();
        let ghost = service
            .create_job_template(
                CreateJobTemplateInput {
                    template: vars_schema_template(
                        project.id,
                        environment,
                        "Absent inline revision",
                        RevisionSelection::Fixed {
                            revision_id: ghost_revision,
                        },
                        VarsSchemaSource::Inline {
                            schema: json!({"type":"object","properties":{}}),
                        },
                    ),
                },
                None,
            )
            .await?;
        // An editable project can be left without a current revision; an inline
        // job following it must keep the old job-local read without a selection.
        let bare_project = service
            .create_project(
                CreateProjectInput {
                    initial_entries: None,
                    name: "Bare current project".into(),
                    description: None,
                    source: ProjectSource::Editable,
                    new_credential: None,
                },
                None,
            )
            .await?;
        let bare = service
            .create_job_template(
                CreateJobTemplateInput {
                    template: vars_schema_template(
                        bare_project.id,
                        environment,
                        "Inline without current",
                        RevisionSelection::Current,
                        VarsSchemaSource::Inline {
                            schema: json!({"type":"object","properties":{}}),
                        },
                    ),
                },
                None,
            )
            .await?;
        sqlx::query("UPDATE playbook_project SET current_revision_id = NULL WHERE id = $1")
            .bind(bare_project.id)
            .execute(pool)
            .await?;
        let uri = |template: Uuid, expected: Option<Uuid>| {
            let base = format!("/api/v1/playbooks/job-templates/{template}/vars-schema");
            expected.map_or(base.clone(), |id| format!("{base}?expected_revision_id={id}"))
        };

        // A supported caller without an expectation still gets the pinned schema,
        // the exact revision identity and its Git provenance, and no-store.
        let (status, body, headers) =
            get_with_headers(&harness.app, &uri(project_file.id, None), &harness.cookie).await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        assert_eq!(
            headers
                .get(axum::http::header::CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-store")
        );
        let first_response: Value = serde_json::from_slice(&body)?;
        assert_eq!(first_response["source"]["kind"], "project_file");
        assert_eq!(first_response["project_revision_id"], first.revision_id.to_string());
        assert_eq!(first_response["source_commit_oid"], "a".repeat(40));
        let first_digest = first_response["revision"].clone();
        assert!(first_digest.is_string());

        // Inline/None without an expectation does not look up the project or a
        // selection that does not exist yet.
        let (status, body) =
            common::request(&harness.app, "GET", &uri(bare.id, None), None, Some(&harness.cookie))
                .await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let bare_response: Value = serde_json::from_slice(&body)?;
        assert_eq!(bare_response["source"]["kind"], "inline");
        assert!(bare_response["schema"].is_object());
        assert!(bare_response["project_revision_id"].is_null());
        assert!(bare_response["source_commit_oid"].is_null());
        let (status, body) = common::request(
            &harness.app,
            "GET",
            &uri(bare.id, Some(Uuid::now_v7())),
            None,
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::NOT_FOUND, "{}", String::from_utf8_lossy(&body));
        assert!(!String::from_utf8_lossy(&body).contains("no current revision"));

        // The project current moves to a revision with a different schema. The
        // pinned template must still resolve only its checked snapshot.
        let project = service.get_project(project.id).await?.expect("project");
        let second = repo
            .import_project_revision(
                project.id,
                project.current_revision_id,
                project.updated_at,
                "b".repeat(40),
                vec![
                    vars_schema_file("inventory.ini", "localhost ansible_connection=local\n"),
                    vars_schema_file("site.yml", "---\n- hosts: all\n  gather_facts: true\n  tasks: []\n"),
                    vars_schema_file(
                        "vars/site.json",
                        r#"{"type":"object","properties":{"server_port":{"type":"string"}}}"#,
                    ),
                ],
                None,
            )
            .await?;
        assert_ne!(first.revision_id, second.revision_id);

        let (status, body) = common::request(
            &harness.app,
            "GET",
            &uri(project_file.id, Some(first.revision_id)),
            None,
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let pinned: Value = serde_json::from_slice(&body)?;
        assert_eq!(pinned["project_revision_id"], first.revision_id.to_string());
        assert_eq!(pinned["source_commit_oid"], "a".repeat(40));
        assert_eq!(pinned["revision"], first_digest);

        // The expectation is a conflict once the selected revision moved, and the
        // conflict carries neither identity.
        let (status, leak) = common::request(
            &harness.app,
            "GET",
            &uri(following.id, Some(first.revision_id)),
            None,
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::CONFLICT, "{}", String::from_utf8_lossy(&leak));
        let leaked = String::from_utf8_lossy(&leak);
        for identity in [first.revision_id.to_string(), second.revision_id.to_string()] {
            assert!(!leaked.contains(&identity), "conflict leaked a revision id: {leaked}");
        }
        assert!(!leaked.contains(&"a".repeat(40)));
        assert!(!leaked.contains(&"b".repeat(40)));

        // Inline metadata is verified against the same checked revision without
        // reading its tree, and an absent revision is not a valid preview.
        let (status, body) = common::request(
            &harness.app,
            "GET",
            &uri(inline.id, Some(first.revision_id)),
            None,
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let inline_response: Value = serde_json::from_slice(&body)?;
        assert_eq!(inline_response["source"]["kind"], "inline");
        assert_eq!(inline_response["project_revision_id"], first.revision_id.to_string());
        assert_eq!(inline_response["source_commit_oid"], "a".repeat(40));
        let (status, _) = common::request(
            &harness.app,
            "GET",
            &uri(ghost.id, Some(ghost_revision)),
            None,
            Some(&harness.cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::NOT_FOUND);

        // A caller who may read the job and project but not the selected revision
        // gets neither a project-file tree nor an expected inline revision. An
        // inline read without an expectation needs no revision proof at all.
        let user = Uuid::now_v7();
        let username = format!("vars-schema-reader-{}", user.simple());
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
            .bind(user).bind(&username).bind(format!("{username}@example.invalid")).execute(pool).await?;
        sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
            .bind(user).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
        let subjects = json!([format!("user:{user}")]);
        for (effect, suffix, resource_types) in [
            ("allow", "job-project", json!([ResourceType::PlaybookJobTemplate, ResourceType::PlaybookProject])),
            ("deny", "revision", json!([ResourceType::PlaybookProjectRevision])),
        ] {
            sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ($1,$2,$3,$4,$5,$6)")
                .bind(format!("{username}-{suffix}")).bind(effect).bind(json!([Action::Read]))
                .bind(resource_types).bind(&subjects).bind(json!([])).execute(pool).await?;
        }
        let cookie = common::login_and_get_cookie(&harness.app, &username, common::TEST_ADMIN_PASSWORD)
            .await.ok_or("vars schema reader login failed")?;
        let (status, denied) = common::request(
            &harness.app,
            "GET",
            &uri(project_file.id, None),
            None,
            Some(&cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::FORBIDDEN, "{}", String::from_utf8_lossy(&denied));
        let (status, denied) = common::request(
            &harness.app,
            "GET",
            &uri(inline.id, Some(first.revision_id)),
            None,
            Some(&cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::FORBIDDEN, "{}", String::from_utf8_lossy(&denied));
        let (status, body) = common::request(
            &harness.app,
            "GET",
            &uri(inline.id, None),
            None,
            Some(&cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::OK, "{}", String::from_utf8_lossy(&body));
        let unverified: Value = serde_json::from_slice(&body)?;
        assert_eq!(unverified["source"]["kind"], "inline");
        assert!(unverified["project_revision_id"].is_null());
        assert!(unverified["source_commit_oid"].is_null());

        // Project Read is addressed before any selection derivation: a caller
        // denied the project gets 403 even though the Current selection is absent.
        let project_user = Uuid::now_v7();
        let project_username = format!("vars-schema-project-denied-{}", project_user.simple());
        sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
            .bind(project_user).bind(&project_username).bind(format!("{project_username}@example.invalid")).execute(pool).await?;
        sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
            .bind(project_user).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
        let project_subjects = json!([format!("user:{project_user}")]);
        for (effect, suffix, resource_types) in [
            ("allow", "job", json!([ResourceType::PlaybookJobTemplate])),
            ("deny", "project", json!([ResourceType::PlaybookProject])),
        ] {
            sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ($1,$2,$3,$4,$5,$6)")
                .bind(format!("{project_username}-{suffix}")).bind(effect).bind(json!([Action::Read]))
                .bind(resource_types).bind(&project_subjects).bind(json!([])).execute(pool).await?;
        }
        let project_cookie = common::login_and_get_cookie(&harness.app, &project_username, common::TEST_ADMIN_PASSWORD)
            .await.ok_or("vars schema project-denied login failed")?;
        let (status, denied) = common::request(
            &harness.app,
            "GET",
            &uri(bare.id, Some(Uuid::now_v7())),
            None,
            Some(&project_cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::FORBIDDEN, "{}", String::from_utf8_lossy(&denied));
        Ok(())
    }
    .await;
    isolated_app::shutdown(harness).await?;
    outcome
}

/// The target-assignment read is narrowed by addressed assignment/template
/// Read plus template Execute/ExecuteNative. A denied candidate is skipped
/// before the public limit, and a later denial for the same user hides it.
#[tokio::test]
#[ignore = "requires PostgreSQL and Redis for the isolated HTTP harness"]
async fn target_assignments_hide_addressed_denials_before_the_limit() -> TestResult {
    use axum::body::Body;
    use axum::http::{Request, header::CACHE_CONTROL};
    use piping_backend::contexts::playbooks::domain::{
        PlaybookAssignmentScopeKind, PlaybookTargetSetMode,
    };
    use piping_backend::contexts::playbooks::infrastructure::persistence::{
        CreateAssignmentRecord, CreateTargetSetRecord,
    };
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};
    use serde_json::{Value, json};
    use tower::ServiceExt;

    let environment = Uuid::parse_str("00000000-0000-7000-8000-000000000301")?;
    let (harness, _resolver) = harness_with_image_resolver(|settings| {
        settings.playbook_runtime.catalog_path = Some(shipped_catalog());
        settings.playbook_runtime.default_execution_environment_id = Some(environment);
    })
    .await?;
    let outcome = async {
        let pool = &harness.state.db_pool;
        let repo = SqlxPlaybookRepository::new(pool.clone());
        let template = harness
            .state
            .services
            .playbooks
            .get_job_template(job_id("system-exporter-discovery"))
            .await?
            .ok_or("seeded exporter template missing")?;
        let suffix = Uuid::now_v7();
        let target_set = repo
            .create_target_set(
                CreateTargetSetRecord {
                    name: format!("addressed-assignments-{suffix}"),
                    mode: PlaybookTargetSetMode::Dynamic,
                    selector: json!({}),
                    members: Vec::new(),
                    user_id: None,
                },
                50,
            )
            .await?
            .target_set;
        let mut assignments = Vec::new();
        for (name, priority) in [
            (format!("addressed-visible-{suffix}"), 0),
            (format!("addressed-hidden-{suffix}"), 1),
        ] {
            assignments.push(
                repo.create_assignment(CreateAssignmentRecord {
                    job_template_id: template.id,
                    target_set_id: target_set.id,
                    name: Some(name),
                    scope_kind: PlaybookAssignmentScopeKind::Global,
                    scope_id: None,
                    priority,
                    enabled: true,
                    visible: true,
                    executable: true,
                    quick_action_enabled: false,
                    default_input: json!({}),
                    default_metadata: json!({}),
                    default_timeout_seconds: None,
                    default_target_limit: None,
                    metadata: json!({}),
                    user_id: None,
                })
                .await?,
            );
        }
        let visible = assignments[0].id;
        let hidden = assignments[1].id;
        let visible_name = assignments[0].name.clone().unwrap_or_default();
        let hidden_name = assignments[1].name.clone().unwrap_or_default();

        let target = insert_inventory_vm(pool, "addressed-target", "198.18.60.10/24").await?;
        let mut operators = Vec::new();
        for _ in 0..2 {
            let user = Uuid::now_v7();
            let username = format!("addressed-reader-{}", user.simple());
            sqlx::query("INSERT INTO identity_user (id,username,email,status,auth_source) VALUES ($1,$2,$3,'active','local')")
                .bind(user).bind(&username).bind(format!("{username}@example.invalid")).execute(pool).await?;
            sqlx::query("INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) SELECT $1,c.password_hash,now() FROM auth_user_credential c JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2")
                .bind(user).bind(common::TEST_ADMIN_USERNAME).execute(pool).await?;
            let cookie = common::login_and_get_cookie(&harness.app, &username, common::TEST_ADMIN_PASSWORD)
                .await
                .ok_or("addressed reader login failed")?;
            operators.push((user, username, cookie));
        }
        let [(user, username, cookie), (other_user, _, other_cookie)] = operators.as_slice() else {
            return Err("two isolated operators required".into());
        };
        sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ($1,'allow',$2,$3,$4,'[]')")
            .bind(format!("{username}-allow"))
            .bind(json!([
                Action::Read,
                Action::Execute,
                Action::Connect,
                Action::DelegateCredentials
            ]))
            .bind(json!([
                ResourceType::PlaybookAssignment,
                ResourceType::PlaybookJobTemplate,
                ResourceType::ConnectionTarget
            ]))
            .bind(json!([format!("user:{user}"), format!("user:{other_user}")]))
            .execute(pool)
            .await?;
        let native_grant = format!("{username}-native-allow");
        let bare_regex = format!("re:{}", template.id);
        sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ($1,'allow',$2,$3,$4,$5)")
            .bind(&native_grant)
            .bind(json!([Action::ExecuteNative]))
            .bind(json!([ResourceType::PlaybookJobTemplate]))
            .bind(json!([format!("user:{user}"), format!("user:{other_user}")]))
            .bind(json!([&bare_regex]))
            .execute(pool)
            .await?;
        let mut redis = harness.state.redis.clone();
        let bump_policies = || {
            let mut redis = redis.clone();
            async move {
                redis::cmd("INCR")
                    .arg("access_control:policies:version")
                    .query_async::<i64>(&mut redis)
                    .await
            }
        };
        bump_policies().await?;

        let key = "connections.playbook_actions.host_card";
        let admin = format!("/api/v1/admin/settings/defaults/{key}");
        let own = format!("/api/v1/settings/user/{key}");
        let effective = format!("/api/v1/settings/effective/{key}");
        let setting = |method, path, body, actor| common::request(&harness.app, method, path, body, actor);
        let show = r#"{"value":"show"}"#;
        let hide = r#"{"value":"hide"}"#;
        assert_eq!(setting("PUT", &admin, Some(hide), Some(&harness.cookie)).await?.0, StatusCode::OK);
        assert_eq!(setting("PUT", &admin, Some(show), Some(cookie)).await?.0, StatusCode::FORBIDDEN);
        assert_eq!(setting("PUT", &own, Some(show), Some(cookie)).await?.0, StatusCode::NO_CONTENT);
        for (actor, source, value) in [(cookie, "user", "show"), (other_cookie, "instance", "hide")] {
            let (status, body) = setting("GET", &effective, None, Some(actor)).await?;
            assert_eq!(status, StatusCode::OK);
            let result: Value = serde_json::from_slice(&body)?;
            assert_eq!(result["source"], source);
            assert_eq!(result["value"], value);
        }
        assert_eq!(setting("PUT", &own, Some(hide), Some(other_cookie)).await?.0, StatusCode::NO_CONTENT);
        assert_eq!(setting("PUT", &admin, Some(show), Some(&harness.cookie)).await?.0, StatusCode::OK);
        assert_eq!(setting("DELETE", &own, None, Some(cookie)).await?.0, StatusCode::NO_CONTENT);
        for (actor, source, value) in [(cookie, "instance", "show"), (other_cookie, "user", "hide")] {
            let (status, body) = setting("GET", &effective, None, Some(actor)).await?;
            assert_eq!(status, StatusCode::OK);
            let result: Value = serde_json::from_slice(&body)?;
            assert_eq!(result["source"], source);
            assert_eq!(result["value"], value);
        }
        assert_eq!(setting("PUT", &own, Some(show), Some(cookie)).await?.0, StatusCode::NO_CONTENT);
        let uri = format!("/api/v1/playbooks/targets/{target}/assignments");

        let request = Request::builder()
            .method("GET")
            .uri(&uri)
            .header("cookie", cookie.as_str())
            .body(Body::empty())?;
        let response = harness.app.clone().oneshot(request).await?;
        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(CACHE_CONTROL)
                .and_then(|value| value.to_str().ok()),
            Some("no-store"),
            "per-user eligibility must never be cached"
        );
        let bytes = axum::body::to_bytes(response.into_body(), usize::MAX).await?;
        let page: Value = serde_json::from_slice(&bytes)?;
        let ids: Vec<&str> = page["items"]
            .as_array()
            .ok_or("items missing")?
            .iter()
            .filter_map(|item| item["assignment"]["id"].as_str())
            .collect();
        assert_eq!(ids.len(), 2, "both addressed-readable assignments are eligible");
        let (status, body) = common::request(&harness.app, "GET", &uri, None, Some(other_cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(serde_json::from_slice::<Value>(&body)?, page, "Hide is not an API permission");

        let target_resource = format!("connection_target:{target}");
        let template_resource = format!("playbook_job_template:{}", template.id);
        let mut scopes = vec![
            json!({"action":"read", "resource_type":"playbook_assignment", "resource_pattern":"*"}),
            json!({"action":"read", "resource_type":"playbook_job_template", "resource_pattern":template_resource}),
            json!({"action":"execute", "resource_type":"playbook_job_template", "resource_pattern":template_resource}),
        ];
        scopes.extend([Action::Read, Action::Connect, Action::DelegateCredentials].map(|action| {
            json!({"action":action.as_str(), "resource_type":"connection_target", "resource_pattern":target_resource})
        }));
        let (status, body) = common::request(
            &harness.app,
            "POST",
            "/api/v1/user/settings/api-tokens",
            Some(&json!({"name":"target action scope test", "scopes":scopes}).to_string()),
            Some(cookie),
        )
        .await?;
        assert_eq!(status, StatusCode::CREATED);
        let issued: Value = serde_json::from_slice(&body)?;
        let pat = issued["token_value"].as_str().ok_or("missing test token")?;
        let (status, body) =
            common::request_with_auth(&harness.app, "GET", &uri, None, None, Some(pat)).await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(serde_json::from_slice::<Value>(&body)?["items"], json!([]), "a PAT without ExecuteNative must not inherit that grant");

        sqlx::query("UPDATE rbac_policy SET resources=$1 WHERE name=$2")
            .bind(json!([&template_resource]))
            .bind(&native_grant)
            .execute(pool)
            .await?;
        bump_policies().await?;
        let (status, body) = common::request(&harness.app, "GET", &uri, None, Some(cookie)).await?;
        assert_eq!(status, StatusCode::OK);
        assert_eq!(serde_json::from_slice::<Value>(&body)?["items"], json!([]), "a qualified allow alone cannot grant the addressed operation");
        sqlx::query("UPDATE rbac_policy SET resources=$1 WHERE name=$2")
            .bind(json!([&bare_regex]))
            .bind(&native_grant)
            .execute(pool)
            .await?;

        for (actor, session, resource) in [
            (user, cookie, format!("playbook_assignment:{hidden}")),
            (other_user, other_cookie, hidden.to_string()),
            (user, cookie, format!("re:{hidden}")),
        ] {
            sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ($1,'deny',$2,$3,$4,$5)
                         ON CONFLICT (name) DO UPDATE SET resources = EXCLUDED.resources")
                .bind(format!("{actor}-deny-assignment"))
                .bind(json!([Action::Read]))
                .bind(json!([ResourceType::PlaybookAssignment]))
                .bind(json!([format!("user:{actor}")]))
                .bind(json!([resource]))
                .execute(pool)
                .await?;
            bump_policies().await?;
            let (status, body) =
                common::request(&harness.app, "GET", &format!("{uri}?limit=1"), None, Some(session)).await?;
            assert_eq!(status, StatusCode::OK);
            let page: Value = serde_json::from_slice(&body)?;
            let items = page["items"].as_array().ok_or("items missing")?;
            assert_eq!(items.len(), 1, "the denied row must not consume the limit");
            assert_eq!(items[0]["assignment"]["id"], visible.to_string());
            assert!(!String::from_utf8_lossy(&body).contains(hidden_name.as_str()));
        }

        for (actor, session, resource) in [
            (user, cookie, template_resource),
            (other_user, other_cookie, bare_regex),
        ] {
            sqlx::query("INSERT INTO rbac_policy (name,effect,actions,resource_types,subjects,resources) VALUES ($1,'deny',$2,$3,$4,$5)")
                .bind(format!("{actor}-deny-native"))
                .bind(json!([Action::ExecuteNative]))
                .bind(json!([ResourceType::PlaybookJobTemplate]))
                .bind(json!([format!("user:{actor}")]))
                .bind(json!([resource]))
                .execute(pool)
                .await?;
            bump_policies().await?;
            let (status, body) = common::request(&harness.app, "GET", &uri, None, Some(session)).await?;
            assert_eq!(status, StatusCode::OK);
            let page: Value = serde_json::from_slice(&body)?;
            assert_eq!(page["items"], json!([]));
            let raw = String::from_utf8_lossy(&body);
            assert!(!raw.contains(visible_name.as_str()));
            assert!(!raw.contains(hidden_name.as_str()));
            assert!(!raw.contains(template.name.as_str()));
        }
        Ok(())
    }
    .await;
    isolated_app::shutdown(harness).await?;
    outcome
}
