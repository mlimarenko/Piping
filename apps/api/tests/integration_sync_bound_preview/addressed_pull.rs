use std::collections::HashMap;
use std::panic::AssertUnwindSafe;
use std::sync::Arc;
use std::time::Duration;

use axum::http::StatusCode;
use futures_util::FutureExt;
use futures_util::future::BoxFuture;
use piping_backend::api::sync_helpers::build_inventory_pull_runner;
use piping_inventory_domain::access_control::domain::{
    Action, ResourceType, SYNC_DOMAIN_CONDITION_KEY,
};
use piping_inventory_domain::errors::AppError;
use piping_inventory_domain::secrets::application::consumer_type::SYNC_PROVIDER_OWNER_SCOPE_TYPE;
use piping_inventory_domain::secrets::application::{
    ApplySecretFieldIntentInput, SecretFieldIntent, SecretFieldIntentService,
};
use piping_inventory_domain::secrets::infrastructure::SqlxSecretRepository;
use piping_inventory_domain::shared::request_context::{RequestAuth, RequestContext};
use piping_sync::application::InventoryPullRunner;
use piping_sync::domain::{
    Provider, SYNC_PROVIDER_CONSUMER_TYPE, SYNC_PROVIDER_FIELD_KEY_API_TOKEN, SyncJob, SyncStatus,
};
use piping_sync::infrastructure::persistence::ProviderRepository;
use serde_json::{Value, json};
use sqlx::{Connection, PgConnection};
use uuid::Uuid;

use super::{
    PveSource, TestResult, bind_pve_vm, common, create_pve_source, grant_native_read,
    grant_source_read, isolated_app, policy, pve_qemu_config, pve_qemu_row, pve_rule, reader,
};

async fn assert_grants(
    h: &isolated_app::Harness,
    request: &RequestContext,
    source: Uuid,
    other: Uuid,
    vm: Uuid,
    source_read: bool,
) -> TestResult {
    let policies = &h.state.services.policy_evaluation;
    policies
        .ensure_inventory_collection_access(request, Action::Execute)
        .await?;
    for (id, action, allowed) in [
        (source, Action::Read, source_read),
        (source, Action::Execute, true),
        (other, Action::Read, true),
    ] {
        let provider = h
            .state
            .repositories
            .sync_providers
            .get_by_id(id)
            .await?
            .ok_or("missing provider")?;
        let result = policies
            .ensure_access_with_attributes(
                request,
                action,
                ResourceType::Inventory,
                Some(&format!("inventory:source:{id}")),
                Some(HashMap::from([(
                    SYNC_DOMAIN_CONDITION_KEY.to_owned(),
                    json!(provider.domain_id),
                )])),
            )
            .await;
        if allowed {
            result?;
        } else {
            assert!(
                matches!(result, Err(AppError::Forbidden(_))),
                "addressed READ was not denied"
            );
        }
    }
    h.state
        .services
        .principal_authority
        .ensure_mutation_allowed(&request.clone().into(), Action::Update, vm, &json!({}))
        .await?;
    Ok(())
}

async fn credential_revision(
    h: &isolated_app::Harness,
    source: Uuid,
) -> TestResult<(Uuid, String)> {
    let (_, credential) = h
        .state
        .repositories
        .sync_providers
        .read_provider_with_credential(source, SYNC_PROVIDER_FIELD_KEY_API_TOKEN)
        .await?
        .ok_or("missing provider")?;
    let credential = credential.ok_or("missing credential")?;
    Ok((credential.secret_id(), credential.revision().to_string()))
}

async fn bound_rows(
    h: &isolated_app::Harness,
    source: Uuid,
    vm: Uuid,
) -> TestResult<(Value, Value)> {
    Ok(sqlx::query_as(
        "SELECT to_jsonb(v) || jsonb_build_object('xmin', v.xmin::text), \
                to_jsonb(b) || jsonb_build_object('xmin', b.xmin::text) \
         FROM sync_inventory_binding b JOIN virtualization_virtualmachine v ON b.local_id = v.id \
         WHERE b.domain_id = $1 AND b.source_entity = 'pve.qemu-vms' AND b.external_id = '100' AND v.id = $2"
    ).bind(source).bind(vm).fetch_one(&h.state.db_pool).await?)
}

struct BoundPullCase {
    remote: PveSource,
    peer: PveSource,
    source: Uuid,
    other: Uuid,
    provider: Provider,
    wire: String,
    vm: Uuid,
    request: RequestContext,
    credential: (Uuid, String),
    before: (Value, Value),
    read: Uuid,
}

async fn prepare_bound_pull(h: &isolated_app::Harness) -> TestResult<BoundPullCase> {
    piping_inventory_domain::shared::ssrf::set_ssrf_allow_private(true);
    let remote = PveSource::start(
        vec![pve_qemu_row(100, "pve-a", "mapped-100")],
        pve_qemu_config("mapped-100"),
    )
    .await?;
    let peer = PveSource::start(vec![], pve_qemu_config("unused")).await?;
    let source = create_pve_source(h, &remote).await?;
    let other = create_pve_source(h, &peer).await?;
    let provider = h
        .state
        .repositories
        .sync_providers
        .set_enabled(source, true)
        .await?;
    let rule = Uuid::now_v7();
    pve_rule(h, source, rule, 100).await?;
    let wire = format!("{rule}:1");
    let vm = bind_pve_vm(h, source, 48_200, "100").await?;
    let (actor, _) = reader(h, other, true).await?;
    grant_native_read(h, actor, &[vm]).await?;
    policy(
        h,
        actor,
        json!({"effect":"allow","resource_types":["inventory"],"actions":["UPDATE"],
                           "resources":[format!("inventory:{vm}")]}),
    )
    .await?;
    let read = grant_source_read(h, actor, source).await?;
    let request = RequestContext::new(
        Some(actor),
        "session".into(),
        None,
        Uuid::now_v7().to_string(),
        RequestAuth::default(),
    );
    assert_grants(h, &request, source, other, vm, true).await?;
    let credential = credential_revision(h, source).await?;
    let before = bound_rows(h, source, vm).await?;
    assert_ne!(before.0["name"], "mapped-100");
    assert!(before.0["memory"].is_null());
    Ok(BoundPullCase {
        remote,
        peer,
        source,
        other,
        provider,
        wire,
        vm,
        request,
        credential,
        before,
        read,
    })
}

async fn rotate_source_credential(
    h: &isolated_app::Harness,
    source: Uuid,
    value: &str,
) -> TestResult {
    let secrets = Arc::new(SqlxSecretRepository::new(h.state.db_pool.clone()));
    SecretFieldIntentService::new(secrets)
        .apply_intent(ApplySecretFieldIntentInput {
            consumer_type: SYNC_PROVIDER_CONSUMER_TYPE.to_string(),
            consumer_id: source,
            owner_scope_type: SYNC_PROVIDER_OWNER_SCOPE_TYPE.to_string(),
            owner_scope_id: source,
            field_key: SYNC_PROVIDER_FIELD_KEY_API_TOKEN.to_string(),
            intent: SecretFieldIntent::Set,
            value: Some(value.to_owned()),
            secret_id: None,
        })
        .await?;
    Ok(())
}

async fn set_read_grant(h: &isolated_app::Harness, grant: Uuid, enabled: bool) -> TestResult {
    let action = if enabled { "enable" } else { "disable" };
    let (status, body) = common::request_with_auth(
        &h.app,
        "POST",
        &format!("/api/v1/admin/access-control/policies/{grant}/{action}"),
        None,
        Some(h.cookie.as_str()),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let policy: Value = serde_json::from_slice(&body)?;
    assert_eq!(policy["id"], json!(grant));
    assert_eq!(policy["enabled"], enabled);
    Ok(())
}

async fn wait_for_writer(barrier: &mut PgConnection) -> Result<(), sqlx::Error> {
    loop {
        let blocked: bool = sqlx::query_scalar(
            "SELECT EXISTS(SELECT 1 FROM pg_locks WHERE locktype='advisory' AND NOT granted \
             AND pg_backend_pid() = ANY(pg_blocking_pids(pid)))",
        )
        .fetch_one(&mut *barrier)
        .await?;
        if blocked {
            return Ok(());
        }
        tokio::task::yield_now().await;
    }
}

fn addressed_read_requests() -> [(String, String); 2] {
    [
        (
            "GET".to_owned(),
            "/api2/json/cluster/resources?type=vm".to_owned(),
        ),
        (
            "GET".to_owned(),
            "/api2/json/nodes/pve-a/qemu/100/config".to_owned(),
        ),
    ]
}

async fn hold_domain_barrier(
    h: &isolated_app::Harness,
    domain_id: Uuid,
) -> TestResult<PgConnection> {
    let mut connection =
        PgConnection::connect_with(h.state.db_pool.connect_options().as_ref()).await?;
    sqlx::query("BEGIN").execute(&mut connection).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(domain_id.to_string())
        .execute(&mut connection)
        .await?;
    Ok(connection)
}

async fn release_domain_barrier(barrier: &mut PgConnection) -> TestResult {
    sqlx::query("COMMIT").execute(&mut *barrier).await?;
    Ok(())
}

async fn observe_under_barrier<'a>(
    h: &isolated_app::Harness,
    case: &'a BoundPullCase,
    runner: &'a Arc<dyn InventoryPullRunner>,
) -> TestResult<(
    PgConnection,
    BoxFuture<'a, Result<SyncJob, AppError>>,
    Vec<(String, String)>,
)> {
    let mut barrier = hold_domain_barrier(h, case.provider.domain_id).await?;
    let start = case.remote.requests().len();
    let configs_before = case.remote.config_calls();
    let mut pull = runner.run_pull(case.source, &case.wire, case.request.clone());
    tokio::select! {
        _ = &mut pull => return Err("pull ended before the domain write lock".into()),
        waited = tokio::time::timeout(Duration::from_secs(10), wait_for_writer(&mut barrier)) => waited??,
    }
    let observed = case.remote.requests();
    assert_eq!(
        &observed[start..],
        addressed_read_requests().as_slice(),
        "the observation is the exact addressed list and config pair"
    );
    assert_eq!(
        case.remote.config_calls(),
        configs_before + 1,
        "the loopback source authenticated the config read"
    );
    Ok((barrier, pull, observed))
}

async fn completed_job_ids(
    h: &isolated_app::Harness,
    source: Uuid,
    wire: &str,
) -> TestResult<Vec<Uuid>> {
    Ok(sqlx::query_scalar::<_, Uuid>(
        "SELECT id FROM sync_job WHERE provider_id=$1 AND mapping_version=$2 AND status='completed'",
    )
    .bind(source)
    .bind(wire)
    .fetch_all(&h.state.db_pool)
    .await?)
}

async fn job_statuses(
    h: &isolated_app::Harness,
    source: Uuid,
    wire: &str,
) -> TestResult<Vec<String>> {
    Ok(sqlx::query_scalar::<_, String>(
        "SELECT status FROM sync_job WHERE provider_id=$1 AND mapping_version=$2 \
         ORDER BY started_at NULLS FIRST, id",
    )
    .bind(source)
    .bind(wire)
    .fetch_all(&h.state.db_pool)
    .await?)
}

/// Shared refusal receipt: no write, no successful job, one terminal failure,
/// and no extra upstream dial. The caller keeps its own denial variant.
async fn refusal_receipt(
    h: &isolated_app::Harness,
    case: &BoundPullCase,
    observed: &[(String, String)],
    rewrite_message: &str,
    dial_message: &str,
) -> TestResult {
    assert_eq!(
        bound_rows(h, case.source, case.vm).await?,
        case.before,
        "{rewrite_message}"
    );
    assert!(
        completed_job_ids(h, case.source, &case.wire)
            .await?
            .is_empty()
    );
    assert_eq!(
        job_statuses(h, case.source, &case.wire).await?,
        vec!["failed".to_owned()],
        "the refused pull must be terminally failed, not left Running"
    );
    assert_eq!(case.remote.requests(), observed, "{dial_message}");
    Ok(())
}

async fn assert_applied_bound_pull(
    h: &isolated_app::Harness,
    case: &BoundPullCase,
    job: &SyncJob,
    observed: &[(String, String)],
    expected_credential: &(Uuid, String),
) -> TestResult {
    assert_eq!(job.status, SyncStatus::Completed);
    assert_eq!(
        completed_job_ids(h, case.source, &case.wire).await?,
        [job.id]
    );
    assert_eq!(
        job_statuses(h, case.source, &case.wire)
            .await?
            .iter()
            .filter(|status| status.as_str() == "failed")
            .count(),
        1,
        "the same provider and mapping carry exactly one refused pull"
    );
    let (applied, binding) = bound_rows(h, case.source, case.vm).await?;
    assert_eq!(applied["name"], "mapped-100");
    assert_eq!(applied["vcpus"].as_f64(), Some(2.0));
    assert_eq!(applied["memory"], 1024);
    assert_eq!(
        applied["status"], "active",
        "an unmapped native field must survive the addressed apply"
    );
    assert_eq!(
        binding["last_seen_job_id"],
        json!(job.id),
        "the binding must point at the successful job"
    );
    let binding_count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1")
            .bind(case.provider.domain_id)
            .fetch_one(&h.state.db_pool)
            .await?;
    assert_eq!(
        binding_count, 1,
        "an addressed pull must not create bindings"
    );
    let (status, body) = common::request_with_auth(
        &h.app,
        "GET",
        &format!("/api/v1/sync/jobs/{}", job.id),
        None,
        Some(&h.cookie),
        None,
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let view: Value = serde_json::from_slice(&body)?;
    assert_eq!(view["coverage"]["state"], "unknown");
    assert_eq!(view["census"]["state"], "unavailable");
    assert_eq!(
        &case.remote.requests()[observed.len()..],
        addressed_read_requests().as_slice()
    );
    assert_eq!(
        &credential_revision(h, case.source).await?,
        expected_credential
    );
    assert!(case.peer.requests().is_empty());
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL, Redis and the Proxmox ExistingOnly pull runner"]
async fn revoking_source_read_after_observation_blocks_bound_vm_update() -> TestResult {
    let h = isolated_app::harness("pip482_pull_read", 14).await?;
    let outcome = AssertUnwindSafe(revoke_during_pull(&h))
        .catch_unwind()
        .await;
    isolated_app::shutdown(h).await?;
    outcome.unwrap_or_else(|panic| std::panic::resume_unwind(panic))
}

async fn revoke_during_pull(h: &isolated_app::Harness) -> TestResult {
    let case = prepare_bound_pull(h).await?;
    let runner = build_inventory_pull_runner(&h.state, &case.provider).await?;
    let (mut barrier, pull, observed) = observe_under_barrier(h, &case, &runner).await?;

    set_read_grant(h, case.read, false).await?;
    assert_grants(h, &case.request, case.source, case.other, case.vm, false).await?;
    assert_eq!(credential_revision(h, case.source).await?, case.credential);
    release_domain_barrier(&mut barrier).await?;
    let denied = tokio::time::timeout(Duration::from_secs(10), pull).await?;
    assert!(
        matches!(denied, Err(AppError::Forbidden(_))),
        "the in-flight pull must fail authorization"
    );
    refusal_receipt(
        h,
        &case,
        &observed,
        "the VM and binding, including last_seen, must not be rewritten",
        "the denied pull must not dial the source again",
    )
    .await?;

    // Same actor, mapping, VM and upstream response. Restore only this source's READ.
    set_read_grant(h, case.read, true).await?;
    assert_grants(h, &case.request, case.source, case.other, case.vm, true).await?;
    let job = tokio::time::timeout(
        Duration::from_secs(15),
        runner.run_pull(case.source, &case.wire, case.request.clone()),
    )
    .await??;
    assert_applied_bound_pull(h, &case, &job, &observed, &case.credential).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL, Redis and the Proxmox ExistingOnly pull runner"]
async fn rotating_source_credential_after_observation_blocks_bound_vm_update() -> TestResult {
    let h = isolated_app::harness("pip482_pull_rotate", 14).await?;
    let outcome = AssertUnwindSafe(rotate_during_pull(&h))
        .catch_unwind()
        .await;
    isolated_app::shutdown(h).await?;
    outcome.unwrap_or_else(|panic| std::panic::resume_unwind(panic))
}

async fn rotate_during_pull(h: &isolated_app::Harness) -> TestResult {
    let case = prepare_bound_pull(h).await?;
    let runner = build_inventory_pull_runner(&h.state, &case.provider).await?;
    let (mut barrier, pull, observed) = observe_under_barrier(h, &case, &runner).await?;

    // Rotate the token at the source and in the sealed credential. The source
    // grants and the native UPDATE stay in place; only the revision changes.
    let rotated_token = Uuid::now_v7();
    case.remote.set_accepted_token(rotated_token);
    rotate_source_credential(h, case.source, &rotated_token.to_string()).await?;
    let rotated = credential_revision(h, case.source).await?;
    assert_eq!(
        rotated.0, case.credential.0,
        "a value rotation keeps the secret identity"
    );
    assert_ne!(
        rotated.1, case.credential.1,
        "a value rotation changes the credential revision"
    );
    assert_grants(h, &case.request, case.source, case.other, case.vm, true).await?;
    release_domain_barrier(&mut barrier).await?;

    let denied = tokio::time::timeout(Duration::from_secs(10), pull).await?;
    assert!(
        matches!(denied, Err(AppError::Conflict(_))),
        "the observation captured before the revision change must be refused with a typed conflict before writing; an upstream 401 is not evidence of the transaction check"
    );
    refusal_receipt(
        h,
        &case,
        &observed,
        "the VM and binding, including xmin, must not be rewritten",
        "the captured runner must not dial again with the retired credential",
    )
    .await?;

    // The rotated revision is usable: a runner built after the change applies
    // the same observation and proves the denial above was not a broken source.
    let rotated_runner = build_inventory_pull_runner(&h.state, &case.provider).await?;
    let job = tokio::time::timeout(
        Duration::from_secs(15),
        rotated_runner.run_pull(case.source, &case.wire, case.request.clone()),
    )
    .await??;
    assert_applied_bound_pull(h, &case, &job, &observed, &rotated).await?;
    Ok(())
}
