//! Lost runner responses must reconcile the durable acceptance receipt instead
//! of causing the API to create a second playbook execution.

mod common;

#[path = "common/isolated_app.rs"]
mod isolated_app;
#[path = "common/project_workspace.rs"]
mod project_workspace;

use std::collections::BTreeMap;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

use axum::http::StatusCode;
use common::{build_test_app_state, build_test_db_pool, request_with_auth, unique_suffix};
use piping_backend::contexts::playbooks::infrastructure::{
    AnsibleDispatchOutcome, AnsibleJobRequest, AnsibleRunnerClient, RUNNER_CONTRACT_VERSION,
};
use piping_contracts::playbook_runner::{
    ProjectSnapshot, ResolvedInventory, ResolvedLaunch, SnapshotContent, SnapshotEntry,
    SupervisorCallbacks, snapshot_tree_sha256,
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use uuid::Uuid;

fn sample_job(run_group_id: Uuid, dispatch_id: Uuid) -> AnsibleJobRequest {
    let entries = vec![
        SnapshotEntry {
            path: "inventory.yml".to_string(),
            content: SnapshotContent::File {
                bytes: b"all:\n  hosts: {}\n".to_vec(),
                executable: false,
            },
        },
        SnapshotEntry {
            path: "site.yml".to_string(),
            content: SnapshotContent::File {
                bytes: b"---\n- hosts: all\n  tasks: []\n".to_vec(),
                executable: false,
            },
        },
    ];
    let tree_sha256 = snapshot_tree_sha256(&entries).expect("snapshot digest");
    AnsibleJobRequest {
        protocol_version: RUNNER_CONTRACT_VERSION,
        dispatch_id,
        dispatch_attempt: 1,
        run_group_id,
        callbacks: SupervisorCallbacks {
            group_token: "pjt_group".to_string(),
            run_tokens: BTreeMap::new(),
        },
        sandbox_run_tokens: BTreeMap::new(),
        lease_owner: "worker-test".to_string(),
        callback_base_url: "http://backend.test".to_string(),
        project: ProjectSnapshot {
            project_id: Uuid::from_u128(1),
            revision_id: Uuid::from_u128(2),
            tree_sha256,
            source_commit_oid: None,
            entries,
        },
        launch: ResolvedLaunch {
            image: "registry.example/ansible".to_string(),
            image_digest: format!("sha256:{}", "0".repeat(64)),
            workdir: ".".to_string(),
            playbook_paths: vec!["site.yml".to_string()],
            inventory: ResolvedInventory::Native {
                sources: vec!["inventory.yml".to_string()],
            },
            connection: None,
            targets: Vec::new(),
            argv: Vec::new(),
            extra_vars: json!({}),
            limit: None,
            env: BTreeMap::new(),
            secrets: BTreeMap::new(),
            timeout_seconds: 60,
        },
    }
}

#[allow(
    clippy::expect_used,
    reason = "test-only fault-injecting runner running in a detached tokio task; a socket failure here has no caller to propagate to, and the test awaits the JoinHandle, so a panic surfaces as a test failure rather than a hang"
)]
async fn read_request(stream: &mut TcpStream) -> String {
    let mut bytes = Vec::new();
    let mut buffer = [0_u8; 4096];
    loop {
        let count = stream.read(&mut buffer).await.expect("read request");
        assert!(count > 0, "client closed before sending a complete request");
        bytes.extend_from_slice(&buffer[..count]);
        if let Some(header_end) = bytes.windows(4).position(|window| window == b"\r\n\r\n") {
            let headers = String::from_utf8_lossy(&bytes[..header_end]);
            let content_length = headers
                .lines()
                .find_map(|line| {
                    let (name, value) = line.split_once(':')?;
                    name.eq_ignore_ascii_case("content-length")
                        .then(|| value.trim().parse::<usize>().expect("content length"))
                })
                .unwrap_or(0);
            if bytes.len() >= header_end + 4 + content_length {
                return String::from_utf8(bytes).expect("HTTP request is UTF-8");
            }
        }
    }
}

#[allow(
    clippy::expect_used,
    reason = "test-only fault-injecting runner running in a detached tokio task; a socket failure here has no caller to propagate to, and the test awaits the JoinHandle, so a panic surfaces as a test failure rather than a hang"
)]
async fn serve_fault_injecting_runner(
    listener: TcpListener,
    accepted_executions: Arc<AtomicUsize>,
    run_group_id: Uuid,
    dispatch_id: Uuid,
) {
    let (mut first, _) = listener.accept().await.expect("accept dispatch");
    let request = read_request(&mut first).await;
    assert!(request.starts_with("POST /jobs HTTP/1.1"));
    accepted_executions.fetch_add(1, Ordering::SeqCst);
    // The runner accepted and started the execution, but the connection dies
    // before any HTTP response reaches the API.
    drop(first);

    let (mut lookup, _) = listener.accept().await.expect("accept receipt lookup");
    let request = read_request(&mut lookup).await;
    assert!(request.starts_with(&format!("GET /dispatches/{dispatch_id} HTTP/1.1")));
    let body = json!({
        "dispatch_id": dispatch_id,
        "run_group_id": run_group_id,
        "dispatch_attempt": 1,
        "status": "running",
        "rc": null
    })
    .to_string();
    let response = format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{body}",
        body.len()
    );
    lookup
        .write_all(response.as_bytes())
        .await
        .expect("write receipt lookup response");
}

#[tokio::test]
async fn accepted_job_with_lost_response_is_reconciled_without_second_execution() {
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind fake runner");
    let address = listener.local_addr().expect("fake runner address");
    let accepted_executions = Arc::new(AtomicUsize::new(0));
    let run_group_id = Uuid::from_u128(1);
    let dispatch_id = Uuid::from_u128(0x10);
    let server = tokio::spawn(serve_fault_injecting_runner(
        listener,
        Arc::clone(&accepted_executions),
        run_group_id,
        dispatch_id,
    ));

    let client = AnsibleRunnerClient::new(
        format!("http://{address}"),
        "test-control-secret".to_string(),
        Duration::from_secs(2),
    )
    .expect("runner client");
    let dispatch = client
        .dispatch_job(&sample_job(run_group_id, dispatch_id))
        .await;

    assert!(
        matches!(&dispatch, AnsibleDispatchOutcome::Accepted(_)),
        "lost response must reconcile the accepted execution: {dispatch:?}"
    );
    server.await.expect("fake runner task");
    assert_eq!(
        accepted_executions.load(Ordering::SeqCst),
        1,
        "the API must never start a second execution after runner acceptance"
    );
}

/// Seed a native zero-host dispatch and its active group callback token.
async fn seed_running_group_with_group_callback_token(
    db: &sqlx::PgPool,
    lease_owner: &str,
) -> Result<(Uuid, Uuid, Uuid, Uuid, Uuid, String), Box<dyn std::error::Error + Send + Sync>> {
    let suffix = unique_suffix();
    let project_id = Uuid::now_v7();
    let revision_id = Uuid::now_v7();
    let environment_id = Uuid::now_v7();
    let template_id = Uuid::now_v7();
    let dispatch_id = Uuid::now_v7();
    let entries = vec![
        SnapshotEntry {
            path: "inventory.yml".to_string(),
            content: SnapshotContent::File {
                bytes: b"all:\n  hosts: {}\n".to_vec(),
                executable: false,
            },
        },
        SnapshotEntry {
            path: "site.yml".to_string(),
            content: SnapshotContent::File {
                bytes: b"---\n- hosts: all\n  tasks: []\n".to_vec(),
                executable: false,
            },
        },
    ];
    let digest = snapshot_tree_sha256(&entries)?;
    let inventory = json!({"kind": "native", "sources": ["inventory.yml"], "ssh_record_id": null});
    let options = json!({"argv": [], "extra_vars": {}, "limit": null, "env": {}, "secret_refs": {}, "timeout_seconds": 60});
    sqlx::query("INSERT INTO playbook_project (id, name, source) VALUES ($1, $2, $3)")
        .bind(project_id)
        .bind(format!("completion-project-{suffix}"))
        .bind(json!({"kind": "editable"}))
        .execute(db)
        .await?;
    sqlx::query(
        r#"
        INSERT INTO playbook_project_revision (revision_id, project_id, tree_sha256, entries)
        VALUES ($1, $2, $3, $4)
        "#,
    )
    .bind(revision_id)
    .bind(project_id)
    .bind(&digest)
    .bind(serde_json::to_value(&entries)?)
    .execute(db)
    .await?;
    sqlx::query("UPDATE playbook_project SET current_revision_id = $2 WHERE id = $1")
        .bind(project_id)
        .bind(revision_id)
        .execute(db)
        .await?;
    sqlx::query("INSERT INTO playbook_execution_environment (id, name, image) VALUES ($1, $2, $3)")
        .bind(environment_id)
        .bind(format!("completion-ee-{suffix}"))
        .bind("registry.example/ansible")
        .execute(db)
        .await?;
    sqlx::query(r#"
        INSERT INTO playbook_job_template
            (id, name, project_id, execution_environment_id, workdir, playbook_paths, revision_selection, inventory, options)
        VALUES ($1, $2, $3, $4, '.', ARRAY['site.yml'], $5, $6, $7)
    "#)
    .bind(template_id)
    .bind(format!("completion-template-{suffix}"))
    .bind(project_id)
    .bind(environment_id)
    .bind(json!({"kind": "fixed", "revision_id": revision_id}))
    .bind(&inventory)
    .bind(&options)
    .execute(db)
    .await?;

    let group_id = Uuid::now_v7();
    sqlx::query(
        r#"
        INSERT INTO playbook_run_group (
            id, template_id, launch_spec, trigger_kind, status, total_runs,
            dispatch_id, dispatch_attempt, lease_owner, leased_at, lease_expires_at
        )
        VALUES ($1, $2, $3, 'manual', 'running', 0, $4, 1, $5, now(), now() + interval '1 hour')
        "#,
    )
    .bind(group_id)
    .bind(template_id)
    .bind(json!({
        "template_id": template_id, "project_id": project_id, "revision_id": revision_id,
        "tree_sha256": digest, "execution_environment_id": environment_id,
        "image": "registry.example/ansible", "image_digest": format!("sha256:{}", "0".repeat(64)),
        "workdir": ".", "playbook_paths": ["site.yml"], "inventory": inventory,
        "options": options, "targets": []
    }))
    .bind(dispatch_id)
    .bind(lease_owner)
    .execute(db)
    .await?;

    // Group callback token, minted the way `PlaybookService` does: the raw
    // value is `pjt_<token_id>_<secret>` and only its SHA-256 hex is stored.
    let token_id = Uuid::now_v7();
    let secret = format!("{}{}", Uuid::now_v7().simple(), Uuid::now_v7().simple());
    let raw_token = format!("pjt_{token_id}_{secret}");
    let token_hash = hex::encode(Sha256::digest(raw_token.as_bytes()));
    let token_prefix = format!("pjt_{}", &secret[..8]);
    sqlx::query(
        r#"
        INSERT INTO playbook_run_group_callback_token (
            id, run_group_id, token_hash, token_prefix, status, expires_at
        )
        VALUES ($1, $2, $3, $4, 'active', now() + interval '1 hour')
        "#,
    )
    .bind(token_id)
    .bind(group_id)
    .bind(token_hash)
    .bind(token_prefix)
    .execute(db)
    .await?;

    Ok((
        group_id,
        dispatch_id,
        template_id,
        project_id,
        environment_id,
        raw_token,
    ))
}

async fn cleanup_seeded_group(
    db: &sqlx::PgPool,
    group_id: Uuid,
    template_id: Uuid,
    project_id: Uuid,
    environment_id: Uuid,
) -> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    sqlx::query("DELETE FROM playbook_run_group WHERE id = $1")
        .bind(group_id)
        .execute(db)
        .await?;
    sqlx::query("DELETE FROM playbook_job_template WHERE id = $1")
        .bind(template_id)
        .execute(db)
        .await?;
    sqlx::query("UPDATE playbook_project SET current_revision_id = NULL WHERE id = $1")
        .bind(project_id)
        .execute(db)
        .await?;
    sqlx::query("DELETE FROM playbook_project WHERE id = $1")
        .bind(project_id)
        .execute(db)
        .await?;
    sqlx::query("DELETE FROM playbook_execution_environment WHERE id = $1")
        .bind(environment_id)
        .execute(db)
        .await?;
    Ok(())
}

/// A native zero-host group finishes with the supervisor's authoritative status
/// and seals the final durable console prefix.
#[tokio::test]
#[ignore = "requires PostgreSQL and Redis with PIPING_DATABASE__URL"]
async fn native_completion_seals_console_and_records_group_status()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let state = build_test_app_state().await?;
    let app = piping_backend::app::build_router(state);
    let db = build_test_db_pool().await?;

    let lease_owner = format!("worker-test-{}", unique_suffix());
    let (group_id, dispatch_id, template_id, project_id, environment_id, token) =
        seed_running_group_with_group_callback_token(&db, &lease_owner).await?;

    let body = json!({
        "dispatch_id": dispatch_id,
        "dispatch_attempt": 1,
        "lease_owner": lease_owner,
        "console_next_sequence": 0,
        "group_status": "failed",
        "exit_code": 1,
        "error_message": "playbook failed",
        "runs": [],
    })
    .to_string();
    let uri = format!("/api/v1/playbooks/run-groups/{group_id}/completion-batch");
    let (status, response) = request_with_auth(&app, "POST", &uri, Some(&body), None, Some(&token))
        .await
        .expect("completion batch request");
    assert_eq!(
        status,
        StatusCode::OK,
        "completion batch rejected: {}",
        String::from_utf8_lossy(&response)
    );

    let (status, final_sequence): (String, Option<i64>) = sqlx::query_as(
        "SELECT status, console_final_sequence FROM playbook_run_group WHERE id = $1",
    )
    .bind(group_id)
    .fetch_one(&db)
    .await?;
    assert_eq!(status, "failed", "empty runs must not imply success");
    assert_eq!(final_sequence, Some(0));

    cleanup_seeded_group(&db, group_id, template_id, project_id, environment_id).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis"]
async fn scheduled_service_principal_dispatches_native_job_and_accepts_callback()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    use piping_backend::contexts::playbooks::domain::InventorySelection;
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};

    let runner = TcpListener::bind("127.0.0.1:0").await?;
    let runner_address = runner.local_addr()?;
    let harness = isolated_app::harness_with("pip756_dispatch", 8, |settings| {
        settings.server.bind = "127.0.0.1:0".into();
        settings.ansible_runner.base_url = format!("http://{runner_address}");
        settings.ansible_runner.shared_secret = "inert-test-runner-key".into();
        settings.playbook_runtime.self_callback_base_url = "http://127.0.0.1:1".into();
        settings.playbook_runtime.run_poll_interval_ms = 100;
        settings.license.base_url.clear();
    })
    .await?;
    let pool = &harness.state.db_pool;
    let workspace = project_workspace::seed_workspace(
        pool,
        InventorySelection::Native {
            sources: vec!["inventory.yml".into()],
            ssh_record_id: None,
        },
    )
    .await?;
    let principal = Uuid::now_v7();
    let schedule = Uuid::now_v7();
    let group = Uuid::now_v7();
    let scheduled_for = chrono::Utc::now();
    sqlx::query(
        "INSERT INTO service_principal (id, name, slug, kind) VALUES ($1, $2, $2, 'playbook')",
    )
    .bind(principal)
    .bind(format!("dispatch-{principal}"))
    .execute(pool)
    .await?;
    sqlx::query("INSERT INTO rbac_policy (name, effect, actions, resource_types, subjects, resources) VALUES ($1, 'allow', $2, $3, $4, $5)")
        .bind(format!("dispatch-{principal}"))
        .bind(json!([Action::Execute, Action::ExecuteNative]))
        .bind(json!([ResourceType::PlaybookJobTemplate]))
        .bind(json!([format!("service_principal:{principal}")]))
        .bind(json!([workspace.template.id]))
        .execute(pool)
        .await?;
    sqlx::query("INSERT INTO playbook_schedule (id, template_id, targets, service_principal_id, name, cron_expression, enabled) VALUES ($1, $2, $3, $4, $5, '* * * * *', false)")
        .bind(schedule)
        .bind(workspace.template.id)
        .bind(serde_json::to_value(&workspace.template.inventory)?)
        .bind(principal)
        .bind(format!("dispatch-{schedule}"))
        .execute(pool)
        .await?;
    sqlx::query("INSERT INTO playbook_schedule_occurrence (schedule_id, scheduled_for, fired_at, created_at, updated_at) VALUES ($1, $2, $2, now(), now())")
        .bind(schedule)
        .bind(scheduled_for)
        .execute(pool)
        .await?;
    sqlx::query("INSERT INTO playbook_run_group (id, template_id, launch_spec, service_principal_id, trigger_kind, schedule_id, scheduled_for, status, total_runs) VALUES ($1, $2, $3, $4, 'schedule', $5, $6, 'queued', 0)")
        .bind(group)
        .bind(workspace.template.id)
        .bind(serde_json::to_value(workspace.launch_spec(vec![]))?)
        .bind(principal)
        .bind(schedule)
        .bind(scheduled_for)
        .execute(pool)
        .await?;

    let (stop, shutdown) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(piping_backend::app::serve(harness.state.clone(), async {
        let _ = shutdown.await;
    }));
    let (mut connection, _) =
        tokio::time::timeout(Duration::from_secs(15), runner.accept()).await??;
    let request =
        tokio::time::timeout(Duration::from_secs(5), read_request(&mut connection)).await?;
    assert!(request.starts_with("POST /jobs HTTP/1.1"));
    let (_, body) = request
        .split_once("\r\n\r\n")
        .ok_or("missing request body")?;
    let job: AnsibleJobRequest = serde_json::from_str(body)?;
    assert_eq!(job.protocol_version, RUNNER_CONTRACT_VERSION);
    assert_eq!(job.run_group_id, group);
    assert_eq!(job.dispatch_attempt, 1);
    assert_eq!(job.project.project_id, workspace.project.id);
    assert!(matches!(
        job.launch.inventory,
        ResolvedInventory::Native { .. }
    ));
    let (persisted_principal, persisted_dispatch, persisted_attempt, persisted_owner): (Option<Uuid>, Option<Uuid>, i32, Option<String>) =
        sqlx::query_as("SELECT service_principal_id, dispatch_id, dispatch_attempt, lease_owner FROM playbook_run_group WHERE id = $1")
            .bind(group).fetch_one(pool).await?;
    assert_eq!(persisted_principal, Some(principal));
    assert_eq!(persisted_dispatch, Some(job.dispatch_id));
    assert_eq!(persisted_attempt, job.dispatch_attempt);
    assert_eq!(persisted_owner.as_deref(), Some(job.lease_owner.as_str()));
    let receipt = json!({"dispatch_id": job.dispatch_id, "run_group_id": group, "dispatch_attempt": job.dispatch_attempt}).to_string();
    let response = format!(
        "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{receipt}",
        receipt.len()
    );
    connection.write_all(response.as_bytes()).await?;
    drop(connection);
    tokio::time::timeout(Duration::from_secs(5), async {
        let mut tick = tokio::time::interval(Duration::from_millis(50));
        loop {
            tick.tick().await;
            let running: bool = sqlx::query_scalar(
                "SELECT EXISTS(SELECT 1 FROM playbook_run_group WHERE id=$1 \
                 AND dispatch_id=$2 AND dispatch_attempt=$3 AND status='running')",
            )
            .bind(group)
            .bind(job.dispatch_id)
            .bind(job.dispatch_attempt)
            .fetch_one(pool)
            .await?;
            if running {
                return Ok::<_, sqlx::Error>(());
            }
        }
    })
    .await
    .map_err(|_| "the worker did not persist the accepted dispatch")??;

    let uri = format!("/api/v1/playbooks/run-groups/{group}/console/batch");
    let batch = json!({"dispatch_id": job.dispatch_id, "dispatch_attempt": job.dispatch_attempt,
        "chunks": [{"sequence": 0, "stream": "stdout", "bytes": [111, 107]}]})
    .to_string();
    let (status, _) = request_with_auth(
        &harness.app,
        "POST",
        &uri,
        Some(&batch),
        None,
        Some(&job.callbacks.group_token),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let bytes: Vec<u8> = sqlx::query_scalar(
        "SELECT bytes FROM playbook_run_console_chunk WHERE run_group_id = $1 AND sequence = 0",
    )
    .bind(group)
    .fetch_one(pool)
    .await?;
    assert_eq!(bytes, b"ok");
    sqlx::query(
        "UPDATE playbook_run_group_callback_token SET status = 'revoked' WHERE run_group_id = $1",
    )
    .bind(group)
    .execute(pool)
    .await?;
    let second = json!({"dispatch_id": job.dispatch_id, "dispatch_attempt": job.dispatch_attempt,
        "chunks": [{"sequence": 1, "stream": "stdout", "bytes": [110, 111]}]})
    .to_string();
    let (status, _) = request_with_auth(
        &harness.app,
        "POST",
        &uri,
        Some(&second),
        None,
        Some(&job.callbacks.group_token),
    )
    .await?;
    assert_eq!(status, StatusCode::UNAUTHORIZED);
    let count: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM playbook_run_console_chunk WHERE run_group_id = $1",
    )
    .bind(group)
    .fetch_one(pool)
    .await?;
    assert_eq!(count, 1);
    let _ = stop.send(());
    tokio::time::timeout(Duration::from_secs(15), server).await???;
    isolated_app::shutdown(harness).await?;
    Ok(())
}

/// The real credential resolver needs a bound inventory endpoint and a stored key.
async fn seed_bound_ssh_endpoint(
    pool: &sqlx::PgPool,
    target_id: Uuid,
    address: &str,
) -> Result<Uuid, Box<dyn std::error::Error + Send + Sync>> {
    let secret_id = Uuid::now_v7();
    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL piping.inventory_origin='native'")
        .execute(&mut *tx)
        .await?;
    let ip_id = Uuid::now_v7();
    let interface_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO ipam_ipaddress (id, custom_field_data, address, status, dns_name, description, comments) \
         VALUES ($1, '{}', $2::inet, 'active', '', '', '')",
    )
    .bind(ip_id)
    .bind(address)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO dcim_interface (id, custom_field_data, device_id, name, _name, label, description, type, enabled, mgmt_only, mark_connected) \
         VALUES ($1, '{}', $2, 'ssh', 'ssh', '', '', 'virtual', true, false, false)",
    )
    .bind(interface_id)
    .bind(target_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "UPDATE ipam_ipaddress SET assigned_object_id = $2, assigned_object_type_id = \
         (SELECT id FROM inventory_content_type WHERE app_label = 'dcim' AND model = 'interface') \
         WHERE id = $1",
    )
    .bind(ip_id)
    .bind(interface_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query("UPDATE dcim_device SET primary_ip4_id = $2 WHERE id = $1")
        .bind(target_id)
        .bind(ip_id)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    let record_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO connconf_record (id, name, description, protocol, base_record_id, enabled, params) \
         VALUES ($1, $2, '', 'ssh', NULL, true, $3)",
    )
    .bind(record_id)
    .bind(format!("pip802-worker-{record_id}"))
    .bind(json!({
        "host": address,
        "port": 65022,
        "credentials": {
            "username": "ops",
            "private_key": secret_id.to_string(),
        },
    }))
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO connconf_assignment (id, record_id, scope_type, scope_id, enabled) \
         VALUES ($1, $2, 'device', $3, true)",
    )
    .bind(Uuid::now_v7())
    .bind(record_id)
    .bind(target_id)
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO secrets_variable (id, key, is_masked, is_protected, kind, description, retire_with_field_usage) \
         VALUES ($1, $2, true, false, 'field', '', false)",
    )
    .bind(secret_id)
    .bind(format!("pip802-worker-{secret_id}"))
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO secret_usage_binding (consumer_type, consumer_id, field_key, owner_scope_type, owner_scope_id, secret_id) \
         VALUES ('connection_config:record', $1, 'credentials.private_key', 'connection_config', $1, $2)",
    )
    .bind(record_id)
    .bind(secret_id)
    .execute(pool)
    .await?;
    Ok(secret_id)
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis"]
async fn worker_refuses_revoked_target_read_then_dispatches_one_off_after_restore()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    use piping_backend::contexts::playbooks::domain::{
        InventorySelection, LaunchInventory, LaunchSpec, PlaybookRunTriggerKind, ResolvedTarget,
    };
    use piping_backend::contexts::playbooks::infrastructure::persistence::{
        CreateRunGroupRecord, PlaybookRepository, SqlxPlaybookRepository,
    };
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};
    use piping_inventory_domain::secrets::application::SecretStore;

    let runner = TcpListener::bind("127.0.0.1:0").await?;
    let runner_address = runner.local_addr()?;
    let harness = isolated_app::harness_with("pip802_worker_target_read", 9, |settings| {
        settings.server.bind = "127.0.0.1:0".into();
        settings.ansible_runner.base_url = format!("http://{runner_address}");
        settings.ansible_runner.shared_secret = "pip802-worker-control".into();
        settings.ansible_runner.request_timeout_ms = 2_000;
        settings.playbook_runtime.self_callback_base_url = "http://127.0.0.1:1".into();
        settings.playbook_runtime.run_poll_interval_ms = 100;
        settings.license.base_url.clear();
    })
    .await?;
    let pool = &harness.state.db_pool;
    let repository = SqlxPlaybookRepository::new(pool.clone());
    let workspace = project_workspace::seed_workspace(
        pool,
        InventorySelection::Native {
            sources: vec!["inventory.yml".into()],
            ssh_record_id: None,
        },
    )
    .await?;
    let (target_id, target_name) = common::seed_device(pool, "pip802-worker-target").await?;
    let secret_id = seed_bound_ssh_endpoint(pool, target_id, "203.0.113.77").await?;
    harness
        .state
        .services
        .secret_store
        .set_secret(secret_id, "synthetic-pip802-private-key")
        .await?;

    let user_id = Uuid::now_v7();
    let username = format!("pip802-worker-{}", unique_suffix());
    sqlx::query(
        "INSERT INTO identity_user (id, username, email, status, auth_source) \
         VALUES ($1, $2, $3, 'active', 'local')",
    )
    .bind(user_id)
    .bind(&username)
    .bind(format!("{username}@test.local"))
    .execute(pool)
    .await?;
    let subject = json!([format!("user:{user_id}")]);
    let target_resource = format!("connection_target:{target_id}");
    let read_policy = format!("{username}-target-read");
    for (leg, actions, resource_type, resource) in [
        (
            "project",
            vec![Action::Read, Action::ExecuteNative],
            ResourceType::PlaybookProject,
            workspace.project.id.to_string(),
        ),
        (
            "revision",
            vec![Action::Read],
            ResourceType::PlaybookProjectRevision,
            workspace.revision.revision_id.to_string(),
        ),
        (
            "environment",
            vec![Action::Read],
            ResourceType::PlaybookExecutionEnvironment,
            workspace.execution_environment.id.to_string(),
        ),
        (
            "target-delegation",
            vec![Action::Connect, Action::DelegateCredentials],
            ResourceType::ConnectionTarget,
            target_resource.clone(),
        ),
        (
            "target-read",
            vec![Action::Read],
            ResourceType::ConnectionTarget,
            target_resource,
        ),
    ] {
        sqlx::query(
            "INSERT INTO rbac_policy (name, effect, actions, resource_types, subjects, resources) \
             VALUES ($1, 'allow', $2, $3, $4, $5)",
        )
        .bind(format!("{username}-{leg}"))
        .bind(json!(actions))
        .bind(json!([resource_type]))
        .bind(&subject)
        .bind(json!([resource]))
        .execute(pool)
        .await?;
    }

    let mut spec = workspace.launch_spec(vec![ResolvedTarget {
        hostname: target_name,
        target_id: Some(target_id),
        source_id: Some(target_id),
    }]);
    spec.template_id = None;
    spec.inventory = LaunchInventory::Managed {
        target_set_id: None,
    };
    repository
        .delete_job_template(workspace.template.id)
        .await?;
    let enqueue = |launch_spec: LaunchSpec| CreateRunGroupRecord {
        launch_spec,
        schedule_id: None,
        scheduled_for: None,
        trigger_kind: PlaybookRunTriggerKind::Manual,
        requested_by_user_id: Some(user_id),
        requested_by_api_token_id: None,
        service_principal_id: None,
        metadata: json!({}),
        secret_env_authorization: None,
        ssh_record_contexts: Vec::new(),
    };
    let refused = repository.create_run_group(enqueue(spec.clone())).await?;
    assert_eq!(
        refused.runs.len(),
        1,
        "the refused launch must have one child run"
    );
    let refused_group = refused.run_group.id;
    let refused_run = refused.runs[0].id;
    let set_target_read = |enabled| {
        let mut redis = harness.state.redis.clone();
        let read_policy = &read_policy;
        async move {
            let updated = sqlx::query("UPDATE rbac_policy SET enabled = $2 WHERE name = $1")
                .bind(read_policy)
                .bind(enabled)
                .execute(pool)
                .await?;
            assert_eq!(updated.rows_affected(), 1);
            let _: i64 = redis::cmd("INCR")
                .arg("access_control:policies:version")
                .query_async(&mut redis)
                .await?;
            Ok::<_, Box<dyn std::error::Error + Send + Sync>>(())
        }
    };
    set_target_read(false).await?;

    let (stop, shutdown) = tokio::sync::oneshot::channel::<()>();
    let server = tokio::spawn(piping_backend::app::serve(harness.state.clone(), async {
        let _ = shutdown.await;
    }));
    let progressed = tokio::time::timeout(Duration::from_secs(20), async {
        let mut tick = tokio::time::interval(Duration::from_millis(50));
        loop {
            tick.tick().await;
            let status: String =
                sqlx::query_scalar("SELECT status FROM playbook_run_group WHERE id = $1")
                    .bind(refused_group)
                    .fetch_one(pool)
                    .await?;
            if status != "queued" && status != "leased" {
                return Ok::<_, sqlx::Error>(());
            }
        }
    })
    .await;
    // A refused dispatch never opens a runner connection. If one arrives, read
    // and drop it so the worker's own client fails instead of holding shutdown.
    let refused_reached_runner =
        match tokio::time::timeout(Duration::from_millis(500), runner.accept()).await {
            Ok(Ok((mut connection, _))) => {
                let _ = tokio::time::timeout(Duration::from_secs(5), read_request(&mut connection))
                    .await;
                true
            }
            _ => false,
        };
    let (refused_status, refused_dispatch, refused_attempt, refused_owner, refused_finished) =
        sqlx::query_as::<_, (String, Option<Uuid>, i32, Option<String>, bool)>(
            "SELECT status, dispatch_id, dispatch_attempt, lease_owner, finished_at IS NOT NULL \
         FROM playbook_run_group WHERE id = $1",
        )
        .bind(refused_group)
        .fetch_one(pool)
        .await?;
    let uri = format!("/api/v1/playbooks/run-groups/{refused_group}");
    let (status, body) =
        common::request(&harness.app, "GET", &uri, None, Some(&harness.cookie)).await?;
    assert_eq!(status, StatusCode::OK);
    let refusal_detail: serde_json::Value = serde_json::from_slice(&body)?;
    let (refused_run_status, refused_run_error): (String, Option<String>) =
        sqlx::query_as("SELECT status, error_message FROM playbook_run WHERE id = $1")
            .bind(refused_run)
            .fetch_one(pool)
            .await?;

    set_target_read(true).await?;

    let admitted = repository.create_run_group(enqueue(spec)).await?;
    assert_eq!(
        admitted.runs.len(),
        1,
        "the admitted launch must have one child run"
    );
    let admitted_group = admitted.run_group.id;
    let admitted_run = admitted.runs[0].id;
    assert_eq!(admitted.runs[0].target_id, Some(target_id));

    let mut dispatched = None;
    if let Ok(Ok((mut connection, _))) =
        tokio::time::timeout(Duration::from_secs(20), runner.accept()).await
    {
        let request =
            tokio::time::timeout(Duration::from_secs(10), read_request(&mut connection)).await?;
        assert!(request.starts_with("POST /jobs HTTP/1.1"));
        let (_, body) = request
            .split_once("\r\n\r\n")
            .ok_or("mock runner request has no body")?;
        let job: AnsibleJobRequest = serde_json::from_str(body)?;
        let receipt = json!({
            "dispatch_id": job.dispatch_id,
            "run_group_id": admitted_group,
            "dispatch_attempt": job.dispatch_attempt,
        })
        .to_string();
        let response = format!(
            "HTTP/1.1 200 OK\r\ncontent-type: application/json\r\ncontent-length: {}\r\nconnection: close\r\n\r\n{receipt}",
            receipt.len()
        );
        connection.write_all(response.as_bytes()).await?;
        dispatched = Some(job);
    }
    let admitted_running = if dispatched.is_some() {
        tokio::time::timeout(Duration::from_secs(10), async {
            let mut tick = tokio::time::interval(Duration::from_millis(50));
            loop {
                tick.tick().await;
                let running: bool = sqlx::query_scalar(
                    "SELECT EXISTS(SELECT 1 FROM playbook_run_group \
                     WHERE id = $1 AND status = 'running' AND dispatch_id IS NOT NULL)",
                )
                .bind(admitted_group)
                .fetch_one(pool)
                .await?;
                if running {
                    return Ok::<_, sqlx::Error>(());
                }
            }
        })
        .await
        .is_ok_and(|result| result.is_ok())
    } else {
        false
    };
    let (admitted_status, admitted_dispatch, admitted_attempt): (String, Option<Uuid>, i32) =
        sqlx::query_as(
            "SELECT status, dispatch_id, dispatch_attempt FROM playbook_run_group WHERE id = $1",
        )
        .bind(admitted_group)
        .fetch_one(pool)
        .await?;
    let (admitted_run_status, admitted_run_error): (String, Option<String>) =
        sqlx::query_as("SELECT status, error_message FROM playbook_run WHERE id = $1")
            .bind(admitted_run)
            .fetch_one(pool)
            .await?;

    let _ = stop.send(());
    tokio::time::timeout(Duration::from_secs(20), server).await???;
    isolated_app::shutdown(harness).await?;

    assert!(
        progressed.is_ok_and(|result| result.is_ok()),
        "the worker never moved the refused group out of queued/leased; observed `{refused_status}`"
    );
    assert!(
        !refused_reached_runner,
        "the worker dispatched to the runner after the target Read check failed"
    );
    assert_eq!(refused_status, "failed");
    assert_eq!((refused_dispatch, refused_attempt), (None, 0));
    assert_eq!(
        refusal_detail["pre_dispatch_refusal"],
        json!("access_denied")
    );
    assert!(refused_owner.is_none() && refused_finished);
    assert_eq!(refused_run_status, "failed");
    let refusal = refused_run_error.unwrap_or_default();
    assert!(
        refusal.contains(&format!(
            "lacks read on connection_target connection_target:{target_id}"
        )),
        "expected the addressed Read refusal, got: {refusal}"
    );

    let Some(job) = dispatched else {
        return Err(format!(
            "the admitted launch never reached the mock runner; group {admitted_group} is \
             {admitted_status} and run {admitted_run} is {admitted_run_status} with \
             {admitted_run_error:?}"
        )
        .into());
    };
    assert!(
        admitted_running,
        "an accepted receipt must mark the admitted group running"
    );
    assert_eq!(job.run_group_id, admitted_group);
    assert_eq!(job.dispatch_attempt, 1);
    assert_eq!(job.project.project_id, workspace.project.id);
    assert_eq!(job.project.revision_id, workspace.revision.revision_id);
    assert_eq!(
        job.launch.targets.len(),
        1,
        "the one-off dispatch must carry exactly the selected target"
    );
    assert_eq!(job.launch.targets[0].run_id, Some(admitted_run));
    assert_eq!(job.launch.targets[0].target_id, Some(target_id));
    assert_eq!(job.launch.targets[0].source_id, Some(target_id));
    assert_eq!(
        job.callbacks.run_tokens.len(),
        1,
        "one dispatch token per child run"
    );
    assert!(job.callbacks.run_tokens.contains_key(&admitted_run));
    assert!(matches!(
        &job.launch.inventory,
        ResolvedInventory::Managed { .. }
    ));
    assert_eq!(admitted_status, "running");
    assert_eq!(admitted_dispatch, Some(job.dispatch_id));
    assert_eq!(admitted_attempt, 1);
    assert_eq!(admitted_run_status, "running");
    Ok(())
}

/// The group surface and the addressed Run/event surface carry separate
/// authority: group Read lists both child runs of a dispatched group, while
/// `GET /runs/{id}` and `GET /runs/{id}/events` need Read on that exact run.
///
/// A refused addressed read returns the denial envelope. It does not fall back
/// to the operator's group grant or to the template/project grants, so knowing
/// the sibling run id from the group response is not enough.
///
/// The seeded group is an accepted partial execution: it carries the dispatch
/// identity the worker persists before the runner receipt. The pre-dispatch
/// refusal receipt has the opposite persisted shape (`dispatch_id` NULL,
/// `dispatch_attempt` 0, the addressed Read refusal in `error_message`),
/// asserted by `worker_refuses_revoked_target_read_then_dispatches_one_off_after_restore`.
#[tokio::test]
#[ignore = "requires isolated PostgreSQL and Redis"]
async fn addressed_run_and_events_read_requires_read_on_that_exact_run()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    use piping_backend::contexts::playbooks::domain::{InventorySelection, ResolvedTarget};
    use piping_inventory_domain::access_control::domain::{Action, ResourceType};

    const SUCCEEDED_EVENT: &str = "play recap: ok=3 changed=1";
    const FAILED_EVENT: &str = "task install failed on target";
    let finished_at = chrono::Utc::now();

    let harness = isolated_app::harness_with("pip806_run_result", 10, |settings| {
        settings.server.bind = "127.0.0.1:0".into();
        settings.playbook_runtime.self_callback_base_url = "http://127.0.0.1:1".into();
        settings.license.base_url.clear();
    })
    .await?;
    let pool = &harness.state.db_pool;

    let target_set_id = Uuid::now_v7();
    sqlx::query("INSERT INTO playbook_target_set (id, name, mode) VALUES ($1, $2, 'static')")
        .bind(target_set_id)
        .bind(format!("pip806-targets-{}", unique_suffix()))
        .execute(pool)
        .await?;
    let workspace =
        project_workspace::seed_workspace(pool, InventorySelection::Managed { target_set_id })
            .await?;
    let (succeeded_target, succeeded_host) = common::seed_device(pool, "pip806-succeeded").await?;
    let (failed_target, failed_host) = common::seed_device(pool, "pip806-failed").await?;

    let launch_spec = workspace.launch_spec(vec![
        ResolvedTarget {
            hostname: succeeded_host.clone(),
            target_id: Some(succeeded_target),
            source_id: Some(succeeded_target),
        },
        ResolvedTarget {
            hostname: failed_host.clone(),
            target_id: Some(failed_target),
            source_id: Some(failed_target),
        },
    ]);
    let group_id = Uuid::now_v7();
    let dispatch_id = Uuid::now_v7();
    let succeeded_run = Uuid::now_v7();
    let failed_run = Uuid::now_v7();

    sqlx::query(
        r#"
        INSERT INTO playbook_run_group (
            id, template_id, launch_spec, target_set_id, trigger_kind, status, total_runs,
            succeeded_runs, failed_runs, dispatch_id, dispatch_attempt, finished_at
        )
        VALUES ($1, $2, $3, $4, 'manual', 'failed', 2, 1, 1, $5, 1, $6)
        "#,
    )
    .bind(group_id)
    .bind(workspace.template.id)
    .bind(serde_json::to_value(&launch_spec)?)
    .bind(target_set_id)
    .bind(dispatch_id)
    .bind(finished_at)
    .execute(pool)
    .await?;
    sqlx::query(
        r#"
        INSERT INTO playbook_run (
            id, run_group_id, hostname, target_kind, target_id, source_kind, source_id,
            status, started_at, finished_at, exit_code
        )
        VALUES ($1, $2, $3, 'connection_target', $4, 'device', $5, 'succeeded', $6, $6, 0)
        "#,
    )
    .bind(succeeded_run)
    .bind(group_id)
    .bind(&succeeded_host)
    .bind(succeeded_target)
    .bind(succeeded_target)
    .bind(finished_at)
    .execute(pool)
    .await?;
    sqlx::query(
        r#"
        INSERT INTO playbook_run (
            id, run_group_id, hostname, target_kind, target_id, source_kind, source_id,
            status, started_at, finished_at, exit_code, error_message
        )
        VALUES ($1, $2, $3, 'connection_target', $4, 'device', $5, 'failed', $6, $6, 1, $7)
        "#,
    )
    .bind(failed_run)
    .bind(group_id)
    .bind(&failed_host)
    .bind(failed_target)
    .bind(failed_target)
    .bind(finished_at)
    .bind(FAILED_EVENT)
    .execute(pool)
    .await?;
    for (run_id, sequence, message) in [
        (succeeded_run, 1_i64, SUCCEEDED_EVENT),
        (failed_run, 2_i64, FAILED_EVENT),
    ] {
        sqlx::query(
            r#"
            INSERT INTO playbook_run_event (
                id, run_group_id, run_id, event_sequence, event_kind, event_type, message, payload
            )
            VALUES ($1, $2, $3, $4, 'result', 'run_result', $5, '{}'::jsonb)
            "#,
        )
        .bind(Uuid::now_v7())
        .bind(group_id)
        .bind(run_id)
        .bind(sequence)
        .bind(message)
        .execute(pool)
        .await?;
    }

    // Group Read on this exact group plus Read on the succeeded child only.
    let operator = Uuid::now_v7();
    let username = format!("pip806-operator-{}", unique_suffix());
    sqlx::query(
        "INSERT INTO identity_user (id, username, email, status, auth_source) \
         VALUES ($1, $2, $3, 'active', 'local')",
    )
    .bind(operator)
    .bind(&username)
    .bind(format!("{username}@test.local"))
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO auth_user_credential (user_id, password_hash, password_changed_at) \
         SELECT $1, c.password_hash, now() FROM auth_user_credential c \
         JOIN identity_user u ON u.id = c.user_id WHERE u.username = $2",
    )
    .bind(operator)
    .bind(common::TEST_ADMIN_USERNAME)
    .execute(pool)
    .await?;
    let subject = json!([format!("user:{operator}")]);
    for (leg, resource_type, resources) in [
        (
            "group-read",
            ResourceType::PlaybookRunGroup,
            json!([group_id.to_string()]),
        ),
        (
            "granted-run-read",
            ResourceType::PlaybookRun,
            json!([succeeded_run.to_string()]),
        ),
    ] {
        sqlx::query(
            "INSERT INTO rbac_policy (name, effect, actions, resource_types, subjects, resources) \
             VALUES ($1, 'allow', $2, $3, $4, $5)",
        )
        .bind(format!("{username}-{leg}"))
        .bind(json!([Action::Read]))
        .bind(json!([resource_type]))
        .bind(&subject)
        .bind(resources)
        .execute(pool)
        .await?;
    }
    let mut redis = harness.state.redis.clone();
    let _: i64 = redis::cmd("INCR")
        .arg("access_control:policies:version")
        .query_async(&mut redis)
        .await?;
    let cookie = common::login_and_get_cookie(&harness.app, &username, common::TEST_ADMIN_PASSWORD)
        .await
        .ok_or("operator login failed")?;

    // Group Read resolves the exact group and lists both child runs, so the
    // operator knows the sibling run id the addressed read must refuse.
    let (status, body) = request_with_auth(
        &harness.app,
        "GET",
        &format!("/api/v1/playbooks/run-groups/{group_id}"),
        None,
        Some(&cookie),
        None,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::OK,
        "group read refused: {}",
        String::from_utf8_lossy(&body)
    );
    let detail: Value = serde_json::from_slice(&body)?;
    assert_eq!(detail["run_group"]["id"], group_id.to_string());
    assert_eq!(detail["run_group"]["status"], "failed");
    assert_eq!(detail["run_group"]["total_runs"], 2);
    assert_eq!(detail["run_group"]["succeeded_runs"], 1);
    assert_eq!(detail["run_group"]["failed_runs"], 1);
    assert_eq!(
        detail["run_group"]["launch_spec"]["inventory"]["kind"],
        "managed"
    );
    assert_eq!(detail["run_group"]["dispatch_id"], dispatch_id.to_string());
    assert_eq!(detail["run_group"]["dispatch_attempt"], 1);
    let runs = detail["runs"]
        .as_array()
        .ok_or("group detail has no runs")?;
    assert_eq!(runs.len(), 2);
    for (run_id, expected_status, expected_host) in [
        (succeeded_run, "succeeded", succeeded_host.as_str()),
        (failed_run, "failed", failed_host.as_str()),
    ] {
        let run = runs
            .iter()
            .find(|run| run["id"] == run_id.to_string())
            .ok_or("group detail is missing a seeded child run")?;
        assert_eq!(run["run_group_id"], group_id.to_string());
        assert_eq!(run["status"], expected_status);
        assert_eq!(run["hostname"], expected_host);
    }
    let refused_child = runs
        .iter()
        .find(|run| run["id"] == failed_run.to_string())
        .ok_or("group detail does not list the refused child")?;
    assert_eq!(refused_child["exit_code"], 1);
    assert_eq!(refused_child["error_message"], FAILED_EVENT);

    let (status, body) = request_with_auth(
        &harness.app,
        "GET",
        &format!("/api/v1/playbooks/runs/{succeeded_run}"),
        None,
        Some(&cookie),
        None,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::OK,
        "granted addressed run read refused: {}",
        String::from_utf8_lossy(&body)
    );
    let run: Value = serde_json::from_slice(&body)?;
    assert_eq!(run["id"], succeeded_run.to_string());
    assert_eq!(run["run_group_id"], group_id.to_string());
    assert_eq!(run["status"], "succeeded");
    assert_eq!(run["hostname"], succeeded_host);
    assert_eq!(run["exit_code"], 0);
    assert!(run["error_message"].is_null());

    let (status, body) = request_with_auth(
        &harness.app,
        "GET",
        &format!("/api/v1/playbooks/runs/{succeeded_run}/events"),
        None,
        Some(&cookie),
        None,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::OK,
        "granted addressed run events refused: {}",
        String::from_utf8_lossy(&body)
    );
    let events: Value = serde_json::from_slice(&body)?;
    assert_eq!(events["total"], 1);
    let items = events["items"]
        .as_array()
        .ok_or("events page has no items")?;
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["run_id"], succeeded_run.to_string());
    assert_eq!(items[0]["message"], SUCCEEDED_EVENT);
    assert!(
        items
            .iter()
            .all(|event| event["run_id"] != failed_run.to_string()),
        "the granted run's event page must not carry the sibling run's event"
    );

    for uri in [
        format!("/api/v1/playbooks/runs/{failed_run}"),
        format!("/api/v1/playbooks/runs/{failed_run}/events"),
    ] {
        let (status, body) =
            request_with_auth(&harness.app, "GET", &uri, None, Some(&cookie), None).await?;
        assert_eq!(
            status,
            StatusCode::FORBIDDEN,
            "{uri} must need Read on that run, not fall back to group Read: {}",
            String::from_utf8_lossy(&body)
        );
        let denial: Value = serde_json::from_slice(&body)?;
        assert_eq!(denial["code"], "403");
        assert_eq!(denial["message"], "Access denied");
        assert!(
            denial.get("id").is_none(),
            "{uri} returned a run payload instead of the denial envelope"
        );
        let text = String::from_utf8_lossy(&body);
        assert!(
            !text.contains(&failed_host),
            "{uri} leaked the refused run's host: {text}"
        );
        assert!(
            !text.contains(FAILED_EVENT),
            "{uri} leaked the refused run's event: {text}"
        );
    }

    sqlx::query("DELETE FROM playbook_run_group WHERE id = $1")
        .bind(group_id)
        .execute(pool)
        .await?;
    sqlx::query("DELETE FROM identity_user WHERE id = $1")
        .bind(operator)
        .execute(pool)
        .await?;
    workspace.cleanup(pool).await?;
    sqlx::query("DELETE FROM playbook_target_set WHERE id = $1")
        .bind(target_set_id)
        .execute(pool)
        .await?;
    isolated_app::shutdown(harness).await?;
    Ok(())
}
