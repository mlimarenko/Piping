//! Durable conflict decisions of the canonical safe-core port (PIP-465).
//!
//! The read model, the version fence, idempotent command receipts, typed refusals
//! and the outbox hand-off all run through the REST handlers over a real database.
//! Bindings and live state stay durable-domain scoped, while the outbox signal is
//! transport scoped.
//!
//! Requires PostgreSQL and Redis. Run with:
//! `cargo test --test integration_safe_core_conflicts -- --ignored --test-threads=1`

mod common;
#[path = "common/isolated_app.rs"]
mod isolated_app;

use std::sync::Arc;

use axum::Json;
use axum::Router;
use axum::body::Body;
use axum::extract::{Path, State as AxumState};
use axum::http::{HeaderMap, Request, StatusCode, header};
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use chrono::Utc;
use serde_json::{Value, json};
use sqlx::PgPool;
use tower::ServiceExt;
use uuid::Uuid;

use piping_backend::app::AppState;
use piping_sync::application::lock::DomainLease;
use piping_sync::domain::{
    ConflictMode, EntityMapping, FieldMapping, InventoryEntity, MappingConfigDocument,
    MappingConfiguration, MappingConfigurationStatus, MappingDirection, MappingTarget, Provider,
    ProviderType, SourceEntity,
};
use piping_sync::infrastructure::persistence::{
    MappingConfigurationRepository, MappingVersionBase, live_state,
};
use piping_sync::infrastructure::{ProviderRepository, SqlxProviderRepository};

fn netbox_source(entity: InventoryEntity) -> SourceEntity {
    SourceEntity::new(entity.source_key()).expect("catalog source key")
}

use common::{request, unique_suffix};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn binding_command_relink_is_not_supported() -> TestResult {
    let harness = isolated_app::harness("pip467_relink_unsupported", 41).await?;
    let fixture = fixture(
        &harness.state,
        &harness.cookie,
        &harness.app,
        "manual_conflict",
        &observation("name"),
    )
    .await?;
    let payload = json!({
        "command_id": Uuid::now_v7(),
        "operation": "relink",
        "provider_id": fixture.transport,
        "rule_ref": fixture.mapping_version,
        "external": {"domain_id": fixture.domain, "source_entity": "dcim.sites", "external_id": "known"},
        "target": {"object_type": "dcim.site", "object_id": fixture.local_id},
        "previous_target": null,
        "expected_revision": {"rule": 1, "binding": null},
        "expected_fingerprint": "unused",
        "preview_token": "unused"
    });
    let (status, body) = request(
        &harness.app,
        "POST",
        "/api/v1/sync/bindings/commands",
        Some(&payload.to_string()),
        Some(&harness.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CONFLICT);
    assert!(String::from_utf8_lossy(&body).contains("command_not_supported"));
    Ok(())
}

/// One conflict fixture: a durable domain, the transport attached to it and the
/// local Site whose synchronized state the decision applies to.
struct Fixture {
    domain: Uuid,
    transport: Uuid,
    local_id: Uuid,
    conflict: Uuid,
    /// The acknowledged live field the observation and rebaseline use.
    field: String,
    fingerprint: String,
    mapping_version: String,
}

fn site_entity_mappings(logical_id: Uuid) -> (Vec<EntityMapping>, Vec<FieldMapping>) {
    let entity = InventoryEntity::Site;
    let mapping_id = Uuid::now_v7();
    let mappings = vec![EntityMapping {
        id: mapping_id,
        mapping_config_logical_id: logical_id,
        mapping_config_version_id: 1,
        source_entity: entity.source_key().to_string(),
        target_entity: entity.target_key(),
        enabled: true,
        created_at: Utc::now(),
    }];
    let fields = entity
        .field_iter()
        .map(|field| {
            let name = field.name();
            FieldMapping {
                id: Uuid::now_v7(),
                entity_mapping_id: mapping_id,
                source_field: name.to_string(),
                target_field: name.to_string(),
                forward_transform_json: json!({ "op": "identity", "args": [{ "field": name }] }),
                reverse_transform_json: None,
                round_trip_critical: false,
                created_at: Utc::now(),
            }
        })
        .collect();
    (mappings, fields)
}

/// One durable domain, provisioned and then detached from its first transport.
///
/// The domain and its inventory_source principal outlive the removed transport,
/// so the fixture keeps a durable identity that is already prepared for a later
/// explicit attachment.
async fn seed_domain(pool: &PgPool) -> TestResult<Uuid> {
    let domain = Uuid::now_v7();
    let providers = SqlxProviderRepository::new(pool.clone());
    providers
        .create(Provider {
            id: domain,
            domain_id: domain,
            name: format!("conflict-domain-{}", unique_suffix()),
            provider_type: ProviderType::Netbox,
            config: json!({}),
            is_enabled: false,
        })
        .await?;
    providers.delete(domain).await?;
    Ok(domain)
}

/// A transport attached to its own durable domain. The two identities differ so a
/// test can tell a domain-scoped row from a transport-scoped one.
async fn seed_transport(pool: &PgPool, domain: Uuid) -> TestResult<Uuid> {
    seed_transport_with_config(
        pool,
        domain,
        json!({
            "base_url": "http://127.0.0.1:9",
            "page_size": 100,
            "sync_mode": "bidirectional"
        }),
    )
    .await
}

/// A NetBox transport with an explicit config, for tests that read a source.
async fn seed_transport_with_config(
    pool: &PgPool,
    domain: Uuid,
    config: Value,
) -> TestResult<Uuid> {
    let transport = Uuid::now_v7();
    SqlxProviderRepository::new(pool.clone())
        .create(Provider {
            id: transport,
            domain_id: domain,
            name: format!("conflict-transport-{}", unique_suffix()),
            provider_type: ProviderType::Netbox,
            config,
            is_enabled: true,
        })
        .await?;
    Ok(transport)
}

async fn seed_pve_transport(pool: &PgPool, domain: Uuid) -> TestResult<Uuid> {
    let transport = Uuid::now_v7();
    SqlxProviderRepository::new(pool.clone())
        .create(Provider {
            id: transport,
            domain_id: domain,
            name: format!("pve-transport-{}", unique_suffix()),
            provider_type: ProviderType::Proxmox,
            config: json!({
                "base_url": "https://pve.example:8006",
                "token_identity": "piping@pve!token"
            }),
            is_enabled: true,
        })
        .await?;
    Ok(transport)
}

async fn create_local_site(app: &Router, cookie: &str, name: &str) -> TestResult<Uuid> {
    create_inventory_object(
        app,
        cookie,
        "sites",
        json!({ "name": name, "status": "active" }),
    )
    .await
}

async fn create_inventory_object(
    app: &Router,
    cookie: &str,
    collection: &str,
    payload: Value,
) -> TestResult<Uuid> {
    let (status, body) = request(
        app,
        "POST",
        &format!("/api/v1/inventory/{collection}"),
        Some(&payload.to_string()),
        Some(cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "{collection} create: {body:?}");
    let body: Value = serde_json::from_slice(&body)?;
    Ok(Uuid::parse_str(
        body.get("id")
            .and_then(Value::as_str)
            .ok_or("created object id missing")?,
    )?)
}

async fn fixture(
    state: &AppState,
    cookie: &str,
    app: &Router,
    reason: &str,
    observation: &Value,
) -> TestResult<Fixture> {
    let field = first_site_field()?;
    fixture_for_site_field(state, cookie, app, reason, observation, &field).await
}

async fn fixture_for_site_field(
    state: &AppState,
    cookie: &str,
    app: &Router,
    reason: &str,
    observation: &Value,
    field: &str,
) -> TestResult<Fixture> {
    let pool = &state.db_pool;
    let domain = seed_domain(pool).await?;
    let transport = seed_transport(pool, domain).await?;
    let local_id =
        create_local_site(app, cookie, &format!("conflict-site-{}", unique_suffix())).await?;

    let document = seed_site_mapping(state, transport).await?;
    assert_eq!(
        document.source_domain_id, domain,
        "the resolved document must carry the durable domain, not the transport"
    );

    let external_id = (9000 + u32::from(local_id.as_u64_pair().0 as u16 % 100)).to_string();
    let key = live_state::LiveKey {
        identity: live_state::LiveIdentity {
            domain_id: domain,
            source_entity: netbox_source(InventoryEntity::Site),
            entity: InventoryEntity::Site,
            external_id: Some(external_id),
        },
        local_id,
    };
    let fingerprint = live_state::mapping_fingerprint(&key, &document)?;
    let conflict = seed_bound_conflict(pool, &key, &fingerprint, reason, observation, None).await?;
    sqlx::query(
        "INSERT INTO sync_live_field (domain_id,source_entity,local_id,source_field,field_fingerprint,local_present,local_value,remote_present,remote_value) \
         VALUES ($1,'dcim.sites',$2,$3,'f',true,$4,true,$5)",
    )
    .bind(domain)
    .bind(local_id)
    .bind(field)
    .bind(json!("local"))
    .bind(json!("remote"))
    .execute(pool)
    .await?;
    Ok(Fixture {
        domain,
        transport,
        local_id,
        conflict,
        field: field.to_owned(),
        fingerprint,
        mapping_version: document.reference.to_wire(),
    })
}

/// One active Site mapping for the given transport. The document carries the
/// durable domain resolved from the transport, not the transport id itself.
async fn seed_site_mapping(state: &AppState, transport: Uuid) -> TestResult<MappingConfigDocument> {
    let logical_id = Uuid::now_v7();
    let (mappings, fields) = site_entity_mappings(logical_id);
    let configuration = MappingConfiguration {
        absence_policy: Default::default(),
        selection: None,
        logical_id,
        version_id: 1,
        name: format!("conflict-site-{}", unique_suffix()),
        description: None,
        source_provider_id: transport,
        target: MappingTarget::LocalInventory,
        status: MappingConfigurationStatus::Active,
        direction: MappingDirection::Bidirectional,
        conflict_mode: ConflictMode::FieldLevel,
        created_by: None,
        created_at: Utc::now(),
        retired_at: None,
    };
    state
        .repositories
        .sync_mapping_configurations
        .insert_new_version(
            &configuration,
            &mappings,
            &fields,
            MappingVersionBase::NewRule,
        )
        .await?;
    Ok(state
        .repositories
        .sync_mapping_configurations
        .get_document(logical_id, 1)
        .await?
        .ok_or("mapping document")?)
}

async fn seed_bound_conflict(
    pool: &PgPool,
    key: &live_state::LiveKey,
    fingerprint: &str,
    reason: &str,
    observation: &Value,
    origin_provider: Option<Uuid>,
) -> TestResult<Uuid> {
    let domain = key.identity.domain_id;
    let entity = key.identity.entity;
    let source_entity = key.identity.source_entity.as_str();
    let target_entity = entity.target_key();
    let local_id = key.local_id;
    let external_id = key.identity.external_id.as_deref().ok_or("no binding id")?;
    sqlx::query(
        "INSERT INTO sync_inventory_binding (domain_id,source_entity,external_id,target_entity,local_id) \
         VALUES ($1,$2,$3,$4,$5)",
    )
    .bind(domain)
    .bind(source_entity)
    .bind(external_id)
    .bind(&target_entity)
    .bind(local_id)
    .execute(pool)
    .await?;
    seed_live_pair(pool, key, fingerprint, reason, observation, origin_provider).await
}

/// The live state and discrepancy of one already bound pair. A link command
/// creates the binding, so its follow-up conflict can reuse this without
/// inserting a second binding row.
async fn seed_live_pair(
    pool: &PgPool,
    key: &live_state::LiveKey,
    fingerprint: &str,
    reason: &str,
    observation: &Value,
    origin_provider: Option<Uuid>,
) -> TestResult<Uuid> {
    let domain = key.identity.domain_id;
    let entity = key.identity.entity;
    let source_entity = key.identity.source_entity.as_str();
    let target_entity = entity.target_key();
    let local_id = key.local_id;
    let external_id = key.identity.external_id.as_deref().ok_or("no binding id")?;
    sqlx::query(
        "INSERT INTO sync_live_state (domain_id,source_entity,local_id,target_entity,external_id,mapping_fingerprint,lifecycle,local_generation,sync_revision) \
         VALUES ($1,$2,$3,$4,$5,$6,'active',2,3)",
    )
    .bind(domain)
    .bind(source_entity)
    .bind(local_id)
    .bind(&target_entity)
    .bind(external_id)
    .bind(fingerprint)
    .execute(pool)
    .await?;
    let conflict = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO sync_live_conflict (
            id,domain_id,source_entity,local_id,observation_revision,mapping_fingerprint,reason,observation,
            origin_provider_id,origin_external_id,origin_target_entity
         ) VALUES ($1,$2,$3,$4,3,$5,$6,$7,$8,$9,$10)",
    )
    .bind(conflict)
    .bind(domain)
    .bind(source_entity)
    .bind(local_id)
    .bind(fingerprint)
    .bind(reason)
    .bind(observation.clone())
    .bind(origin_provider)
    .bind(origin_provider.map(|_| external_id))
    .bind(origin_provider.map(|_| &target_entity))
    .execute(pool)
    .await?;
    Ok(conflict)
}

/// The mapped field under decision plus one secret-looking field that must never
/// leave the read model unmasked.
fn observation(field: &str) -> Value {
    json!([
        {"field":field,"fingerprint":"f","local_present":true,"local":"kept-local","remote_present":true,"remote":"observed-remote"},
        {"field":"secret_token","fingerprint":"f","local_present":true,"local":"top-secret","remote_present":true,"remote":"top-secret"}
    ])
}

/// The first catalogue field of Site, which the fixture acknowledges.
fn first_site_field() -> TestResult<String> {
    Ok(InventoryEntity::Site
        .field_iter()
        .next()
        .ok_or("site field")?
        .name()
        .to_string())
}

async fn preview(app: &Router, cookie: &str, transport: Uuid, id: Uuid) -> TestResult<Value> {
    let (status, body) = request(
        app,
        "POST",
        &format!("/api/v1/sync/conflicts/{id}/preview?provider_id={transport}"),
        Some("{}"),
        Some(cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    Ok(serde_json::from_slice(&body)?)
}

async fn decide(
    app: &Router,
    cookie: &str,
    transport: Uuid,
    id: Uuid,
    body: &Value,
) -> TestResult<(StatusCode, Value)> {
    let (status, body) = request(
        app,
        "POST",
        &format!("/api/v1/sync/conflicts/{id}/decisions?provider_id={transport}"),
        Some(&body.to_string()),
        Some(cookie),
    )
    .await?;
    Ok((status, serde_json::from_slice(&body).unwrap_or(Value::Null)))
}

fn command(preview: &Value, fingerprint: &str, decision: &str, command_id: Uuid) -> Value {
    json!({
        "command_id": command_id,
        "decision": decision,
        "expected_revision": 3,
        "expected_fingerprint": fingerprint,
        "preview_token": preview["preview_token"],
    })
}

async fn unresolved(pool: &PgPool, conflict: Uuid) -> TestResult<bool> {
    let resolved: Option<chrono::DateTime<Utc>> =
        sqlx::query_scalar("SELECT resolved_at FROM sync_live_conflict WHERE id=$1")
            .bind(conflict)
            .fetch_one(pool)
            .await?;
    Ok(resolved.is_none())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn provider_delete_checks_address_and_preserves_recorded_origin() -> TestResult {
    let harness = isolated_app::harness("pip473_source_delete", 42).await?;
    let state = &harness.state;
    let pool = &state.db_pool;
    let app = &harness.app;
    let cookie = &harness.cookie;
    let field = first_site_field()?;
    let fixture = fixture(
        state,
        cookie,
        app,
        "delete_versus_update",
        &observation(&field),
    )
    .await?;
    let path = format!("/api/v1/providers/{}", fixture.transport);

    sqlx::query(
        "UPDATE sync_live_conflict c SET origin_provider_id=$1,origin_external_id=b.external_id,\
         origin_target_entity=b.target_entity FROM sync_inventory_binding b \
         WHERE c.id=$2 AND b.domain_id=c.domain_id AND b.local_id=c.local_id",
    )
    .bind(fixture.transport)
    .bind(fixture.conflict)
    .execute(pool)
    .await?;
    let job = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO sync_job (id,provider_id,mapping_version,status) VALUES ($1,$2,$3,'running')",
    )
    .bind(job)
    .bind(fixture.transport)
    .bind(&fixture.mapping_version)
    .execute(pool)
    .await?;
    sqlx::query(
        "UPDATE sync_inventory_binding SET last_seen_job_id=$1 WHERE domain_id=$2 AND local_id=$3",
    )
    .bind(job)
    .bind(fixture.domain)
    .bind(fixture.local_id)
    .execute(pool)
    .await?;

    let content_type: Uuid = sqlx::query_scalar(
        "SELECT id FROM inventory_content_type WHERE app_label='dcim' AND model='site'",
    )
    .fetch_one(pool)
    .await?;
    let secret_field = format!("pip473_secret_{}", Uuid::now_v7().simple());
    let (status, body) = request(
        app,
        "POST",
        "/api/v1/custom-fields",
        Some(&json!({"name": secret_field, "label": secret_field, "field_type":"text", "is_secret":true, "object_types":[content_type]}).to_string()),
        Some(cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED, "{body:?}");
    let (status, body) = request(
        app,
        "PUT",
        "/api/v1/secret-fields",
        Some(
            &json!({"consumer_type":"inventory_custom_field","consumer_id":fixture.local_id,
            "owner_scope_type":"inventory_custom_field","owner_scope_id":fixture.local_id,
            "field_key":secret_field,"intent":"set","value":"synthetic-fixture-only"})
            .to_string(),
        ),
        Some(cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{body:?}");

    let snapshot = || async {
        sqlx::query_scalar::<_, Value>(
            "SELECT jsonb_build_object(
                'provider',(SELECT to_jsonb(p) FROM sync_provider p WHERE p.id=$1),
                'row',(SELECT to_jsonb(s) FROM dcim_site s WHERE s.id=$2),
                'binding',(SELECT to_jsonb(b) FROM sync_inventory_binding b WHERE b.domain_id=$3 AND b.local_id=$2),
                'fields',(SELECT jsonb_agg(to_jsonb(f) ORDER BY source_field) FROM sync_live_field f WHERE f.domain_id=$3 AND f.local_id=$2),
                'hold',(SELECT to_jsonb(c) FROM sync_live_conflict c WHERE c.id=$4),
                'secret',(SELECT jsonb_agg(jsonb_build_array(to_jsonb(u),md5(s.encrypted_value)) ORDER BY u.id)
                          FROM secret_usage_binding u JOIN secrets_store s ON s.secret_id=u.secret_id WHERE u.consumer_id=$2)
            )",
        )
        .bind(fixture.transport)
        .bind(fixture.local_id)
        .bind(fixture.domain)
        .bind(fixture.conflict)
        .fetch_one(pool)
        .await
    };
    let before = snapshot().await?;
    assert_eq!(before["binding"]["last_seen_job_id"], job.to_string());
    assert!(
        before["fields"]
            .as_array()
            .is_some_and(|values| !values.is_empty())
    );
    assert!(
        before["secret"]
            .as_array()
            .is_some_and(|values| !values.is_empty())
    );

    let restricted =
        login_scoped_conflict_reader(&harness, fixture.transport, &[fixture.local_id], &[]).await?;
    let (_, body) = request(app, "GET", "/api/v1/auth/me", None, Some(&restricted)).await?;
    let user = serde_json::from_slice::<Value>(&body)?["user_id"]
        .as_str()
        .ok_or("restricted user id")?
        .to_string();
    for (effect, resource, action, resource_type, constraints) in [
        (
            "allow",
            "inventory:*".to_string(),
            "DELETE",
            "inventory",
            Value::Null,
        ),
        (
            "allow",
            "inventory:*".to_string(),
            "UPDATE",
            "inventory",
            Value::Null,
        ),
        (
            "allow",
            "*".to_string(),
            "SECRET",
            "secret_variable",
            Value::Null,
        ),
        (
            "deny",
            format!("inventory:source:{}", fixture.transport),
            "DELETE",
            "inventory",
            json!({"sync_domain_id":fixture.domain}),
        ),
        (
            "deny",
            format!("inventory:source:{}", fixture.transport),
            "UPDATE",
            "inventory",
            json!({"sync_domain_id":fixture.domain}),
        ),
    ] {
        let policy = json!({
            "name": format!("pip473 source {action} {effect} {}", Uuid::now_v7()),
            "effect": effect, "resource_types": [resource_type], "resources": [resource],
            "actions": [action], "subjects": [format!("user:{user}")], "constraints": constraints, "enabled": true
        });
        let (status, body) = request(
            app,
            "POST",
            "/api/v1/admin/access-control/policies",
            Some(&policy.to_string()),
            Some(cookie),
        )
        .await?;
        assert!(status.is_success(), "{body:?}");
    }
    assert_inventory_policy_decision(app, cookie, &user, "DELETE", None, "allow").await?;
    assert_inventory_policy_decision(app, cookie, &user, "UPDATE", None, "allow").await?;
    let evaluation = json!({"user_id":user,"action":"SECRET","resource_type":"secret_variable","resource_id":null});
    let (status, body) = request(
        app,
        "POST",
        "/api/v1/admin/access-control/access-evaluations",
        Some(&evaluation.to_string()),
        Some(cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(serde_json::from_slice::<Value>(&body)?["decision"], "allow");
    let (status, body) = request(app, "DELETE", &path, None, Some(&restricted)).await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body:?}");
    let denied = String::from_utf8(body.to_vec())?;
    assert!(!denied.contains(&fixture.conflict.to_string()));
    assert!(!denied.contains("delete_versus_update"));
    assert_eq!(snapshot().await?, before);
    let (status, body) = request(
        app,
        "PATCH",
        &path,
        Some(&json!({"is_enabled":false}).to_string()),
        Some(&restricted),
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body:?}");
    let denied = String::from_utf8(body.to_vec())?;
    assert!(!denied.contains(&fixture.conflict.to_string()));
    assert!(!denied.contains("delete_versus_update"));
    assert_eq!(snapshot().await?, before);

    let (status, body) = request(
        app,
        "PATCH",
        &path,
        Some(&json!({"is_enabled":false}).to_string()),
        Some(cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let replacement = seed_transport(pool, fixture.domain).await?;
    let (status, body) = request(app, "DELETE", &path, None, Some(cookie)).await?;
    assert_eq!(status, StatusCode::NO_CONTENT, "{body:?}");
    let after = snapshot().await?;
    for key in ["row", "fields", "hold", "secret"] {
        assert_eq!(after[key], before[key], "{key}");
    }
    for key in [
        "domain_id",
        "source_entity",
        "external_id",
        "target_entity",
        "local_id",
    ] {
        assert_eq!(after["binding"][key], before["binding"][key], "{key}");
    }
    assert_eq!(after["binding"]["last_seen_job_id"], Value::Null);
    assert_eq!(
        after["hold"]["origin_provider_id"],
        fixture.transport.to_string()
    );
    let link = format!(
        "/api/v1/sync/conflicts/object-link?object_type=dcim.site&object_id={}",
        fixture.local_id
    );
    let (status, _) = request(app, "GET", &link, None, Some(cookie)).await?;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_ne!(replacement, fixture.transport);
    isolated_app::shutdown(harness).await?;
    Ok(())
}

async fn stored_local_present(
    pool: &PgPool,
    domain: Uuid,
    local_id: Uuid,
    field: &str,
) -> TestResult<bool> {
    Ok(sqlx::query_scalar(
        "SELECT local_present FROM sync_live_field \
         WHERE domain_id=$1 AND local_id=$2 AND source_field=$3",
    )
    .bind(domain)
    .bind(local_id)
    .bind(field)
    .fetch_one(pool)
    .await?)
}

async fn decided_audit_count(pool: &PgPool, conflict: Uuid) -> TestResult<i64> {
    Ok(sqlx::query_scalar(
        "SELECT count(*) FROM audit_event WHERE target_id=$1 AND event_type='sync.conflict.decided'",
    )
    .bind(conflict)
    .fetch_one(pool)
    .await?)
}

async fn outbound_events(pool: &PgPool, transport: Uuid) -> TestResult<i64> {
    Ok(
        sqlx::query_scalar("SELECT count(*) FROM sync_outbound_event WHERE source_id=$1")
            .bind(transport)
            .fetch_one(pool)
            .await?,
    )
}

fn refused_code<'a>(value: &'a Value, decision: &str) -> Option<&'a str> {
    value
        .as_array()?
        .iter()
        .find(|entry| entry["decision"] == decision)?
        .get("code")?
        .as_str()
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn conflict_read_model_exposes_the_durable_domain() -> TestResult {
    let harness = isolated_app::harness("pip465_conflict_read", 28).await?;
    let state = harness.state.clone();
    let pool = state.db_pool.clone();
    let cookie = harness.cookie.clone();
    let field = first_site_field()?;
    let fixture = fixture(
        &state,
        &cookie,
        &harness.app,
        "manual_conflict",
        &observation(&field),
    )
    .await?;

    let (status, body) = request(
        &harness.app,
        "GET",
        &format!("/api/v1/sync/conflicts?provider_id={}", fixture.transport),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let listed: Value = serde_json::from_slice(&body)?;
    let summary = listed
        .as_array()
        .and_then(|entries| entries.first())
        .ok_or("listed conflict")?;
    assert_eq!(summary["id"], fixture.conflict.to_string());
    assert_eq!(
        summary["domain_id"],
        fixture.domain.to_string(),
        "the read model is domain scoped, not transport scoped"
    );
    assert_eq!(summary["reason"], "manual_conflict");

    let (status, body) = request(
        &harness.app,
        "GET",
        &format!(
            "/api/v1/sync/conflicts/{}?provider_id={}",
            fixture.conflict, fixture.transport
        ),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let detail: Value = serde_json::from_slice(&body)?;
    assert_eq!(detail["conflict"]["domain_id"], fixture.domain.to_string());
    assert_eq!(
        detail["binding"]["domain_id"],
        fixture.domain.to_string(),
        "the binding is reported under its durable domain"
    );
    let fields = detail["observation"].as_array().ok_or("observation")?;
    let secret = fields
        .iter()
        .find(|entry| entry["field"] == "secret_token")
        .ok_or("secret field")?;
    assert_eq!(secret["local"], Value::Null);
    assert_eq!(secret["remote"], Value::Null);
    assert_eq!(secret["masked"], true);
    let allowed: Vec<&str> = detail["allowed_decisions"]
        .as_array()
        .ok_or("allowed")?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    for decision in ["rebaseline", "keep_local", "unlink"] {
        assert!(allowed.contains(&decision), "{decision}: {allowed:?}");
    }
    assert!(!allowed.contains(&"confirm_delete"));
    assert_eq!(
        refused_code(&detail["refused_decisions"], "keep_remote"),
        Some("CANONICAL_LOCAL_APPLY_NOT_IN_SCOPE"),
        "applying remote values to the native row is not this command"
    );

    let prepared = preview(&harness.app, &cookie, fixture.transport, fixture.conflict).await?;
    assert_eq!(prepared["reason"], "manual_conflict");
    assert_eq!(prepared["observation_revision"], 3);
    assert!(
        prepared["preview_token"]
            .as_str()
            .is_some_and(|token| token.len() == 64),
        "{prepared}"
    );
    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn keep_remote_and_confirm_delete_are_typed_refusals_without_effect() -> TestResult {
    let harness = isolated_app::harness("pip465_conflict_refuse", 29).await?;
    let state = harness.state.clone();
    let pool = state.db_pool.clone();
    let cookie = harness.cookie.clone();
    let field = first_site_field()?;

    let keep_remote = fixture(
        &state,
        &cookie,
        &harness.app,
        "manual_conflict",
        &observation(&field),
    )
    .await?;
    let prepared = preview(
        &harness.app,
        &cookie,
        keep_remote.transport,
        keep_remote.conflict,
    )
    .await?;
    let (status, receipt) = decide(
        &harness.app,
        &cookie,
        keep_remote.transport,
        keep_remote.conflict,
        &command(
            &prepared,
            &keep_remote.fingerprint,
            "keep_remote",
            Uuid::now_v7(),
        ),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(receipt["outcome"], "refused");
    assert_eq!(
        receipt["code"], "CANONICAL_LOCAL_APPLY_NOT_IN_SCOPE",
        "a refused decision names its code instead of performing an effect"
    );
    assert_eq!(receipt["resolved"], false);
    assert!(
        unresolved(&pool, keep_remote.conflict).await?,
        "a refusal keeps the durable hold"
    );
    assert_eq!(outbound_events(&pool, keep_remote.transport).await?, 0);

    let confirm_delete = fixture(
        &state,
        &cookie,
        &harness.app,
        "delete_versus_update",
        &observation(&field),
    )
    .await?;
    let prepared = preview(
        &harness.app,
        &cookie,
        confirm_delete.transport,
        confirm_delete.conflict,
    )
    .await?;
    let (status, receipt) = decide(
        &harness.app,
        &cookie,
        confirm_delete.transport,
        confirm_delete.conflict,
        &command(
            &prepared,
            &confirm_delete.fingerprint,
            "confirm_delete",
            Uuid::now_v7(),
        ),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(receipt["outcome"], "refused");
    assert_eq!(receipt["code"], "CONDITIONAL_DELETE_UNAVAILABLE");
    assert_eq!(receipt["resolved"], false);
    assert!(unresolved(&pool, confirm_delete.conflict).await?);
    assert_eq!(
        outbound_events(&pool, confirm_delete.transport).await?,
        0,
        "a refused decision must not create work"
    );
    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn same_command_repeats_the_stored_receipt_and_a_new_one_is_refused() -> TestResult {
    let harness = isolated_app::harness("pip465_conflict_idempotent", 30).await?;
    let state = harness.state.clone();
    let pool = state.db_pool.clone();
    let cookie = harness.cookie.clone();
    let field = first_site_field()?;
    let fixture = fixture(
        &state,
        &cookie,
        &harness.app,
        "manual_conflict",
        &observation(&field),
    )
    .await?;
    let prepared = preview(&harness.app, &cookie, fixture.transport, fixture.conflict).await?;
    let command_id = Uuid::now_v7();
    let rebaseline = command(&prepared, &fixture.fingerprint, "rebaseline", command_id);

    let (status, receipt) = decide(
        &harness.app,
        &cookie,
        fixture.transport,
        fixture.conflict,
        &rebaseline,
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(receipt["outcome"], "applied");
    assert_eq!(receipt["resolved"], true);
    assert_eq!(receipt["command_id"], command_id.to_string());
    assert!(!unresolved(&pool, fixture.conflict).await?);
    assert_eq!(
        decided_audit_count(&pool, fixture.conflict).await?,
        1,
        "the applied command is audited once"
    );

    let (status, replay) = decide(
        &harness.app,
        &cookie,
        fixture.transport,
        fixture.conflict,
        &rebaseline,
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{replay}");
    assert_eq!(replay["command_id"], receipt["command_id"]);
    assert_eq!(replay["preview_token"], receipt["preview_token"]);
    assert_eq!(replay["outcome"], "applied");
    assert_eq!(
        decided_audit_count(&pool, fixture.conflict).await?,
        1,
        "a repeated command must not record a second effect"
    );

    let other = command(
        &prepared,
        &fixture.fingerprint,
        "keep_local",
        Uuid::now_v7(),
    );
    let (status, body) = decide(
        &harness.app,
        &cookie,
        fixture.transport,
        fixture.conflict,
        &other,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "a different command id on a decided conflict is a typed conflict: {body}"
    );
    assert!(
        body.to_string().contains("already_decided"),
        "the refusal names the decided conflict instead of applying the command: {body}"
    );
    let stored: Uuid =
        sqlx::query_scalar("SELECT decision_command_id FROM sync_live_conflict WHERE id=$1")
            .bind(fixture.conflict)
            .fetch_one(&pool)
            .await?;
    assert_eq!(stored, command_id, "the first receipt stays authoritative");
    assert_eq!(
        outbound_events(&pool, fixture.transport).await?,
        0,
        "the refused command creates no work"
    );
    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn keep_local_enqueues_one_update_through_the_resolved_transport() -> TestResult {
    let harness = isolated_app::harness("pip465_conflict_keep", 31).await?;
    let state = harness.state.clone();
    let pool = state.db_pool.clone();
    let cookie = harness.cookie.clone();
    let field = first_site_field()?;
    let fixture = fixture(
        &state,
        &cookie,
        &harness.app,
        "timestamp_ambiguous",
        &observation(&field),
    )
    .await?;
    let prepared = preview(&harness.app, &cookie, fixture.transport, fixture.conflict).await?;
    let keep_local = command(
        &prepared,
        &fixture.fingerprint,
        "keep_local",
        Uuid::now_v7(),
    );
    let (status, receipt) = decide(
        &harness.app,
        &cookie,
        fixture.transport,
        fixture.conflict,
        &keep_local,
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(receipt["outcome"], "queued");
    assert!(
        receipt["outbound_event_id"].as_str().is_some(),
        "keep_local reports the queued outbox row: {receipt}"
    );

    let (source_id, operation, payload): (Uuid, String, Value) = sqlx::query_as(
        "SELECT source_id,operation,payload FROM sync_outbound_event WHERE source_id=$1",
    )
    .bind(fixture.transport)
    .fetch_one(&pool)
    .await?;
    assert_eq!(
        source_id, fixture.transport,
        "the outbox is transport scoped"
    );
    assert_eq!(operation, "update");
    assert_eq!(payload["local_id"], fixture.local_id.to_string());
    assert_eq!(
        payload["mapping_version"], fixture.mapping_version,
        "the queued work pins the active mapping version"
    );
    let bindings: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1")
            .bind(fixture.domain)
            .fetch_one(&pool)
            .await?;
    assert_eq!(
        bindings, 1,
        "the binding stays under the durable domain after the transport-scoped signal"
    );
    let live_rows: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM sync_live_state WHERE domain_id=$1 AND local_id=$2",
    )
    .bind(fixture.domain)
    .bind(fixture.local_id)
    .fetch_one(&pool)
    .await?;
    assert_eq!(live_rows, 1);

    let (status, replay) = decide(
        &harness.app,
        &cookie,
        fixture.transport,
        fixture.conflict,
        &keep_local,
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{replay}");
    assert_eq!(replay["outcome"], "queued");
    assert_eq!(replay["outbound_event_id"], receipt["outbound_event_id"]);
    assert_eq!(
        outbound_events(&pool, fixture.transport).await?,
        1,
        "a repeated command must not enqueue a second update"
    );
    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn rebaseline_clears_the_unresolved_conflict() -> TestResult {
    let harness = isolated_app::harness("pip465_conflict_rebaseline", 32).await?;
    let state = harness.state.clone();
    let pool = state.db_pool.clone();
    let cookie = harness.cookie.clone();
    let field = first_site_field()?;
    let fixture = fixture(
        &state,
        &cookie,
        &harness.app,
        "manual_conflict",
        &observation(&field),
    )
    .await?;
    let prepared = preview(&harness.app, &cookie, fixture.transport, fixture.conflict).await?;
    let (status, receipt) = decide(
        &harness.app,
        &cookie,
        fixture.transport,
        fixture.conflict,
        &command(
            &prepared,
            &fixture.fingerprint,
            "rebaseline",
            Uuid::now_v7(),
        ),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(receipt["outcome"], "applied");
    assert_eq!(receipt["resolved"], true);
    assert!(
        !unresolved(&pool, fixture.conflict).await?,
        "rebaseline clears the unresolved conflict"
    );

    let (local, remote): (Value, Value) = sqlx::query_as(
        "SELECT local_value,remote_value FROM sync_live_field \
         WHERE domain_id=$1 AND local_id=$2 AND source_field=$3",
    )
    .bind(fixture.domain)
    .bind(fixture.local_id)
    .bind(&fixture.field)
    .fetch_one(&pool)
    .await?;
    let observation = observation(&fixture.field);
    assert_eq!(local, observation[0]["local"]);
    assert_eq!(remote, observation[0]["remote"]);

    let (revision, generation, acknowledged): (i64, i64, i64) = sqlx::query_as(
        "SELECT sync_revision,local_generation,acknowledged_generation FROM sync_live_state \
         WHERE domain_id=$1 AND local_id=$2",
    )
    .bind(fixture.domain)
    .bind(fixture.local_id)
    .fetch_one(&pool)
    .await?;
    assert_eq!(revision, 4, "the decision advances the revision fence");
    assert_eq!(acknowledged, generation);

    let (status, body) = request(
        &harness.app,
        "GET",
        &format!(
            "/api/v1/sync/conflicts?provider_id={}&resolved=false",
            fixture.transport
        ),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let open: Value = serde_json::from_slice(&body)?;
    assert_eq!(
        open.as_array().map(Vec::len),
        Some(0),
        "the decided conflict leaves the unresolved list"
    );
    let (status, body) = request(
        &harness.app,
        "GET",
        &format!(
            "/api/v1/sync/conflicts?provider_id={}&resolved=true",
            fixture.transport
        ),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let resolved: Value = serde_json::from_slice(&body)?;
    assert_eq!(resolved.as_array().map(Vec::len), Some(1));
    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn a_competing_domain_lease_refuses_the_decision_and_stores_no_receipt() -> TestResult {
    let harness = isolated_app::harness("pip465_conflict_lease", 33).await?;
    let state = harness.state.clone();
    let pool = state.db_pool.clone();
    let cookie = harness.cookie.clone();
    let field = first_site_field()?;

    let blocked = fixture(
        &state,
        &cookie,
        &harness.app,
        "manual_conflict",
        &observation(&field),
    )
    .await?;
    let prepared = preview(&harness.app, &cookie, blocked.transport, blocked.conflict).await?;
    let command_id = Uuid::now_v7();
    let rebaseline = command(&prepared, &blocked.fingerprint, "rebaseline", command_id);

    // Another writer already owns the conflict's durable domain.
    let competing = DomainLease::acquire(state.redis.clone(), blocked.domain, 60).await?;
    let (status, body) = decide(
        &harness.app,
        &cookie,
        blocked.transport,
        blocked.conflict,
        &rebaseline,
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::CONFLICT,
        "the competing lease refuses the decision: {body}"
    );
    assert!(
        unresolved(&pool, blocked.conflict).await?,
        "a refused writer leaves the conflict unresolved"
    );
    let stored: Option<Uuid> =
        sqlx::query_scalar("SELECT decision_command_id FROM sync_live_conflict WHERE id=$1")
            .bind(blocked.conflict)
            .fetch_one(&pool)
            .await?;
    assert_eq!(stored, None, "a refused writer stores no receipt");
    assert_eq!(
        decided_audit_count(&pool, blocked.conflict).await?,
        0,
        "a refused writer records no decision"
    );

    // The lease that decides is the durable domain, not the transport: holding
    // the transport id does not block the decision on that domain.
    let applied = fixture(
        &state,
        &cookie,
        &harness.app,
        "manual_conflict",
        &observation(&field),
    )
    .await?;
    let prepared = preview(&harness.app, &cookie, applied.transport, applied.conflict).await?;
    let transport_lease = DomainLease::acquire(state.redis.clone(), applied.transport, 60).await?;
    let (status, receipt) = decide(
        &harness.app,
        &cookie,
        applied.transport,
        applied.conflict,
        &command(
            &prepared,
            &applied.fingerprint,
            "rebaseline",
            Uuid::now_v7(),
        ),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(receipt["outcome"], "applied");
    assert!(
        !unresolved(&pool, applied.conflict).await?,
        "a transport-scoped lease is not the writer lease of the domain"
    );

    drop(competing);
    drop(transport_lease);
    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn a_conflict_is_scoped_to_its_source_transport() -> TestResult {
    let harness = isolated_app::harness("pip476_conflict_scope", 34).await?;
    let state = harness.state.clone();
    let cookie = harness.cookie.clone();
    let field = first_site_field()?;
    let first = fixture(
        &state,
        &cookie,
        &harness.app,
        "manual_conflict",
        &observation(&field),
    )
    .await?;
    let second = fixture(
        &state,
        &cookie,
        &harness.app,
        "manual_conflict",
        &observation(&field),
    )
    .await?;

    let (status, body) = request(
        &harness.app,
        "GET",
        &format!(
            "/api/v1/sync/conflicts/{}?provider_id={}",
            first.conflict, second.transport
        ),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::NOT_FOUND,
        "another source's conflict is not disclosed: {body:?}"
    );

    let (status, body) = request(
        &harness.app,
        "GET",
        &format!(
            "/api/v1/sync/conflicts/{}?provider_id={}",
            first.conflict, first.transport
        ),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{body:?}");

    let (status, body) = request(
        &harness.app,
        "GET",
        &format!("/api/v1/sync/conflicts?provider_id={}", second.transport),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let listed: Value = serde_json::from_slice(&body)?;
    assert!(
        !listed
            .as_array()
            .ok_or("list")?
            .iter()
            .any(|row| row["id"] == first.conflict.to_string()),
        "the list is bound to one transport: {listed}"
    );

    let (status, body) = request(
        &harness.app,
        "POST",
        &format!(
            "/api/v1/sync/conflicts/{}/preview?provider_id={}",
            first.conflict, second.transport
        ),
        Some("{}"),
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");

    let (status, body) = request(
        &harness.app,
        "GET",
        "/api/v1/sync/conflicts",
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "the source transport is mandatory, never inferred: {body:?}"
    );

    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn rebaseline_requires_proven_presence_and_applies_a_real_false() -> TestResult {
    let harness = isolated_app::harness("pip476_conflict_evidence", 35).await?;
    let state = harness.state.clone();
    let pool = state.db_pool.clone();
    let cookie = harness.cookie.clone();
    let field = first_site_field()?;

    let incomplete = json!([
        {"field": field.clone(), "fingerprint": "f", "local": "local-but-unproven", "remote_present": true, "remote": "remote"}
    ]);
    let broken = fixture(
        &state,
        &cookie,
        &harness.app,
        "manual_conflict",
        &incomplete,
    )
    .await?;
    let prepared = preview(&harness.app, &cookie, broken.transport, broken.conflict).await?;
    let allowed: Vec<&str> = prepared["allowed_decisions"]
        .as_array()
        .ok_or("allowed")?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        !allowed.contains(&"rebaseline"),
        "unproven presence must not be offered: {prepared}"
    );
    assert_eq!(
        refused_code(&prepared["refused_decisions"], "rebaseline"),
        Some("OBSERVATION_EVIDENCE_UNAVAILABLE")
    );

    let (status, receipt) = decide(
        &harness.app,
        &cookie,
        broken.transport,
        broken.conflict,
        &command(&prepared, &broken.fingerprint, "rebaseline", Uuid::now_v7()),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(receipt["outcome"], "refused");
    assert_eq!(receipt["code"], "OBSERVATION_EVIDENCE_UNAVAILABLE");
    assert_eq!(receipt["resolved"], false);
    assert!(unresolved(&pool, broken.conflict).await?);
    assert!(
        stored_local_present(&pool, broken.domain, broken.local_id, &field).await?,
        "a refused rebaseline must not write an absent value"
    );

    // A nullable Site column can carry either absence or an explicit null.
    let field = "time_zone";
    let valid_presence = json!([
        {"field":field,"fingerprint":"f","local_present":false,"local":null,"remote_present":true,"remote":null}
    ]);
    let control = fixture_for_site_field(
        &state,
        &cookie,
        &harness.app,
        "manual_conflict",
        &valid_presence,
        field,
    )
    .await?;
    let prepared = preview(&harness.app, &cookie, control.transport, control.conflict).await?;
    let allowed: Vec<&str> = prepared["allowed_decisions"]
        .as_array()
        .ok_or("allowed")?
        .iter()
        .filter_map(Value::as_str)
        .collect();
    assert!(
        allowed.contains(&"rebaseline"),
        "both explicit presence flags are proven evidence: {prepared}"
    );

    let (status, receipt) = decide(
        &harness.app,
        &cookie,
        control.transport,
        control.conflict,
        &command(
            &prepared,
            &control.fingerprint,
            "rebaseline",
            Uuid::now_v7(),
        ),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(receipt["outcome"], "applied");
    assert_eq!(receipt["resolved"], true);
    let (local_present, local_sql_null, remote_present, remote_sql_null, remote_json_type): (
        bool,
        bool,
        bool,
        bool,
        Option<String>,
    ) = sqlx::query_as(
        "SELECT local_present, local_value IS NULL, remote_present, remote_value IS NULL, \
                 jsonb_typeof(remote_value) \
         FROM sync_live_field \
         WHERE domain_id=$1 AND source_entity='dcim.sites' AND local_id=$2 AND source_field=$3",
    )
    .bind(control.domain)
    .bind(control.local_id)
    .bind(field)
    .fetch_one(&pool)
    .await?;
    assert!(!local_present);
    assert!(local_sql_null, "absence must write SQL NULL");
    assert!(remote_present);
    assert!(!remote_sql_null, "explicit null must not write SQL NULL");
    assert_eq!(remote_json_type.as_deref(), Some("null"));

    let (status, body) = request(
        &harness.app,
        "GET",
        &format!(
            "/api/v1/sync/conflicts/{}?provider_id={}",
            control.conflict, control.transport
        ),
        None,
        Some(&cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let detail: Value = serde_json::from_slice(&body)?;
    assert_eq!(detail["conflict"]["resolved"], true);
    let baseline = detail["baseline"].as_array().ok_or("baseline")?;
    let entry = baseline
        .iter()
        .find(|entry| entry["field"].as_str() == Some(field))
        .ok_or("baseline field")?;
    assert_eq!(entry["local_present"], false);
    assert_eq!(entry.get("local"), Some(&Value::Null));
    assert_eq!(entry["remote_present"], true);
    assert_eq!(entry.get("remote"), Some(&Value::Null));

    isolated_app::shutdown(harness).await?;
    Ok(())
}

/// One local identity whose authority comes only from the policies a test
/// submits. The credential copies the admin hash so login stays a fixture step.
async fn insert_scoped_actor(harness: &isolated_app::Harness) -> TestResult<(Uuid, String)> {
    let user = Uuid::now_v7();
    let username = format!("scoped-{user}");
    let pool = &harness.state.db_pool;
    sqlx::query(
        "INSERT INTO identity_user (id,username,email,status,auth_source) \
         VALUES ($1,$2,$3,'active','local')",
    )
    .bind(user)
    .bind(&username)
    .bind(format!("{username}@test.local"))
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO auth_user_credential (user_id,password_hash,password_changed_at) \
         SELECT $1,c.password_hash,now() FROM auth_user_credential c \
         JOIN identity_user u ON u.id=c.user_id WHERE u.username=$2",
    )
    .bind(user)
    .bind(common::TEST_ADMIN_USERNAME)
    .execute(pool)
    .await?;
    Ok((user, username))
}

/// Submit one policy bound to `user`, preserving the caller's action list.
async fn submit_scoped_policy(
    harness: &isolated_app::Harness,
    user: Uuid,
    mut policy: Value,
) -> TestResult<Uuid> {
    policy["subjects"] = json!([format!("user:{user}")]);
    policy["enabled"] = json!(true);
    let (status, body) = request(
        &harness.app,
        "POST",
        "/api/v1/admin/access-control/policies",
        Some(&policy.to_string()),
        Some(&harness.cookie),
    )
    .await?;
    assert!(status.is_success(), "policy creation: {status} {body:?}");
    let created: Value = serde_json::from_slice(&body)?;
    Ok(Uuid::parse_str(created["id"].as_str().ok_or("policy id")?)?)
}

async fn login_scoped_conflict_reader(
    harness: &isolated_app::Harness,
    source: Uuid,
    objects: &[Uuid],
    additional_policies: &[Value],
) -> TestResult<String> {
    let (user, username) = insert_scoped_actor(harness).await?;
    let mut resources = vec![format!("inventory:source:{source}")];
    resources.extend(objects.iter().map(|id| format!("inventory:{id}")));
    let scoped_read = json!({"name":format!("conflict reader scope {user}"), "effect":"allow",
                            "resource_types":["inventory"], "resources":resources});
    for mut policy in std::iter::once(scoped_read).chain(additional_policies.iter().cloned()) {
        policy["actions"] = json!(["READ"]);
        submit_scoped_policy(harness, user, policy).await?;
    }

    common::login_and_get_cookie(&harness.app, &username, common::TEST_ADMIN_PASSWORD)
        .await
        .ok_or_else(|| "scoped reader login failed".into())
}

/// A principal that may read the source and the native row and may execute and
/// update that row. It is the control behind a link, and each revoked action is
/// removed by one deny policy at a time.
async fn login_link_operator(
    harness: &isolated_app::Harness,
    source: Uuid,
    object: Uuid,
) -> TestResult<(Uuid, String)> {
    let (user, username) = insert_scoped_actor(harness).await?;
    submit_scoped_policy(
        harness,
        user,
        json!({
            "name": format!("link operator read {user}"),
            "effect": "allow",
            "actions": ["READ"],
            "resource_types": ["inventory"],
            "resources": [format!("inventory:source:{source}"), format!("inventory:{object}")],
        }),
    )
    .await?;
    submit_scoped_policy(
        harness,
        user,
        json!({
            "name": format!("link operator execute {user}"),
            "effect": "allow",
            "actions": ["EXECUTE"],
            "resource_types": ["inventory"],
            "resources": ["*"],
        }),
    )
    .await?;
    submit_scoped_policy(
        harness,
        user,
        json!({
            "name": format!("link operator update {user}"),
            "effect": "allow",
            "actions": ["UPDATE"],
            "resource_types": ["inventory"],
            "resources": [format!("inventory:{object}")],
        }),
    )
    .await?;
    let cookie = common::login_and_get_cookie(&harness.app, &username, common::TEST_ADMIN_PASSWORD)
        .await
        .ok_or("link operator login failed")?;
    Ok((user, cookie))
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn scoped_reader_pages_only_bound_conflicts_for_visible_hosts() -> TestResult {
    let harness = isolated_app::harness("pip476_conflict_reader", 36).await?;
    let app = &harness.app;
    let admin = &harness.cookie;
    let pool = &harness.state.db_pool;
    let domain = seed_domain(pool).await?;
    let transport = seed_transport(pool, domain).await?;
    let other_domain = seed_domain(pool).await?;
    let other_transport = seed_transport(pool, other_domain).await?;

    let region = create_inventory_object(
        app,
        admin,
        "regions",
        json!({"name":"Visible region", "slug":"visible-region"}),
    )
    .await?;
    let denied_region = create_inventory_object(
        app,
        admin,
        "regions",
        json!({"name":"Denied region", "slug":"denied-region"}),
    )
    .await?;
    let (device, _) = common::seed_device(pool, "conflict-host").await?;
    let site: Uuid = sqlx::query_scalar("SELECT site_id FROM dcim_device WHERE id=$1")
        .bind(device)
        .fetch_one(pool)
        .await?;
    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL piping.inventory_origin='native'")
        .execute(&mut *tx)
        .await?;
    sqlx::query("UPDATE dcim_site SET region_id=$2 WHERE id=$1")
        .bind(site)
        .bind(region)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;
    let denied_site = create_inventory_object(
        app,
        admin,
        "sites",
        json!({"name":"Denied host site", "status":"active", "region_id":denied_region}),
    )
    .await?;
    let vm = create_inventory_object(
        app,
        admin,
        "virtual_machines",
        json!({"name":"Visible VM", "site_id":site, "status":"active"}),
    )
    .await?;
    let denied_vm = create_inventory_object(
        app,
        admin,
        "virtual_machines",
        json!({"name":"Region denied VM", "site_id":denied_site, "status":"active"}),
    )
    .await?;
    let other_site = create_local_site(app, admin, "Other source site").await?;
    let unbound_site = create_local_site(app, admin, "Previously bound site").await?;

    let seed = |domain_id, entity, local_id: Uuid| async move {
        let key = live_state::LiveKey {
            identity: live_state::LiveIdentity {
                domain_id,
                source_entity: netbox_source(entity),
                entity,
                external_id: Some(local_id.to_string()),
            },
            local_id,
        };
        seed_bound_conflict(
            pool,
            &key,
            "read-fixture",
            "manual_conflict",
            &observation("name"),
            None,
        )
        .await
    };
    let device_conflict = seed(domain, InventoryEntity::Device, device).await?;
    let vm_conflict = seed(domain, InventoryEntity::VirtualMachine, vm).await?;
    let region_denied = seed(domain, InventoryEntity::VirtualMachine, denied_vm).await?;
    let object_denied = seed(domain, InventoryEntity::Site, denied_site).await?;
    let other_conflict = seed(other_domain, InventoryEntity::Site, other_site).await?;
    let unbound = seed(domain, InventoryEntity::Site, unbound_site).await?;
    sqlx::query("DELETE FROM sync_inventory_binding WHERE domain_id=$1 AND local_id=$2")
        .bind(domain)
        .bind(unbound_site)
        .execute(pool)
        .await?;
    // A hidden row must not consume the first slot, even when it sorts first.
    sqlx::query(
        "UPDATE sync_live_conflict SET created_at=(SELECT max(created_at) FROM sync_live_conflict) + interval '1 second' \
         WHERE id=$1",
    )
    .bind(object_denied)
    .execute(pool)
    .await?;

    let reader = login_scoped_conflict_reader(
        &harness,
        transport,
        &[device, vm, denied_vm, denied_site, other_site, unbound_site],
        &[
            json!({"name":"conflict object deny", "effect":"deny",
                   "resource_types":["inventory"], "resources":[format!("inventory:{denied_site}")]}),
            json!({"name":"conflict host read", "effect":"allow",
                   "resource_types":["connection_target"], "resources":["*"]}),
            json!({"name":"conflict host region deny", "effect":"deny",
                   "resource_types":["connection_target"], "resources":["*"],
                   "constraints":{"attributes":{"region_id":denied_region.to_string()}}}),
        ],
    )
    .await?;
    let list = format!("/api/v1/sync/conflicts?provider_id={transport}&limit=1");
    let mut visible = Vec::new();
    for (offset, expected_size) in [1, 1, 0].into_iter().enumerate() {
        let (status, body) = request(
            app,
            "GET",
            &format!("{list}&offset={offset}"),
            None,
            Some(&reader),
        )
        .await?;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        let entries: Vec<Value> = serde_json::from_slice(&body)?;
        assert_eq!(entries.len(), expected_size);
        for entry in entries {
            visible.push(Uuid::parse_str(entry["id"].as_str().ok_or("conflict id")?)?);
        }
    }
    visible.sort_unstable();
    let mut expected = [device_conflict, vm_conflict];
    expected.sort_unstable();
    assert_eq!(visible.as_slice(), &expected);

    for (conflict, object) in [(device_conflict, device), (vm_conflict, vm)] {
        let (status, body) = request(
            app,
            "GET",
            &format!("/api/v1/sync/conflicts/{conflict}?provider_id={transport}"),
            None,
            Some(&reader),
        )
        .await?;
        assert_eq!(status, StatusCode::OK, "{body:?}");
        let detail: Value = serde_json::from_slice(&body)?;
        assert_eq!(detail["conflict"]["local_id"], object.to_string());
    }
    let prepared = preview(app, &reader, transport, vm_conflict).await?;
    assert_eq!(prepared["allowed_decisions"], json!([]));

    for conflict in [object_denied, region_denied, unbound, other_conflict] {
        for (method, suffix) in [("GET", ""), ("POST", "/preview")] {
            let (status, body) = request(
                app,
                method,
                &format!("/api/v1/sync/conflicts/{conflict}{suffix}?provider_id={transport}"),
                None,
                Some(&reader),
            )
            .await?;
            assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
        }
    }
    let (status, body) = request(
        app,
        "GET",
        &format!("/api/v1/sync/conflicts?provider_id={other_transport}"),
        None,
        Some(&reader),
    )
    .await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{body:?}");

    isolated_app::shutdown(harness).await?;
    Ok(())
}

async fn assert_inventory_policy_decision(
    app: &Router,
    admin: &str,
    user_id: &str,
    action: &str,
    resource_id: Option<&str>,
    expected: &str,
) -> TestResult {
    let evaluation = json!({
        "user_id": user_id, "action": action, "resource_type": "inventory", "resource_id": resource_id,
    });
    let (status, body) = request(
        app,
        "POST",
        "/api/v1/admin/access-control/access-evaluations",
        Some(&evaluation.to_string()),
        Some(admin),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let result: Value = serde_json::from_slice(&body)?;
    assert_eq!(result["decision"], expected, "{action} on {resource_id:?}");
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn an_applied_unlink_replays_without_reopening_conflict_evidence() -> TestResult {
    let harness = isolated_app::harness("pip476_unlink_replay", 37).await?;
    let app = &harness.app;
    let admin = &harness.cookie;
    let pool = &harness.state.db_pool;
    let field = first_site_field()?;
    let fixture = fixture(
        &harness.state,
        admin,
        app,
        "manual_conflict",
        &observation(&field),
    )
    .await?;
    let prepared = preview(app, admin, fixture.transport, fixture.conflict).await?;
    let unlink = command(&prepared, &fixture.fingerprint, "unlink", Uuid::now_v7());
    let (status, applied) =
        decide(app, admin, fixture.transport, fixture.conflict, &unlink).await?;
    assert_eq!(status, StatusCode::OK, "{applied}");
    assert_eq!(applied["outcome"], "applied");
    assert_eq!(applied["resolved"], true);

    let (status, replayed) =
        decide(app, admin, fixture.transport, fixture.conflict, &unlink).await?;
    assert_eq!(status, StatusCode::OK, "{replayed}");
    assert_eq!(replayed, applied);
    let reader =
        login_scoped_conflict_reader(&harness, fixture.transport, &[fixture.local_id], &[]).await?;
    let (status, body) = request(app, "GET", "/api/v1/auth/me", None, Some(&reader)).await?;
    assert_eq!(status, StatusCode::OK);
    let reader_session: Value = serde_json::from_slice(&body)?;
    let reader_id = reader_session["user_id"].as_str().ok_or("reader user id")?;
    assert_inventory_policy_decision(app, admin, reader_id, "EXECUTE", None, "deny").await?;
    let (status, _) = decide(app, &reader, fixture.transport, fixture.conflict, &unlink).await?;
    assert_eq!(status, StatusCode::FORBIDDEN);

    assert_eq!(applied["conflict_id"], fixture.conflict.to_string());
    assert_eq!(applied["command_id"], unlink["command_id"]);
    assert_eq!(applied["decision"], "unlink");
    let command_id = applied["command_id"].as_str().ok_or("Unlink command id")?;
    let (actor_kind, actor_user_id, actor_sp_id): (String, Option<Uuid>, Option<Uuid>) =
        sqlx::query_as(
            "SELECT actor_kind, actor_user_id, actor_service_principal_id \
             FROM audit_event \
             WHERE target_type='sync_live_conflict' AND target_id=$1 \
               AND event_type='sync.conflict.decided' AND metadata->>'command_id'=$2",
        )
        .bind(fixture.conflict)
        .bind(command_id)
        .fetch_one(pool)
        .await?;
    assert_eq!(actor_kind, "user");
    assert!(actor_sp_id.is_none());
    let actor_id = actor_user_id
        .filter(|id| !id.is_nil())
        .ok_or("applied Unlink audit has no user identity")?
        .to_string();
    let (status, body) = request(app, "GET", "/api/v1/auth/me", None, Some(admin)).await?;
    assert_eq!(status, StatusCode::OK);
    let actor_session: Value = serde_json::from_slice(&body)?;
    assert_eq!(actor_session["user_id"], actor_id);
    let resource = format!("inventory:{}", fixture.local_id);
    let policies = "/api/v1/admin/access-control/policies";
    for (denied_action, other_action) in [("UPDATE", "DELETE"), ("DELETE", "UPDATE")] {
        let deny = json!({
            "name": format!("unlink replay denies {denied_action}"),
            "effect": "deny", "actions": [denied_action], "resource_types": ["inventory"],
            "subjects": [format!("user:{actor_id}")], "resources": [resource], "enabled": true,
        });
        let (status, body) =
            request(app, "POST", policies, Some(&deny.to_string()), Some(admin)).await?;
        assert_eq!(status, StatusCode::OK);
        let policy: Value = serde_json::from_slice(&body)?;
        let policy_id = policy["id"].as_str().ok_or("deny policy id")?;

        assert_inventory_policy_decision(app, admin, &actor_id, "EXECUTE", None, "allow").await?;
        for (action, expected) in [(denied_action, "deny"), (other_action, "allow")] {
            assert_inventory_policy_decision(
                app,
                admin,
                &actor_id,
                action,
                Some(&resource),
                expected,
            )
            .await?;
        }
        let (status, denied) =
            decide(app, admin, fixture.transport, fixture.conflict, &unlink).await?;
        assert_eq!(status, StatusCode::FORBIDDEN, "{denied_action} denied");
        assert_eq!(denied["code"], "403");
        for key in ["command_id", "outcome", "details"] {
            assert!(denied.get(key).is_none(), "denied replay disclosed {key}");
        }
        let (stored, audit_count): (Value, i64) = sqlx::query_as(
            "SELECT decision_result, (SELECT count(*) FROM audit_event WHERE target_id=$1) \
             FROM sync_live_conflict WHERE id=$1 AND resolved_at IS NOT NULL",
        )
        .bind(fixture.conflict)
        .fetch_one(pool)
        .await?;
        assert_eq!(stored, applied);
        assert_eq!(audit_count, 1, "denied replay must not add conflict audit");
        assert_eq!(outbound_events(pool, fixture.transport).await?, 0);

        let (status, _) = request(
            app,
            "DELETE",
            &format!("{policies}/{policy_id}"),
            None,
            Some(admin),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        let (status, replayed) =
            decide(app, admin, fixture.transport, fixture.conflict, &unlink).await?;
        assert_eq!(status, StatusCode::OK, "{denied_action} restored");
        assert_eq!(replayed, applied);
    }

    let mut changed = unlink;
    changed["expected_revision"] = json!(4);
    let (status, _) = decide(app, admin, fixture.transport, fixture.conflict, &changed).await?;
    assert_eq!(status, StatusCode::NOT_FOUND);
    assert_eq!(
        decided_audit_count(pool, fixture.conflict).await?,
        1,
        "replay does not perform a second mutation"
    );

    for (method, suffix) in [("GET", ""), ("POST", "/preview")] {
        let (status, body) = request(
            app,
            method,
            &format!(
                "/api/v1/sync/conflicts/{}{suffix}?provider_id={}",
                fixture.conflict, fixture.transport
            ),
            None,
            Some(admin),
        )
        .await?;
        assert_eq!(status, StatusCode::NOT_FOUND, "{body:?}");
    }
    let (status, body) = request(
        app,
        "GET",
        &format!(
            "/api/v1/sync/conflicts?provider_id={}&resolved=true",
            fixture.transport
        ),
        None,
        Some(admin),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    assert_eq!(serde_json::from_slice::<Value>(&body)?, json!([]));

    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn addressed_source_domain_deny_hides_conflicts_from_scoped_reader() -> TestResult {
    let harness = isolated_app::harness("pip476_source_domain_read", 38).await?;
    let app = &harness.app;
    let admin = &harness.cookie;
    let pool = &harness.state.db_pool;
    let site = create_local_site(app, admin, "Source policy site").await?;
    let mut sources = Vec::new();
    for name in ["Restricted source VM", "Independent source VM"] {
        let domain = seed_domain(pool).await?;
        let transport = seed_transport(pool, domain).await?;
        let vm = create_inventory_object(
            app,
            admin,
            "virtual_machines",
            json!({"name":name, "site_id":site, "status":"active"}),
        )
        .await?;
        let key = live_state::LiveKey {
            identity: live_state::LiveIdentity {
                domain_id: domain,
                source_entity: netbox_source(InventoryEntity::VirtualMachine),
                entity: InventoryEntity::VirtualMachine,
                external_id: Some(vm.to_string()),
            },
            local_id: vm,
        };
        let conflict = seed_bound_conflict(
            pool,
            &key,
            "source-policy-fixture",
            "manual_conflict",
            &observation("name"),
            None,
        )
        .await?;
        sources.push((domain, transport, vm, conflict));
    }
    let (domain, source, vm, _) = sources[0];
    let (_, other_source, other_vm, _) = sources[1];
    let readable_missing_source = Uuid::now_v7();
    let reader = login_scoped_conflict_reader(
        &harness,
        source,
        &[vm, other_vm],
        &[
            json!({
                "name":"other source and addressed missing source", "effect":"allow",
                "resource_types":["inventory"], "resources":[
                    format!("inventory:source:{other_source}"),
                    format!("inventory:source:{readable_missing_source}"),
                ],
            }),
            json!({"name":"source policy host read", "effect":"allow",
                   "resource_types":["connection_target"], "resources":["*"]}),
        ],
    )
    .await?;

    let (status, body) = request(app, "GET", "/api/v1/auth/me", None, Some(&reader)).await?;
    assert_eq!(status, StatusCode::OK);
    let user: Value = serde_json::from_slice(&body)?;
    let user_id = user["user_id"].as_str().ok_or("reader user id")?;
    for apply_deny in [false, true] {
        if apply_deny {
            let deny = json!({
                "name": "addressed source domain deny", "effect": "deny", "actions": ["READ"],
                "resource_types": ["inventory"], "subjects": [format!("user:{user_id}")],
                "resources": [format!("inventory:source:{source}"), format!("inventory:source:{other_source}")],
                "constraints": { "sync_domain_id": domain }, "enabled": true,
            });
            let (status, _) = request(
                app,
                "POST",
                "/api/v1/admin/access-control/policies",
                Some(&deny.to_string()),
                Some(admin),
            )
            .await?;
            assert!(status.is_success(), "policy creation: {status}");
        }
        for &(_, transport, local_id, conflict) in &sources {
            let list = format!("/api/v1/sync/conflicts?provider_id={transport}");
            let detail = format!("/api/v1/sync/conflicts/{conflict}?provider_id={transport}");
            for (path, is_list) in [(&list, true), (&detail, false)] {
                let (status, body) = request(app, "GET", path, None, Some(&reader)).await?;
                let data: Value = serde_json::from_slice(&body)?;
                if apply_deny && transport == source {
                    assert_eq!(status, StatusCode::FORBIDDEN);
                    assert!(data.is_object());
                    for key in ["baseline", "observation", "conflict", "items", "total"] {
                        assert!(data.get(key).is_none(), "error disclosed {key}");
                    }
                } else {
                    assert_eq!(status, StatusCode::OK);
                    if is_list {
                        assert_eq!(data.as_array().map(Vec::len), Some(1));
                        assert_eq!(data[0]["id"], conflict.to_string());
                    } else {
                        assert_eq!(data["conflict"]["local_id"], local_id.to_string());
                    }
                }
            }
        }
    }

    for (transport, expected) in [
        (Uuid::now_v7(), StatusCode::FORBIDDEN),
        (readable_missing_source, StatusCode::NOT_FOUND),
    ] {
        let (status, _) = request(
            app,
            "GET",
            &format!("/api/v1/sync/conflicts?provider_id={transport}"),
            None,
            Some(&reader),
        )
        .await?;
        assert_eq!(status, expected);
    }

    isolated_app::shutdown(harness).await?;
    Ok(())
}

async fn response_headers(
    app: &Router,
    method: &str,
    uri: &str,
    cookie: Option<&str>,
    bearer: Option<&str>,
) -> TestResult<(StatusCode, HeaderMap, Vec<u8>)> {
    let mut builder = Request::builder().method(method).uri(uri);
    if let Some(cookie) = cookie {
        builder = builder.header("cookie", cookie);
    }
    if let Some(token) = bearer {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    let response = app.clone().oneshot(builder.body(Body::empty())?).await?;
    let status = response.status();
    let headers = response.headers().clone();
    let body = axum::body::to_bytes(response.into_body(), usize::MAX)
        .await?
        .to_vec();
    Ok((status, headers, body))
}

fn cache_control(headers: &HeaderMap) -> Option<&str> {
    headers
        .get(header::CACHE_CONTROL)
        .and_then(|value| value.to_str().ok())
}

fn assert_link_unavailable(status: StatusCode, body: &[u8]) -> TestResult {
    assert_eq!(status, StatusCode::NOT_FOUND);
    let envelope: Value = serde_json::from_slice(body)?;
    assert_eq!(envelope["code"], "NOT_FOUND");
    assert_eq!(envelope["message"], "Discrepancy link unavailable");
    assert!(
        envelope
            .as_object()
            .is_some_and(|fields| fields.keys().all(|key| {
                matches!(
                    key.as_str(),
                    "code" | "message" | "reason_code" | "trace_id"
                )
            }))
    );
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn object_link_requires_current_vm_and_reachable_source_without_sync_writes() -> TestResult {
    let harness = isolated_app::harness("pip476_object_link", 42).await?;
    let app = &harness.app;
    let admin = &harness.cookie;
    let pool = &harness.state.db_pool;
    let domain = seed_domain(pool).await?;
    let transport = seed_transport(pool, domain).await?;
    let region = create_inventory_object(
        app,
        admin,
        "regions",
        json!({"name":"Link region","slug":"link-region"}),
    )
    .await?;
    let site = create_inventory_object(
        app,
        admin,
        "sites",
        json!({"name":"Link site","status":"active","region_id":region}),
    )
    .await?;
    let vm = create_inventory_object(
        app,
        admin,
        "virtual_machines",
        json!({"name":"Link VM","site_id":site,"status":"active"}),
    )
    .await?;
    let key_for = |entity, id| live_state::LiveKey {
        identity: live_state::LiveIdentity {
            domain_id: domain,
            source_entity: netbox_source(entity),
            entity,
            external_id: Some("943".into()),
        },
        local_id: id,
    };
    let old_conflict = seed_bound_conflict(
        pool,
        &key_for(InventoryEntity::Site, site),
        "legacy",
        "manual_conflict",
        &observation("name"),
        None,
    )
    .await?;
    let conflict = seed_bound_conflict(
        pool,
        &key_for(InventoryEntity::VirtualMachine, vm),
        "vm-fence",
        "manual_conflict",
        &observation("name"),
        Some(transport),
    )
    .await?;
    let hidden = login_scoped_conflict_reader(
        &harness, transport, &[vm], &[
            json!({"name":"collection read", "effect":"allow", "resource_types":["inventory"], "resources":["*"]}),
            json!({"name":"host read", "effect":"allow", "resource_types":["connection_target"], "resources":["*"]}),
            json!({"name":"hidden VM region", "effect":"deny", "resource_types":["connection_target"],
                "resources":["*"], "constraints":{"attributes":{"region_id":region}}}),
        ],
    ).await?;
    let token_body = json!({
        "name": "object link token",
        "scopes": [
            {"action":"read","resource_type":"inventory","resource_pattern":format!("inventory:{vm}")},
            {"action":"read","resource_type":"inventory","resource_pattern":format!("inventory:source:{transport}")},
            {"action":"read","resource_type":"connection_target","resource_pattern":"*"},
        ],
    });
    let (status, body) = request(
        app,
        "POST",
        "/api/v1/user/settings/api-tokens",
        Some(&token_body.to_string()),
        Some(admin),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let token_payload: Value = serde_json::from_slice(&body)?;
    let bearer = token_payload["token_value"]
        .as_str()
        .ok_or("issued token missing")?;

    let sync_snapshot = || async {
        sqlx::query_as::<_, (String, String, String, i64, i64)>(
            "SELECT c.xmin::text, s.xmin::text, b.xmin::text,
                    (SELECT count(*) FROM sync_outbound_event),
                    (SELECT count(*) FROM audit_event WHERE event_type='sync.conflict.decided')
             FROM sync_live_conflict c JOIN sync_live_state s USING (domain_id, source_entity, local_id)
             JOIN sync_inventory_binding b USING (domain_id, source_entity, local_id)
             WHERE c.id=$1",
        )
        .bind(conflict)
        .fetch_one(pool)
        .await
    };
    let object_uri = format!("/api/v1/inventory/virtual_machines/{vm}");
    let source_uri = format!("/api/v1/providers/{transport}");
    let conflict_uri = format!("/api/v1/sync/conflicts/{conflict}?provider_id={transport}");
    let link_uri = |object_type, id| {
        format!("/api/v1/sync/conflicts/object-link?object_type={object_type}&object_id={id}")
    };
    let vm_link = link_uri("virtualization.virtualmachine", vm);
    let unauth = response_headers(app, "GET", &vm_link, None, None).await?;
    assert_eq!(unauth.0, StatusCode::UNAUTHORIZED);
    assert_eq!(cache_control(&unauth.1), Some("no-store"));
    let malformed = "/api/v1/sync/conflicts/object-link?object_type=dcim.site&object_id=not-a-uuid";
    let invalid = response_headers(app, "GET", malformed, Some(admin), None).await?;
    assert_eq!(invalid.0, StatusCode::BAD_REQUEST);
    assert_eq!(cache_control(&invalid.1), Some("no-store"));
    let (status, body) = request(app, "GET", &vm_link, None, Some(admin)).await?;
    assert_eq!(status, StatusCode::OK);
    let first_links: Value = serde_json::from_slice(&body)?;
    let first_items = first_links
        .as_array()
        .ok_or("object-link must answer a list")?;
    assert_eq!(first_items.len(), 1);
    assert_eq!(first_items[0]["provider_id"], transport.to_string());
    assert_eq!(first_items[0]["conflict_id"], conflict.to_string());
    assert!(first_items[0]["provider_name"].is_string());
    let (status, headers, _) = response_headers(app, "GET", &vm_link, Some(admin), None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cache_control(&headers), Some("no-store"));
    for uri in [&source_uri, &conflict_uri] {
        assert_eq!(
            request(app, "GET", uri, None, Some(admin)).await?.0,
            StatusCode::OK
        );
    }

    assert_eq!(
        request(app, "GET", &object_uri, None, Some(&hidden))
            .await?
            .0,
        StatusCode::NOT_FOUND
    );
    let (status, body) = request(app, "GET", &vm_link, None, Some(&hidden)).await?;
    assert_link_unavailable(status, &body)?;
    for (uri, expected) in [
        (&object_uri, StatusCode::OK),
        (&conflict_uri, StatusCode::OK),
        (&source_uri, StatusCode::FORBIDDEN),
    ] {
        assert_eq!(
            common::request_with_auth(app, "GET", uri, None, None, Some(bearer))
                .await?
                .0,
            expected
        );
    }
    let (status, body) =
        common::request_with_auth(app, "GET", &vm_link, None, None, Some(bearer)).await?;
    assert_link_unavailable(status, &body)?;

    for uri in [
        link_uri("dcim.site", site),
        link_uri("dcim.site", vm),
        link_uri("virtualization.virtualmachine", Uuid::now_v7()),
    ] {
        let (status, headers, _) = response_headers(app, "GET", &uri, Some(admin), None).await?;
        assert_eq!(status, StatusCode::NOT_FOUND);
        assert_eq!(cache_control(&headers), Some("no-store"));
        let (status, body) = request(app, "GET", &uri, None, Some(admin)).await?;
        assert_link_unavailable(status, &body)?;
    }
    // Two sources record a discrepancy on one native VM. A reader scoped to the
    // second source still receives its link when the first source is unreadable.
    let other_domain = seed_domain(pool).await?;
    let other_transport = seed_transport(pool, other_domain).await?;
    let other_conflict = seed_bound_conflict(
        pool,
        &live_state::LiveKey {
            identity: live_state::LiveIdentity {
                domain_id: other_domain,
                source_entity: netbox_source(InventoryEntity::VirtualMachine),
                entity: InventoryEntity::VirtualMachine,
                external_id: Some("944".into()),
            },
            local_id: vm,
        },
        "vm-fence-other",
        "manual_conflict",
        &observation("name"),
        Some(other_transport),
    )
    .await?;
    let (left_name, right_name): (String, String) = sqlx::query_as(
        "SELECT \
         (SELECT name FROM sync_provider WHERE id = $1), \
         (SELECT name FROM sync_provider WHERE id = $2)",
    )
    .bind(transport)
    .bind(other_transport)
    .fetch_one(pool)
    .await?;
    let (status, body) = request(app, "GET", &vm_link, None, Some(admin)).await?;
    assert_eq!(status, StatusCode::OK);
    let admin_links: Value = serde_json::from_slice(&body)?;
    assert_eq!(
        admin_links.as_array().map(Vec::len),
        Some(2),
        "both allowed source signatures of one native row are available"
    );
    let admin_rendered = admin_links.to_string();
    assert!(admin_rendered.contains(&conflict.to_string()));
    assert!(admin_rendered.contains(&other_conflict.to_string()));
    assert!(admin_rendered.contains(&left_name));
    assert!(admin_rendered.contains(&right_name));
    // A restricted reader: a lawful collection grant plus an explicit
    // source-A deny constrained to A's persisted `sync_domain_id`. The deny
    // attribute comes from `ensure_source_resource`; the native VM and the
    // collection carry no such domain, so only source A is denied.
    let restricted = login_scoped_conflict_reader(
        &harness,
        other_transport,
        &[vm],
        &[
            json!({
                "name": format!("inventory collection {}", Uuid::now_v7()),
                "effect": "allow", "resource_types": ["inventory"], "resources": ["*"]
            }),
            json!({
                "name": format!("source policy host read {}", Uuid::now_v7()),
                "effect": "allow", "resource_types": ["connection_target"], "resources": ["*"]
            }),
        ],
    )
    .await?;
    let (status, body) = request(app, "GET", "/api/v1/auth/me", None, Some(&restricted)).await?;
    assert_eq!(status, StatusCode::OK);
    let restricted_identity: Value = serde_json::from_slice(&body)?;
    let restricted_user = restricted_identity["user_id"]
        .as_str()
        .ok_or("restricted user id")?;
    let deny = json!({
        "name": format!("deny first source {}", Uuid::now_v7()),
        "effect": "deny", "actions": ["READ"],
        "resource_types": ["inventory"],
        "subjects": [format!("user:{restricted_user}")],
        "resources": [format!("inventory:source:{transport}")],
        "constraints": { "sync_domain_id": domain },
        "enabled": true,
    });
    let (status, _) = request(
        app,
        "POST",
        "/api/v1/admin/access-control/policies",
        Some(&deny.to_string()),
        Some(admin),
    )
    .await?;
    assert!(status.is_success(), "deny policy creation: {status}");

    let other_conflict_uri =
        format!("/api/v1/sync/conflicts/{other_conflict}?provider_id={other_transport}");
    assert_eq!(
        request(app, "GET", &other_conflict_uri, None, Some(&restricted))
            .await?
            .0,
        StatusCode::OK,
        "the restricted reader reads source B"
    );
    assert_eq!(
        request(app, "GET", &conflict_uri, None, Some(&restricted))
            .await?
            .0,
        StatusCode::FORBIDDEN,
        "the domain-scoped deny refuses source A"
    );
    let (status, body) = request(app, "GET", &vm_link, None, Some(&restricted)).await?;
    assert_eq!(status, StatusCode::OK);
    let restricted_links: Value = serde_json::from_slice(&body)?;
    let restricted_items = restricted_links
        .as_array()
        .ok_or("object-link must answer a list")?;
    assert_eq!(
        restricted_items.len(),
        1,
        "the denied first source must not hide the reachable second link"
    );
    assert_eq!(
        restricted_items[0]["provider_id"],
        other_transport.to_string()
    );
    assert_eq!(
        restricted_items[0]["conflict_id"],
        other_conflict.to_string()
    );
    assert_eq!(restricted_items[0]["provider_name"], right_name);
    let restricted_rendered = restricted_links.to_string();
    assert!(!restricted_rendered.contains(&conflict.to_string()));
    assert!(!restricted_rendered.contains(&transport.to_string()));
    assert!(!restricted_rendered.contains(&left_name));
    assert!(
        !restricted_rendered.contains(&old_conflict.to_string()),
        "no metadata of the denied first source reaches the actor"
    );

    let before = sync_snapshot().await?;
    assert!(unresolved(pool, old_conflict).await?);
    assert_eq!(before, sync_snapshot().await?);

    // Retire the second source before the old single-link assertions: this test
    // then addresses only the first source's stale slot.
    sqlx::query("DELETE FROM sync_live_conflict WHERE id=$1")
        .bind(other_conflict)
        .execute(pool)
        .await?;
    sqlx::query(
        "DELETE FROM sync_live_state \
         WHERE domain_id=$1 AND source_entity=$2 AND local_id=$3",
    )
    .bind(other_domain)
    .bind(InventoryEntity::VirtualMachine.source_key())
    .bind(vm)
    .execute(pool)
    .await?;
    sqlx::query(
        "DELETE FROM sync_inventory_binding \
         WHERE domain_id=$1 AND source_entity=$2 AND local_id=$3",
    )
    .bind(other_domain)
    .bind(InventoryEntity::VirtualMachine.source_key())
    .bind(vm)
    .execute(pool)
    .await?;

    // Same IDs and fingerprint, but a new slot revision: the old observation
    // must not identify the current binding even if it is still unresolved.
    sqlx::query("UPDATE sync_live_state SET sync_revision=sync_revision+1 WHERE domain_id=$1 AND local_id=$2")
        .bind(domain).bind(vm).execute(pool).await?;
    let (status, body) = request(app, "GET", &vm_link, None, Some(admin)).await?;
    assert_link_unavailable(status, &body)?;
    assert!(unresolved(pool, conflict).await?);
    isolated_app::shutdown(harness).await?;
    Ok(())
}

/// Identity/state evidence a binding-preparation read must leave byte-identical.
async fn binding_preparation_snapshot(
    pool: &PgPool,
    domain: Uuid,
    local_id: Uuid,
) -> TestResult<(String, String, i64, i64)> {
    Ok(sqlx::query_as(
        "SELECT b.xmin::text, s.xmin::text, \
                (SELECT count(*) FROM sync_outbound_event), \
                (SELECT count(*) FROM sync_live_conflict) \
         FROM sync_inventory_binding b \
         JOIN sync_live_state s USING (domain_id, source_entity, local_id) \
         WHERE b.domain_id=$1 AND b.local_id=$2",
    )
    .bind(domain)
    .bind(local_id)
    .fetch_one(pool)
    .await?)
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn binding_preparation_shows_stored_pair_and_refuses_unsupported_action() -> TestResult {
    let harness = isolated_app::harness("pip467_matching_preview", 37).await?;
    let app = &harness.app;
    let admin = &harness.cookie;
    let pool = &harness.state.db_pool;
    let fixture = fixture(
        &harness.state,
        admin,
        app,
        "manual_conflict",
        &observation("name"),
    )
    .await?;
    let external_id: String = sqlx::query_scalar(
        "SELECT external_id FROM sync_inventory_binding \
         WHERE domain_id=$1 AND source_entity='dcim.sites' AND target_entity=$2 AND local_id=$3",
    )
    .bind(fixture.domain)
    .bind("piping.inventory.site")
    .bind(fixture.local_id)
    .fetch_one(pool)
    .await?;

    // A second typed object is setup, not a preview effect.
    let other = create_local_site(app, admin, &format!("unbound-{}", unique_suffix())).await?;

    // A denied native row and a denied source transport each have their own
    // principal; setup happens before the no-write snapshot.
    let native_denied = login_scoped_conflict_reader(
        &harness,
        fixture.transport,
        &[fixture.local_id],
        &[json!({
            "name": format!("deny matching object {}", Uuid::now_v7()),
            "effect": "deny",
            "resource_types": ["inventory"],
            "resources": [format!("inventory:{}", fixture.local_id)],
        })],
    )
    .await?;
    let source_denied = login_scoped_conflict_reader(
        &harness,
        fixture.transport,
        &[fixture.local_id],
        &[json!({
            "name": format!("deny matching source {}", Uuid::now_v7()),
            "effect": "deny",
            "resource_types": ["inventory"],
            "resources": [format!("inventory:source:{}", fixture.transport)],
            "constraints": { "sync_domain_id": fixture.domain },
        })],
    )
    .await?;

    // A stored binding without live state is valid preparation input: recorded
    // with a null revision, still without remote-incarnation or command promise.
    let null_revision_site =
        create_local_site(app, admin, &format!("null-revision-{}", unique_suffix())).await?;
    let null_external = format!("null-revision-{}", unique_suffix());
    sqlx::query(
        "INSERT INTO sync_inventory_binding \
         (domain_id, source_entity, external_id, target_entity, local_id) \
         VALUES ($1, 'dcim.sites', $2, 'piping.inventory.site', $3)",
    )
    .bind(fixture.domain)
    .bind(&null_external)
    .bind(null_revision_site)
    .execute(pool)
    .await?;
    let null_live_before: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM sync_live_state WHERE domain_id=$1 AND local_id=$2",
    )
    .bind(fixture.domain)
    .bind(null_revision_site)
    .fetch_one(pool)
    .await?;
    assert_eq!(
        null_live_before, 0,
        "null-revision fixture has no live state"
    );
    let null_xmin_before: String = sqlx::query_scalar(
        "SELECT xmin::text FROM sync_inventory_binding \
         WHERE domain_id=$1 AND source_entity='dcim.sites' \
           AND external_id=$2 AND target_entity='piping.inventory.site' AND local_id=$3",
    )
    .bind(fixture.domain)
    .bind(&null_external)
    .bind(null_revision_site)
    .fetch_one(pool)
    .await?;

    let before = binding_preparation_snapshot(pool, fixture.domain, fixture.local_id).await?;
    let binding_uri = |provider_id: Uuid,
                       source_entity: &str,
                       external_id: &str,
                       object_type: &str,
                       object_id: Uuid| {
        format!(
            "/api/v1/sync/binding-preparation?provider_id={}&source_entity={}&external_id={}&object_type={}&object_id={}",
            provider_id, source_entity, external_id, object_type, object_id
        )
    };

    let exact_uri = binding_uri(
        fixture.transport,
        "dcim.sites",
        &external_id,
        "dcim.site",
        fixture.local_id,
    );
    let (status, body) = request(app, "GET", &exact_uri, None, Some(admin)).await?;
    assert_eq!(status, StatusCode::OK);
    let confirmed: Value = serde_json::from_slice(&body)?;
    assert_eq!(confirmed["status"], "recorded");
    assert_eq!(confirmed["reason"], "stored_binding_with_active_state");
    assert_eq!(
        confirmed["binding"]["domain_id"],
        fixture.domain.to_string()
    );
    assert_eq!(confirmed["binding"]["source_entity"], "dcim.sites");
    assert_eq!(confirmed["binding"]["external_id"], external_id);
    assert_eq!(
        confirmed["binding"]["target_entity"],
        "piping.inventory.site"
    );
    assert_eq!(
        confirmed["binding"]["local_id"],
        fixture.local_id.to_string()
    );
    assert_eq!(confirmed["binding"]["sync_revision"], 3);
    assert_eq!(
        confirmed["binding"]["mapping_fingerprint"],
        fixture.fingerprint
    );
    assert_eq!(confirmed["binding"]["lifecycle"], "active");
    assert_eq!(confirmed["incarnation"]["status"], "unverified");
    assert_eq!(
        confirmed["incarnation"]["possible"]
            .as_array()
            .map(Vec::len),
        Some(4)
    );
    assert!(confirmed["ceilings"].is_object());
    assert_eq!(confirmed["action"]["status"], "already_bound");
    assert!(confirmed["action"]["reason"].is_null());

    let null_uri = binding_uri(
        fixture.transport,
        "dcim.sites",
        &null_external,
        "dcim.site",
        null_revision_site,
    );
    let (status, body) = request(app, "GET", &null_uri, None, Some(admin)).await?;
    assert_eq!(status, StatusCode::OK);
    let null_revision: Value = serde_json::from_slice(&body)?;
    assert_eq!(null_revision["status"], "recorded");
    assert_eq!(null_revision["reason"], "stored_binding_without_live_state");
    assert!(null_revision["binding"]["sync_revision"].is_null());
    assert!(null_revision["binding"]["mapping_fingerprint"].is_null());
    assert_eq!(null_revision["incarnation"]["status"], "unverified");
    assert_eq!(null_revision["action"]["status"], "already_bound");
    let null_live_after: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM sync_live_state WHERE domain_id=$1 AND local_id=$2",
    )
    .bind(fixture.domain)
    .bind(null_revision_site)
    .fetch_one(pool)
    .await?;
    assert_eq!(
        null_live_after, null_live_before,
        "preparation must not create live state"
    );
    let null_xmin_after: String = sqlx::query_scalar(
        "SELECT xmin::text FROM sync_inventory_binding \
         WHERE domain_id=$1 AND source_entity='dcim.sites' \
           AND external_id=$2 AND target_entity='piping.inventory.site' AND local_id=$3",
    )
    .bind(fixture.domain)
    .bind(&null_external)
    .bind(null_revision_site)
    .fetch_one(pool)
    .await?;
    assert_eq!(
        null_xmin_after, null_xmin_before,
        "preparation must not mutate the binding"
    );

    let generic_unverified = |body: &[u8]| -> TestResult<Value> {
        let value: Value = serde_json::from_slice(body)?;
        assert_eq!(value["status"], "unverified");
        assert_eq!(value["reason"], "stored_binding_not_found");
        assert!(value["binding"].is_null());
        assert!(value["incarnation"].is_null());
        assert!(value["ceilings"].is_null());
        assert!(value["action"].is_null());
        Ok(value)
    };

    // A visible native row without the requested binding is an inspected
    // unknown: it explains why no command is offered, without naming another
    // row or count and without pretending the remote incarnation is known.
    let (status, body) = request(
        app,
        "GET",
        &binding_uri(
            fixture.transport,
            "dcim.sites",
            &external_id,
            "dcim.site",
            other,
        ),
        None,
        Some(admin),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let inspected: Value = serde_json::from_slice(&body)?;
    assert_eq!(inspected["status"], "unverified");
    assert_eq!(inspected["reason"], "stored_binding_not_found");
    assert!(inspected["binding"].is_null());
    assert_eq!(inspected["incarnation"]["status"], "unverified");
    assert_eq!(
        inspected["incarnation"]["possible"]
            .as_array()
            .map(Vec::len),
        Some(4)
    );
    assert!(inspected["ceilings"].is_object());
    assert_eq!(inspected["action"]["status"], "unavailable");
    let link_authority = inspected["ceilings"]["link"]
        .as_bool()
        .ok_or("link ceiling")?;
    assert_eq!(
        inspected["action"]["reason"],
        if link_authority {
            "command_not_supported"
        } else {
            "insufficient_authority"
        }
    );
    let rendered = inspected.to_string();
    assert!(!rendered.contains(&other.to_string()));
    assert!(!rendered.contains(&fixture.local_id.to_string()));
    assert!(!rendered.contains(&external_id));

    // The same typed object with another external identity is the same
    // inspected-unknown shape.
    let (status, body) = request(
        app,
        "GET",
        &binding_uri(
            fixture.transport,
            "dcim.sites",
            "not-bound",
            "dcim.site",
            fixture.local_id,
        ),
        None,
        Some(admin),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let other_external: Value = serde_json::from_slice(&body)?;
    assert_eq!(other_external["status"], "unverified");
    assert!(other_external["binding"].is_null());
    assert_eq!(other_external["action"]["status"], "unavailable");
    assert!(
        !other_external
            .to_string()
            .contains(&fixture.local_id.to_string())
    );
    assert!(!other_external.to_string().contains(&external_id));

    // A matching UUID under another native type is never identity. This is the
    // canonical hidden/missing body: no binding, incarnation, ceilings or action.
    let (status, body) = request(
        app,
        "GET",
        &binding_uri(
            fixture.transport,
            "dcim.sites",
            &external_id,
            "dcim.device",
            fixture.local_id,
        ),
        None,
        Some(admin),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let hidden: Value = generic_unverified(&body)?;
    let hidden_bytes = body;
    assert!(!hidden.to_string().contains(&fixture.local_id.to_string()));
    assert!(!hidden.to_string().contains(&external_id));

    // A denied native row is indistinguishable from a missing binding.
    let (status, body) = request(app, "GET", &exact_uri, None, Some(&native_denied)).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, hidden_bytes);

    // A denied source transport and a missing source transport have the same
    // unverified response; neither reveals the transport's existence.
    let (status, body) = request(app, "GET", &exact_uri, None, Some(&source_denied)).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, hidden_bytes);
    let missing_source = Uuid::now_v7();
    let (status, body) = request(
        app,
        "GET",
        &binding_uri(
            missing_source,
            "dcim.sites",
            &external_id,
            "dcim.site",
            fixture.local_id,
        ),
        None,
        Some(admin),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, hidden_bytes);

    // A Tenant request carrying a Site UUID is not identity: the typed source
    // kind, native type and native row must agree before any binding read.
    let (status, body) = request(
        app,
        "GET",
        &binding_uri(
            fixture.transport,
            "tenancy.tenants",
            &external_id,
            "tenancy.tenant",
            fixture.local_id,
        ),
        None,
        Some(admin),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(body, hidden_bytes);

    // PVE QEMU and LXC kinds are not in this NetBox provider's source
    // catalogue. The same VMID under either kind is a readable capability
    // refusal, never a candidate.
    for kind in ["pve.qemu-vms", "pve.lxc-containers"] {
        let (status, body) = request(
            app,
            "GET",
            &binding_uri(fixture.transport, kind, "101", kind, fixture.local_id),
            None,
            Some(admin),
        )
        .await?;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        let rendered = String::from_utf8_lossy(&body);
        assert!(
            rendered.contains("binding_preparation:unsupported_source_kind"),
            "PVE kind must be a precise refusal: {rendered}"
        );
        assert!(!rendered.contains(&fixture.local_id.to_string()));
    }

    let after = binding_preparation_snapshot(pool, fixture.domain, fixture.local_id).await?;
    assert_eq!(
        before, after,
        "read-only binding preparation must not write binding, state, conflict or outbox rows"
    );

    isolated_app::shutdown(harness).await?;
    Ok(())
}

/// The addressed domain READ is the binding gate, not native facets alone. A
/// source and native facets may stay visible while a domain-scoped READ deny
/// still hides the binding and conflict evidence exactly like a missing pair.
#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn binding_preparation_requires_addressed_domain_read() -> TestResult {
    let harness = isolated_app::harness("pip467_addressed_read", 38).await?;
    let app = &harness.app;
    let admin = &harness.cookie;
    let pool = &harness.state.db_pool;
    let fixture = fixture(
        &harness.state,
        admin,
        app,
        "manual_conflict",
        &observation("name"),
    )
    .await?;
    let external_id: String = sqlx::query_scalar(
        "SELECT external_id FROM sync_inventory_binding \
         WHERE domain_id=$1 AND source_entity='dcim.sites' AND target_entity=$2 AND local_id=$3",
    )
    .bind(fixture.domain)
    .bind("piping.inventory.site")
    .bind(fixture.local_id)
    .fetch_one(pool)
    .await?;
    let binding_uri = |provider_id: Uuid,
                       source_entity: &str,
                       external_id: &str,
                       object_type: &str,
                       object_id: Uuid| {
        format!(
            "/api/v1/sync/binding-preparation?provider_id={}&source_entity={}&external_id={}&object_type={}&object_id={}",
            provider_id, source_entity, external_id, object_type, object_id
        )
    };
    let exact_uri = binding_uri(
        fixture.transport,
        "dcim.sites",
        &external_id,
        "dcim.site",
        fixture.local_id,
    );

    // Ordinary visible pair: the stored binding is recorded.
    let (status, body) = request(app, "GET", &exact_uri, None, Some(admin)).await?;
    assert_eq!(status, StatusCode::OK);
    let recorded: Value = serde_json::from_slice(&body)?;
    assert_eq!(recorded["status"], "recorded");
    assert_eq!(
        recorded["binding"]["local_id"],
        fixture.local_id.to_string()
    );

    // The source stays readable; only the addressed READ in its stored domain is
    // denied. The native facets are intentionally not the binding read proof.
    let addressed_denied = login_scoped_conflict_reader(
        &harness,
        fixture.transport,
        &[fixture.local_id],
        &[
            json!({
                "name": format!("collection read for addressed control {}", Uuid::now_v7()),
                "effect": "allow",
                "resource_types": ["inventory"],
                "resources": ["*"],
            }),
            json!({
                "name": format!("deny addressed native in domain {}", Uuid::now_v7()),
                "effect": "deny",
                "resource_types": ["inventory"],
                "resources": [format!("inventory:{}", fixture.local_id)],
                "constraints": { "sync_domain_id": fixture.domain },
            }),
        ],
    )
    .await?;
    assert_eq!(
        request(
            app,
            "GET",
            &format!("/api/v1/providers/{}", fixture.transport),
            None,
            Some(&addressed_denied),
        )
        .await?
        .0,
        StatusCode::OK,
        "the source must remain readable"
    );
    assert_eq!(
        request(
            app,
            "GET",
            &format!("/api/v1/inventory/sites/{}", fixture.local_id),
            None,
            Some(&addressed_denied),
        )
        .await?
        .0,
        StatusCode::OK,
        "the native object must remain readable for this control"
    );

    let before = binding_preparation_snapshot(pool, fixture.domain, fixture.local_id).await?;
    let (status, denied_body) =
        request(app, "GET", &exact_uri, None, Some(&addressed_denied)).await?;
    assert_eq!(status, StatusCode::OK);
    let denied: Value = serde_json::from_slice(&denied_body)?;
    assert_eq!(denied["status"], "unverified");
    assert_eq!(denied["reason"], "stored_binding_not_found");
    assert!(denied["binding"].is_null());
    assert!(denied["incarnation"].is_null());
    assert!(denied["ceilings"].is_null());
    assert!(denied["action"].is_null());
    let denied_text = String::from_utf8_lossy(&denied_body);
    assert!(!denied_text.contains(&fixture.local_id.to_string()));
    assert!(!denied_text.contains(&external_id));

    // A missing source of the same typed shape is byte-identical.
    let missing_source = Uuid::now_v7();
    let (status, missing_body) = request(
        app,
        "GET",
        &binding_uri(
            missing_source,
            "dcim.sites",
            &external_id,
            "dcim.site",
            fixture.local_id,
        ),
        None,
        Some(admin),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(denied_body, missing_body);

    // The same addressed deny hides conflict evidence from the direct consumer.
    let conflict_uri = format!(
        "/api/v1/sync/conflicts/{}?provider_id={}",
        fixture.conflict, fixture.transport
    );
    let (status, conflict_body) =
        request(app, "GET", &conflict_uri, None, Some(&addressed_denied)).await?;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let conflict_text = String::from_utf8_lossy(&conflict_body);
    assert!(!conflict_text.contains(&fixture.conflict.to_string()));
    assert!(!conflict_text.contains(&fixture.local_id.to_string()));

    let after = binding_preparation_snapshot(pool, fixture.domain, fixture.local_id).await?;
    assert_eq!(
        before, after,
        "addressed-read refusal must not write binding, state, conflict or outbox rows"
    );

    isolated_app::shutdown(harness).await?;
    Ok(())
}

/// A scoped READ policy for one preview caller. The base reader scope already
/// grants the source; this adds an allow or a deny for one resource.
fn scoped_reader_policy(
    label: String,
    effect: &str,
    resources: Vec<String>,
    sync_domain_id: Option<Uuid>,
) -> Value {
    let mut policy = json!({
        "name": label,
        "effect": effect,
        "resource_types": ["inventory"],
        "resources": resources,
    });
    if let Some(domain) = sync_domain_id {
        policy["constraints"] = json!({ "sync_domain_id": domain });
    }
    policy
}

async fn get_status(app: &Router, uri: &str, cookie: &str) -> TestResult<StatusCode> {
    Ok(request(app, "GET", uri, None, Some(cookie)).await?.0)
}

fn error_identity(body: &[u8]) -> TestResult<(String, String)> {
    let envelope: Value = serde_json::from_slice(body)?;
    Ok((
        envelope["code"].as_str().ok_or("error code")?.to_owned(),
        envelope["message"]
            .as_str()
            .ok_or("error message")?
            .to_owned(),
    ))
}

async fn token_bookkeeping(
    pool: &PgPool,
    token_id: Uuid,
) -> TestResult<(String, Option<chrono::DateTime<Utc>>, chrono::DateTime<Utc>)> {
    Ok(sqlx::query_as(
        "SELECT xmin::text, last_used_at, updated_at FROM auth_user_api_token WHERE id=$1",
    )
    .bind(token_id)
    .fetch_one(pool)
    .await?)
}

async fn preview_reader(
    harness: &isolated_app::Harness,
    transport: Uuid,
    policies: &[Value],
) -> TestResult<String> {
    login_scoped_conflict_reader(harness, transport, &[], policies).await
}

/// One compact JSONB snapshot of everything a replacement preview must leave
/// unchanged: previous binding and live revision, both target rows, the
/// occupied target's binding, and the domain/outbox counts.
async fn replacement_preview_snapshot(
    pool: &PgPool,
    domain: Uuid,
    previous: Uuid,
    free: Uuid,
    occupied: Uuid,
) -> TestResult<Value> {
    Ok(sqlx::query_scalar(
        "SELECT jsonb_build_object( \
            'previous_binding', (SELECT jsonb_build_object('xmin', xmin::text, 'row', to_jsonb(b)) FROM sync_inventory_binding b WHERE b.domain_id=$1 AND b.target_entity='piping.inventory.site' AND b.local_id=$2), \
            'previous_live', (SELECT jsonb_build_object('xmin', xmin::text, 'revision', sync_revision) FROM sync_live_state WHERE domain_id=$1 AND source_entity='dcim.sites' AND local_id=$2), \
            'previous_native', (SELECT xmin::text FROM dcim_site WHERE id=$2), \
            'free_native', (SELECT xmin::text FROM dcim_site WHERE id=$3), \
            'free_bindings', (SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1 AND target_entity='piping.inventory.site' AND local_id=$3), \
            'free_live_states', (SELECT count(*) FROM sync_live_state WHERE domain_id=$1 AND source_entity='dcim.sites' AND local_id=$3), \
            'occupied_binding', (SELECT jsonb_build_object('xmin', xmin::text, 'row', to_jsonb(b)) FROM sync_inventory_binding b WHERE b.domain_id=$1 AND b.target_entity='piping.inventory.site' AND b.local_id=$4), \
            'occupied_live', (SELECT jsonb_build_object('xmin', xmin::text, 'revision', sync_revision, 'fingerprint', mapping_fingerprint) FROM sync_live_state WHERE domain_id=$1 AND source_entity='dcim.sites' AND local_id=$4), \
            'occupied_native', (SELECT xmin::text FROM dcim_site WHERE id=$4), \
            'bindings', (SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1), \
            'live_states', (SELECT count(*) FROM sync_live_state WHERE domain_id=$1), \
            'conflicts', (SELECT count(*) FROM sync_live_conflict WHERE domain_id=$1), \
            'fields', (SELECT count(*) FROM sync_live_field WHERE domain_id=$1), \
            'outbound', (SELECT count(*) FROM sync_outbound_event) \
        )",
    )
    .bind(domain)
    .bind(previous)
    .bind(free)
    .bind(occupied)
    .fetch_one(pool)
    .await?)
}

/// A replacement preview names the stored previous pair and a requested
/// same-type successor, and offers no command. A READ-only caller gets it for a
/// free target and for an already-bound target; every unverifiable side or
/// source keeps the same generic body, including a side hidden only from inventory.
#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn binding_preparation_replacement_preview_is_read_only_and_generic() -> TestResult {
    let harness = isolated_app::harness("pip467_replacement_preview", 41).await?;
    let app = &harness.app;
    let admin = &harness.cookie;
    let pool = &harness.state.db_pool;
    let fixture = fixture(
        &harness.state,
        admin,
        app,
        "manual_conflict",
        &observation("name"),
    )
    .await?;
    let previous = fixture.local_id;
    let external_id: String = sqlx::query_scalar(
        "SELECT external_id FROM sync_inventory_binding \
         WHERE domain_id=$1 AND source_entity='dcim.sites' \
           AND target_entity='piping.inventory.site' AND local_id=$2",
    )
    .bind(fixture.domain)
    .bind(previous)
    .fetch_one(pool)
    .await?;
    let free =
        create_local_site(app, admin, &format!("replacement-free-{}", unique_suffix())).await?;
    let occupied = create_local_site(
        app,
        admin,
        &format!("replacement-occupied-{}", unique_suffix()),
    )
    .await?;
    // The occupied target already reaches the source under another identity.
    // It proves the preview is not a target-availability check and that the
    // other external identity never leaks.
    let foreign_external = format!("foreign-{}", unique_suffix());
    sqlx::query(
        "INSERT INTO sync_inventory_binding \
         (domain_id, source_entity, external_id, target_entity, local_id) \
         VALUES ($1, 'dcim.sites', $2, 'piping.inventory.site', $3)",
    )
    .bind(fixture.domain)
    .bind(&foreign_external)
    .bind(occupied)
    .execute(pool)
    .await?;
    // The occupied target has its own live revision and fingerprint; neither
    // may appear on the proposed pair.
    let occupied_fingerprint = format!("occupied-fingerprint-{}", unique_suffix());
    sqlx::query(
        "INSERT INTO sync_live_state \
         (domain_id, source_entity, local_id, target_entity, external_id, \
          mapping_fingerprint, lifecycle, local_generation, sync_revision) \
         VALUES ($1, 'dcim.sites', $2, 'piping.inventory.site', $3, $4, 'active', 0, 41)",
    )
    .bind(fixture.domain)
    .bind(occupied)
    .bind(&foreign_external)
    .bind(&occupied_fingerprint)
    .execute(pool)
    .await?;

    // A PAT readable for the source and current row only: the proposed target
    // is out of scope, so the preview must not return a partial pair.
    let token_body = json!({
        "name": format!("replacement preview PAT {}", Uuid::now_v7()),
        "scopes": [
            {"action":"read","resource_type":"inventory",
             "resource_pattern":format!("inventory:source:{}", fixture.transport)},
            {"action":"read","resource_type":"inventory",
             "resource_pattern":format!("inventory:{previous}")},
        ],
    });
    let (status, body) = request(
        app,
        "POST",
        "/api/v1/user/settings/api-tokens",
        Some(&token_body.to_string()),
        Some(admin),
    )
    .await?;
    assert_eq!(status, StatusCode::CREATED);
    let issued: Value = serde_json::from_slice(&body)?;
    let token_id = Uuid::parse_str(issued["id"].as_str().ok_or("token id")?)?;
    let pat = issued["token_value"].as_str().ok_or("token value")?;
    let allow =
        |label: &str| scoped_reader_policy(label.to_owned(), "allow", vec!["*".into()], None);
    let deny = |label: &str, id: Uuid, domain: Option<Uuid>| {
        scoped_reader_policy(
            label.to_owned(),
            "deny",
            vec![format!("inventory:{id}")],
            domain,
        )
    };
    let reader_policy = format!("replacement reader {}", unique_suffix());
    let reader = preview_reader(&harness, fixture.transport, &[allow(&reader_policy)]).await?;
    let invisible = preview_reader(
        &harness,
        fixture.transport,
        &[
            allow("native mask"),
            deny("hide target natively", free, None),
        ],
    )
    .await?;
    let denied_previous = preview_reader(
        &harness,
        fixture.transport,
        &[
            allow("addressed previous"),
            deny("hide previous addressed", previous, Some(fixture.domain)),
        ],
    )
    .await?;
    let denied_occupied = preview_reader(
        &harness,
        fixture.transport,
        &[
            allow("addressed occupied"),
            deny("hide occupied addressed", occupied, Some(fixture.domain)),
        ],
    )
    .await?;
    // A domain-constrained deny cannot match an unbound row: the free target
    // has no sync_domain_id, so this reader still previews it.
    let free_scope = preview_reader(
        &harness,
        fixture.transport,
        &[
            allow("free scope"),
            deny("scope free", free, Some(fixture.domain)),
        ],
    )
    .await?;
    // A real, existing source denied only at the addressed READ.
    let denied_source = preview_reader(
        &harness,
        fixture.transport,
        &[
            allow("denied source"),
            scoped_reader_policy(
                format!("deny existing source {}", Uuid::now_v7()),
                "deny",
                vec![format!("inventory:source:{}", fixture.transport)],
                Some(fixture.domain),
            ),
        ],
    )
    .await?;

    let site = |id: Uuid| format!("/api/v1/inventory/sites/{id}");
    let provider = format!("/api/v1/providers/{}", fixture.transport);
    for (principal, uri, expected) in [
        (&invisible, site(previous), StatusCode::OK),
        (&reader, site(free), StatusCode::OK),
        (&reader, site(occupied), StatusCode::OK),
        (&denied_previous, site(previous), StatusCode::OK),
        (&denied_occupied, site(occupied), StatusCode::OK),
        (&free_scope, site(free), StatusCode::OK),
        (&denied_source, provider.clone(), StatusCode::FORBIDDEN),
        (admin, provider, StatusCode::OK),
    ] {
        assert_eq!(get_status(app, &uri, principal).await?, expected, "{uri}");
    }

    // An existing target hidden from ordinary inventory has the same 404
    // code/message as an absent row; the request trace_id may differ.
    let absent = Uuid::now_v7();
    let (hidden_status, hidden_body) =
        request(app, "GET", &site(free), None, Some(&invisible)).await?;
    let (absent_status, absent_body) =
        request(app, "GET", &site(absent), None, Some(&invisible)).await?;
    assert_eq!(hidden_status, StatusCode::NOT_FOUND);
    assert_eq!(absent_status, StatusCode::NOT_FOUND);
    assert_eq!(error_identity(&hidden_body)?, error_identity(&absent_body)?);

    let before =
        replacement_preview_snapshot(pool, fixture.domain, previous, free, occupied).await?;
    assert_eq!(before["previous_live"]["revision"], 3);
    assert_eq!(before["occupied_live"]["revision"], 41);
    assert_eq!(before["occupied_live"]["fingerprint"], occupied_fingerprint);
    assert_eq!(before["free_bindings"], 0);
    assert!(before["occupied_binding"].is_object());
    for row in ["previous_native", "free_native", "occupied_native"] {
        assert!(before[row].is_string(), "{row}");
    }

    let binding_uri = |provider_id: Uuid, external_id: &str, object_id: Uuid| {
        format!(
            "/api/v1/sync/binding-preparation?provider_id={provider_id}&source_entity=dcim.sites&external_id={external_id}&object_type=dcim.site&object_id={object_id}"
        )
    };
    let preview_uri = |provider_id: Uuid, external_id: &str, object_id: Uuid, proposed: Uuid| {
        format!(
            "{}&proposed_object_id={proposed}",
            binding_uri(provider_id, external_id, object_id)
        )
    };
    let at = |target: Uuid| preview_uri(fixture.transport, &external_id, previous, target);

    // This route is no-store on success, a redacted refusal, an unauthenticated
    // call and a malformed proposed_object_id.
    for (uri, principal, expected) in [
        (at(free), Some(reader.as_str()), StatusCode::OK),
        (at(free), Some(invisible.as_str()), StatusCode::OK),
        (at(free), None, StatusCode::UNAUTHORIZED),
        (
            format!(
                "{}&proposed_object_id=not-a-uuid",
                binding_uri(fixture.transport, &external_id, previous)
            ),
            Some(admin.as_str()),
            StatusCode::BAD_REQUEST,
        ),
    ] {
        let (status, headers, _) = response_headers(app, "GET", &uri, principal, None).await?;
        assert_eq!(status, expected, "{uri}");
        assert_eq!(cache_control(&headers), Some("no-store"), "{uri}");
    }

    // A limited PAT is authenticated on GET and HEAD without touching its
    // bookkeeping; the out-of-scope proposed row must hide the whole pair.
    let restricted = at(occupied);
    let token_before = token_bookkeeping(pool, token_id).await?;
    // The same PAT reads the current pair: only the proposed side is out of scope.
    let (status, body) = common::request_with_auth(
        app,
        "GET",
        &binding_uri(fixture.transport, &external_id, previous),
        None,
        None,
        Some(pat),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let current: Value = serde_json::from_slice(&body)?;
    assert_eq!(current["status"], "recorded");
    assert_eq!(current["binding"]["local_id"], previous.to_string());
    assert!(current["proposed_binding"].is_null());
    let (status, headers, body) =
        response_headers(app, "GET", &restricted, None, Some(pat)).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cache_control(&headers), Some("no-store"));
    let partial: Value = serde_json::from_slice(&body)?;
    assert_eq!(partial["status"], "unverified");
    assert_eq!(partial["reason"], "stored_binding_not_found");
    for field in [
        "binding",
        "proposed_binding",
        "incarnation",
        "ceilings",
        "action",
    ] {
        assert!(
            partial[field].is_null(),
            "a limited PAT must not return a partial pair: {field}"
        );
    }
    let (status, headers, head_body) =
        response_headers(app, "HEAD", &restricted, None, Some(pat)).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cache_control(&headers), Some("no-store"));
    assert!(head_body.is_empty(), "HEAD must carry no body");
    assert_eq!(
        token_bookkeeping(pool, token_id).await?,
        token_before,
        "GET/HEAD preview must not touch the PAT row"
    );

    // The same PAT on an ordinary allowed read updates last_used_at/updated_at.
    let (status, _) =
        common::request_with_auth(app, "GET", &site(previous), None, None, Some(pat)).await?;
    assert_eq!(status, StatusCode::OK);
    let token_after = token_bookkeeping(pool, token_id).await?;
    assert_ne!(
        token_after, token_before,
        "an ordinary read must touch the PAT"
    );
    assert!(token_after.1.is_some(), "last_used_at is stamped");
    assert_ne!(token_after.0, token_before.0, "the PAT row xmin changed");

    // The five current parameters alone keep the ordinary recorded answer.
    let (status, body) = request(
        app,
        "GET",
        &binding_uri(fixture.transport, &external_id, previous),
        None,
        Some(&reader),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let plain: Value = serde_json::from_slice(&body)?;
    assert_eq!(plain["status"], "recorded");
    assert_eq!(plain["action"]["status"], "already_bound");
    assert!(plain["proposed_binding"].is_null());

    // Free and already-bound targets both preview the consequence; the
    // READ-only caller gets no command.
    for target in [free, occupied] {
        let (status, body) = request(app, "GET", &at(target), None, Some(&reader)).await?;
        assert_eq!(status, StatusCode::OK);
        let preview: Value = serde_json::from_slice(&body)?;
        assert_eq!(preview["status"], "replacement_preview");
        for (field, expected) in [
            ("domain_id", json!(fixture.domain)),
            ("source_entity", json!("dcim.sites")),
            ("external_id", json!(&external_id)),
            ("target_entity", json!("piping.inventory.site")),
            ("local_id", json!(previous)),
            ("sync_revision", json!(3)),
        ] {
            assert_eq!(preview["binding"][field], expected, "{field}");
        }
        assert_eq!(
            preview["proposed_binding"],
            json!({
                "domain_id": fixture.domain,
                "source_entity": "dcim.sites",
                "external_id": &external_id,
                "target_entity": "piping.inventory.site",
                "local_id": target,
            })
        );
        assert_eq!(preview["incarnation"]["status"], "unverified");
        assert_eq!(preview["ceilings"]["link"], false);
        assert_eq!(preview["action"]["status"], "unavailable");
        assert_eq!(preview["action"]["reason"], "insufficient_authority");
        assert!(preview.get("command").is_none());
        assert!(!preview.to_string().contains(&foreign_external));
        assert!(!preview.to_string().contains(&occupied_fingerprint));
    }

    // The free row has no stored domain, so the constrained deny cannot hide
    // it: the target is still previewable.
    let (status, body) = request(app, "GET", &at(free), None, Some(&free_scope)).await?;
    assert_eq!(status, StatusCode::OK);
    let unattributed: Value = serde_json::from_slice(&body)?;
    assert_eq!(unattributed["status"], "replacement_preview");
    assert_eq!(
        unattributed["proposed_binding"]["local_id"],
        free.to_string()
    );

    // Equal UUIDs on the confirmed pair stay the ordinary recorded answer.
    let (status, body) = request(app, "GET", &at(previous), None, Some(&reader)).await?;
    assert_eq!(status, StatusCode::OK);
    let same: Value = serde_json::from_slice(&body)?;
    assert_eq!(same["status"], "recorded");
    assert_eq!(same["reason"], "stored_binding_with_active_state");
    assert_eq!(same["binding"]["local_id"], previous.to_string());
    assert_eq!(same["binding"]["sync_revision"], 3);
    assert!(same["proposed_binding"].is_null());
    assert_eq!(same["action"]["status"], "already_bound");

    // Absent, natively hidden, addressed-denied, wrong-pair and unavailable-
    // source requests must all return the one generic body.
    let wrong_pair =
        |target: Uuid| preview_uri(fixture.transport, &foreign_external, previous, target);
    let missing = |target: Uuid| preview_uri(Uuid::now_v7(), &external_id, previous, target);
    let refusals = [
        ("absent", at(absent), admin),
        ("native-hidden", at(free), &invisible),
        ("addressed-denied previous", at(free), &denied_previous),
        ("addressed-denied occupied", at(occupied), &denied_occupied),
        ("wrong previous pair", wrong_pair(free), admin),
        ("denied existing source", at(free), &denied_source),
        ("missing source", missing(free), admin),
    ];
    let mut baseline: Option<Vec<u8>> = None;
    for (case, uri, principal) in refusals {
        let (status, body) = request(app, "GET", &uri, None, Some(principal)).await?;
        assert_eq!(status, StatusCode::OK, "{case}");
        let value: Value = serde_json::from_slice(&body)?;
        assert_eq!(value["status"], "unverified", "{case}");
        assert_eq!(value["reason"], "stored_binding_not_found", "{case}");
        for field in [
            "binding",
            "proposed_binding",
            "incarnation",
            "ceilings",
            "action",
        ] {
            assert!(value[field].is_null(), "{case}: {field}");
        }
        {
            let text = String::from_utf8_lossy(&body);
            for hidden in [previous, free, occupied, absent] {
                assert!(!text.contains(&hidden.to_string()), "{case}: row UUID");
            }
            assert!(!text.contains(&external_id), "{case}: requested id");
            assert!(!text.contains(&foreign_external), "{case}: foreign id");
        }
        if baseline.is_none() {
            baseline = Some(body);
            continue;
        }
        assert_eq!(
            &body,
            baseline.as_ref().ok_or("refusal baseline")?,
            "{case}: generic body"
        );
    }

    // Older stored policies can lack the object_type now required on an attribute branch.
    let legacy_status = "legacy-preview-status";
    let policy_id: Uuid =
        sqlx::query_scalar("UPDATE rbac_policy SET constraints=$2 WHERE name=$1 RETURNING id")
            .bind(&reader_policy)
            .bind(json!({"attributes": {"status": legacy_status}}))
            .fetch_one(pool)
            .await?;
    let current_uri = binding_uri(fixture.transport, &external_id, previous);
    let (status, headers, body) =
        response_headers(app, "GET", &current_uri, Some(&reader), None).await?;
    assert_eq!(status, StatusCode::FORBIDDEN);
    assert_eq!(cache_control(&headers), Some("no-store"));
    let (_, message) = error_identity(&body)?;
    assert!(message.contains("INVENTORY_TYPED_SCOPE_AMBIGUOUS"));
    assert!(message.contains(&policy_id.to_string()));
    assert!(!message.contains(legacy_status));

    let (status, headers, body) =
        response_headers(app, "GET", &at(free), Some(&reader), None).await?;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(cache_control(&headers), Some("no-store"));
    assert_eq!(Some(body), baseline);

    let after =
        replacement_preview_snapshot(pool, fixture.domain, previous, free, occupied).await?;
    assert_eq!(
        before, after,
        "a replacement preview must not write binding, live, conflict, field or outbox rows"
    );

    isolated_app::shutdown(harness).await?;
    Ok(())
}

/// The list and object-link responses use the same addressed READ per stored
/// domain as the detail/preparation owner. A deny in source A hides its row and
/// count before pagination while a second allowed domain on the same native row
/// still opens.
#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn list_and_object_link_apply_addressed_domain_read() -> TestResult {
    let harness = isolated_app::harness("pip467_domain_read_links", 39).await?;
    let app = &harness.app;
    let admin = &harness.cookie;
    let pool = &harness.state.db_pool;
    let local_id =
        create_local_site(app, admin, &format!("domain-read-{}", unique_suffix())).await?;
    let domain_a = seed_domain(pool).await?;
    let transport_a = seed_transport(pool, domain_a).await?;
    let domain_b = seed_domain(pool).await?;
    let transport_b = seed_transport(pool, domain_b).await?;
    let external_a = format!("domain-a-{}", unique_suffix());
    let external_b = format!("domain-b-{}", unique_suffix());
    let key_a = live_state::LiveKey {
        identity: live_state::LiveIdentity {
            domain_id: domain_a,
            source_entity: netbox_source(InventoryEntity::Site),
            entity: InventoryEntity::Site,
            external_id: Some(external_a),
        },
        local_id,
    };
    let key_b = live_state::LiveKey {
        identity: live_state::LiveIdentity {
            domain_id: domain_b,
            source_entity: netbox_source(InventoryEntity::Site),
            entity: InventoryEntity::Site,
            external_id: Some(external_b),
        },
        local_id,
    };
    let fingerprint = "domain-read-f";
    let conflict_a = seed_bound_conflict(
        pool,
        &key_a,
        fingerprint,
        "manual_conflict",
        &observation("name"),
        Some(transport_a),
    )
    .await?;
    let conflict_b = seed_bound_conflict(
        pool,
        &key_b,
        fingerprint,
        "manual_conflict",
        &observation("name"),
        Some(transport_b),
    )
    .await?;

    // Both sources are readable; only the addressed READ of source A's domain is
    // denied. The native row remains readable.
    let scoped = login_scoped_conflict_reader(
        &harness,
        transport_a,
        &[local_id],
        &[
            json!({
                "name": format!("allow second domain source {}", Uuid::now_v7()),
                "effect": "allow",
                "resource_types": ["inventory"],
                "resources": [format!("inventory:source:{}", transport_b)],
            }),
            json!({
                "name": format!("collection read for domain link {}", Uuid::now_v7()),
                "effect": "allow",
                "resource_types": ["inventory"],
                "resources": ["*"],
            }),
            json!({
                "name": format!("deny domain A addressed read {}", Uuid::now_v7()),
                "effect": "deny",
                "resource_types": ["inventory"],
                "resources": [format!("inventory:{}", local_id)],
                "constraints": { "sync_domain_id": domain_a },
            }),
        ],
    )
    .await?;
    assert_eq!(
        request(
            app,
            "GET",
            &format!("/api/v1/inventory/sites/{local_id}"),
            None,
            Some(&scoped),
        )
        .await?
        .0,
        StatusCode::OK,
        "the native object must remain readable"
    );

    // Source A list is empty before pagination; no id/provider name/count leaks.
    let (status, body) = request(
        app,
        "GET",
        &format!("/api/v1/sync/conflicts?provider_id={transport_a}"),
        None,
        Some(&scoped),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let list_a: Value = serde_json::from_slice(&body)?;
    assert_eq!(list_a.as_array().map(Vec::len), Some(0));
    let rendered = list_a.to_string();
    assert!(!rendered.contains(&conflict_a.to_string()));
    assert!(!rendered.contains(&local_id.to_string()));

    // The independently allowed second domain on the same native row still opens.
    let (status, body) = request(
        app,
        "GET",
        &format!("/api/v1/sync/conflicts?provider_id={transport_b}"),
        None,
        Some(&scoped),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let list_b: Value = serde_json::from_slice(&body)?;
    assert_eq!(list_b.as_array().map(Vec::len), Some(1));
    assert_eq!(list_b[0]["id"], conflict_b.to_string());
    assert!(!list_b.to_string().contains(&conflict_a.to_string()));

    // Object-link skips source A and returns only the allowed source B link.
    let link_uri =
        format!("/api/v1/sync/conflicts/object-link?object_type=dcim.site&object_id={local_id}");
    let (status, body) = request(app, "GET", &link_uri, None, Some(&scoped)).await?;
    assert_eq!(status, StatusCode::OK);
    let links: Value = serde_json::from_slice(&body)?;
    let items = links.as_array().ok_or("object-link must answer a list")?;
    assert_eq!(items.len(), 1);
    assert_eq!(items[0]["provider_id"], transport_b.to_string());
    assert_eq!(items[0]["conflict_id"], conflict_b.to_string());
    assert!(!links.to_string().contains(&conflict_a.to_string()));
    assert!(!links.to_string().contains(&transport_a.to_string()));

    isolated_app::shutdown(harness).await?;
    Ok(())
}

/// PVE source kinds are opaque (`pve.qemu-vms`, `pve.lxc-containers`) while the
/// native object type is typed (`virtualization.virtualmachine`). The binding
/// lookup is the exact domain/kind/external/target/UUID pair, never a VMID or
/// name fallback, and addressed visibility still gates the native row.
#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn pve_binding_preparation_uses_opaque_source_kind() -> TestResult {
    let harness = isolated_app::harness("pip467_pve_binding", 40).await?;
    let app = &harness.app;
    let admin = &harness.cookie;
    let pool = &harness.state.db_pool;
    let site = create_local_site(app, admin, "PVE site").await?;
    let vm = create_inventory_object(
        app,
        admin,
        "virtual_machines",
        json!({"name":"PVE VM", "site_id":site, "status":"active"}),
    )
    .await?;

    let qemu_domain = seed_domain(pool).await?;
    let qemu_transport = seed_pve_transport(pool, qemu_domain).await?;
    let lxc_domain = seed_domain(pool).await?;
    let lxc_transport = seed_pve_transport(pool, lxc_domain).await?;
    let qemu_key = live_state::LiveKey {
        identity: live_state::LiveIdentity {
            domain_id: qemu_domain,
            source_entity: SourceEntity::new("pve.qemu-vms")?,
            entity: InventoryEntity::VirtualMachine,
            external_id: Some("100".into()),
        },
        local_id: vm,
    };
    let lxc_key = live_state::LiveKey {
        identity: live_state::LiveIdentity {
            domain_id: lxc_domain,
            source_entity: SourceEntity::new("pve.lxc-containers")?,
            entity: InventoryEntity::VirtualMachine,
            external_id: Some("100".into()),
        },
        local_id: vm,
    };
    let qemu_conflict = seed_bound_conflict(
        pool,
        &qemu_key,
        "pve-f",
        "manual_conflict",
        &observation("name"),
        Some(qemu_transport),
    )
    .await?;
    let lxc_conflict = seed_bound_conflict(
        pool,
        &lxc_key,
        "pve-f",
        "manual_conflict",
        &observation("name"),
        Some(lxc_transport),
    )
    .await?;

    let binding_uri = |provider_id: Uuid,
                       source_entity: &str,
                       external_id: &str,
                       object_type: &str,
                       object_id: Uuid| {
        format!(
            "/api/v1/sync/binding-preparation?provider_id={}&source_entity={}&external_id={}&object_type={}&object_id={}",
            provider_id, source_entity, external_id, object_type, object_id
        )
    };
    let qemu_uri = binding_uri(
        qemu_transport,
        "pve.qemu-vms",
        "100",
        "virtualization.virtualmachine",
        vm,
    );

    // QEMU and LXC with the same opaque id are separate exact pairs.
    let (status, body) = request(app, "GET", &qemu_uri, None, Some(admin)).await?;
    assert_eq!(status, StatusCode::OK);
    let qemu: Value = serde_json::from_slice(&body)?;
    assert_eq!(qemu["status"], "recorded");
    assert_eq!(qemu["binding"]["source_entity"], "pve.qemu-vms");
    assert_eq!(
        qemu["binding"]["target_entity"],
        "piping.inventory.virtualmachine"
    );
    assert_eq!(qemu["binding"]["external_id"], "100");
    assert_eq!(qemu["binding"]["local_id"], vm.to_string());

    let other_site = create_local_site(app, admin, "Other PVE site").await?;
    let proposed = create_inventory_object(
        app,
        admin,
        "virtual_machines",
        json!({"name":"Other VM", "site_id":other_site, "status":"active"}),
    )
    .await?;
    let site_reader = login_scoped_conflict_reader(
        &harness, qemu_transport, &[vm, proposed], &[
            json!({"name":"both VM rows", "effect":"allow", "resource_types":["inventory"], "resources":["*"]}),
            json!({"name":"hosts at the current site", "effect":"allow", "resource_types":["connection_target"],
                   "resources":["*"], "constraints":{"attributes":{"site_id":site}}}),
        ],
    ).await?;
    let replacement = format!("{qemu_uri}&proposed_object_id={proposed}");
    for (uri, actor, expected) in [
        (&qemu_uri, &site_reader, "recorded"),
        (&replacement, admin, "replacement_preview"),
        (&replacement, &site_reader, "unverified"),
    ] {
        let (status, body) = request(app, "GET", uri, None, Some(actor)).await?;
        assert_eq!(status, StatusCode::OK);
        let evidence: Value = serde_json::from_slice(&body)?;
        assert_eq!(evidence["status"], expected);
        if expected == "unverified" {
            assert_eq!(evidence["reason"], "stored_binding_not_found");
            assert!(evidence["binding"].is_null() && evidence["proposed_binding"].is_null());
        }
    }

    let (status, body) = request(
        app,
        "GET",
        &binding_uri(
            lxc_transport,
            "pve.lxc-containers",
            "100",
            "virtualization.virtualmachine",
            vm,
        ),
        None,
        Some(admin),
    )
    .await?;
    assert_eq!(status, StatusCode::OK);
    let lxc: Value = serde_json::from_slice(&body)?;
    assert_eq!(lxc["status"], "recorded");
    assert_eq!(lxc["binding"]["source_entity"], "pve.lxc-containers");

    // Same id on the other PVE kind/domain, or another id, is not this pair.
    for (provider, kind, external) in [
        (qemu_transport, "pve.lxc-containers", "100"),
        (lxc_transport, "pve.qemu-vms", "100"),
        (qemu_transport, "pve.qemu-vms", "101"),
    ] {
        let (status, body) = request(
            app,
            "GET",
            &binding_uri(
                provider,
                kind,
                external,
                "virtualization.virtualmachine",
                vm,
            ),
            None,
            Some(admin),
        )
        .await?;
        assert_eq!(status, StatusCode::OK);
        let value: Value = serde_json::from_slice(&body)?;
        assert_eq!(value["status"], "unverified");
        assert_eq!(value["reason"], "stored_binding_not_found");
        assert!(value["binding"].is_null());
        let rendered = value.to_string();
        assert!(!rendered.contains(&vm.to_string()));
        assert!(!rendered.contains(&qemu_conflict.to_string()));
        assert!(!rendered.contains(&lxc_conflict.to_string()));
    }

    // A domain-scoped addressed READ deny hides the binding; the native VM
    // remains readable through the ordinary inventory path.
    let addressed_denied = login_scoped_conflict_reader(
        &harness,
        qemu_transport,
        &[vm],
        &[
            json!({
                "name": format!("collection read for PVE {}", Uuid::now_v7()),
                "effect": "allow",
                "resource_types": ["inventory"],
                "resources": ["*"],
            }),
            json!({
                "name": format!("connection target read for PVE {}", Uuid::now_v7()),
                "effect": "allow",
                "resource_types": ["connection_target"],
                "resources": ["*"],
            }),
            json!({
                "name": format!("deny PVE object in domain {}", Uuid::now_v7()),
                "effect": "deny",
                "resource_types": ["inventory"],
                "resources": [format!("inventory:{}", vm)],
                "constraints": { "sync_domain_id": qemu_domain },
            }),
        ],
    )
    .await?;
    assert_eq!(
        request(
            app,
            "GET",
            &format!("/api/v1/inventory/virtual_machines/{vm}"),
            None,
            Some(&addressed_denied),
        )
        .await?
        .0,
        StatusCode::OK,
        "the native VM must remain readable"
    );
    let before = binding_preparation_snapshot(pool, qemu_domain, vm).await?;
    let (status, body) = request(app, "GET", &qemu_uri, None, Some(&addressed_denied)).await?;
    assert_eq!(status, StatusCode::OK);
    let denied: Value = serde_json::from_slice(&body)?;
    assert_eq!(denied["status"], "unverified");
    assert_eq!(denied["reason"], "stored_binding_not_found");
    assert!(denied["binding"].is_null());
    assert!(denied["incarnation"].is_null());
    assert!(denied["ceilings"].is_null());
    assert!(denied["action"].is_null());
    assert!(!denied.to_string().contains(&vm.to_string()));
    let after = binding_preparation_snapshot(pool, qemu_domain, vm).await?;
    assert_eq!(before, after, "PVE preparation must not write");

    isolated_app::shutdown(harness).await?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Explicit link command (PIP-467)
// ---------------------------------------------------------------------------

/// The external Site identity observed from the loopback source endpoint.
const LINK_EXTERNAL_ID: &str = "4242";
/// A loopback placeholder credential; never a real token.
const LINK_MOCK_TOKEN: &str = "synthetic-link-token";

fn link_site_record(id: i64, name: &str) -> Value {
    json!({
        "id": id,
        "name": name,
        "slug": name,
        "status": {"value": "active", "label": "Active"},
    })
}

fn link_mock_schema_document() -> Value {
    json!({
        "openapi": "3.0.0",
        "paths": {
            "/api/dcim/sites/": {
                "get": {
                    "parameters": [
                        { "name": "limit", "in": "query", "schema": { "type": "integer" } },
                        { "name": "offset", "in": "query", "schema": { "type": "integer" } }
                    ],
                    "responses": {
                        "200": { "content": { "application/json": { "schema": { "$ref": "#/components/schemas/PaginatedSiteList" } } } }
                    }
                }
            },
            "/api/dcim/sites/{id}/": {
                "get": {
                    "responses": {
                        "200": { "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Site" } } } }
                    }
                }
            }
        },
        "components": {
            "schemas": {
                "Site": {
                    "type": "object",
                    "properties": {
                        "id": { "type": "integer" },
                        "name": { "type": "string" },
                        "slug": { "type": "string" }
                    }
                },
                "PaginatedSiteList": {
                    "type": "object",
                    "properties": {
                        "count": { "type": "integer" },
                        "results": { "type": "array", "items": { "$ref": "#/components/schemas/Site" } }
                    }
                }
            }
        }
    })
}

#[derive(Clone)]
struct LinkMockState {
    record: Arc<tokio::sync::Mutex<Value>>,
}

/// The read-only source endpoint a link observes. It is an external dependency
/// stub, not a second application fixture: the product still runs through the
/// one isolated harness.
struct LinkMockNetbox {
    base_url: String,
    state: LinkMockState,
}

impl LinkMockNetbox {
    async fn spawn(record: Value) -> TestResult<Self> {
        let record = Arc::new(tokio::sync::Mutex::new(record));
        let state = LinkMockState { record };
        let app = Router::new()
            .route("/api/schema/", get(link_mock_schema))
            .route("/api/dcim/sites/", get(link_mock_list_sites))
            .route("/api/dcim/sites/{id}/", get(link_mock_get_site))
            .with_state(state.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
        let addr = listener.local_addr()?;
        tokio::spawn(async move {
            #[allow(
                clippy::expect_used,
                reason = "detached background task backing a test-only mock server; a serve failure has no caller left to propagate to, so panicking the task is the correct failure mode"
            )]
            axum::serve(listener, app)
                .await
                .expect("serve link mock netbox");
        });
        Ok(Self {
            base_url: format!("http://{addr}"),
            state,
        })
    }

    async fn set_record(&self, record: Value) {
        *self.state.record.lock().await = record;
    }
}

async fn link_mock_schema() -> impl IntoResponse {
    Json(link_mock_schema_document())
}

async fn link_mock_list_sites(AxumState(state): AxumState<LinkMockState>) -> impl IntoResponse {
    let record = state.record.lock().await.clone();
    Json(json!({
        "count": 1,
        "results": [record],
        "next": null,
        "previous": null
    }))
}

/// The observable detail is the stored record even when the path names another
/// id: a source that renames its record is a stale observation, not a miss.
async fn link_mock_get_site(
    AxumState(state): AxumState<LinkMockState>,
    Path(_id): Path<String>,
) -> Response {
    Json(state.record.lock().await.clone()).into_response()
}

async fn seed_link_transport(pool: &PgPool, domain: Uuid, base_url: &str) -> TestResult<Uuid> {
    seed_transport_with_config(
        pool,
        domain,
        json!({
            "base_url": base_url,
            "api_token": LINK_MOCK_TOKEN,
            "page_size": 100,
            "sync_mode": "bidirectional"
        }),
    )
    .await
}

#[derive(Debug, PartialEq, Eq, sqlx::FromRow)]
struct LinkStateSnapshot {
    site: Value,
    site_xmin: String,
    binding: Option<Value>,
    live_states: i64,
    conflicts: i64,
    outbound: i64,
    link_audits: i64,
    commands: i64,
    ownerships: i64,
    create_claims: i64,
}

/// Everything a link must leave alone except its own binding, receipt and audit.
async fn link_state_snapshot(
    pool: &PgPool,
    domain: Uuid,
    local_id: Uuid,
    external_id: &str,
    command_id: Uuid,
) -> TestResult<LinkStateSnapshot> {
    let snapshot: LinkStateSnapshot = sqlx::query_as(
        "SELECT \
           (SELECT to_jsonb(s) FROM dcim_site s WHERE s.id=$3) AS site, \
           (SELECT xmin::text FROM dcim_site WHERE id=$3) AS site_xmin, \
           (SELECT to_jsonb(b) FROM sync_inventory_binding b \
             WHERE b.domain_id=$1 AND b.source_entity='dcim.sites' AND b.external_id=$2) AS binding, \
           (SELECT count(*) FROM sync_live_state WHERE domain_id=$1) AS live_states, \
           (SELECT count(*) FROM sync_live_conflict WHERE domain_id=$1) AS conflicts, \
           (SELECT count(*) FROM sync_outbound_event WHERE payload->>'local_id'=$3::text) AS outbound, \
           (SELECT count(*) FROM audit_event \
             WHERE target_type='piping.inventory.site' AND target_id=$3 \
               AND event_type='sync.binding.linked') AS link_audits, \
           (SELECT count(*) FROM sync_binding_command WHERE command_id=$4) AS commands, \
           (SELECT count(*) FROM sync_inventory_ownership WHERE native_id=$3) AS ownerships, \
           (SELECT count(*) FROM sync_inventory_create_claim WHERE local_id=$3) AS create_claims",
    )
    .bind(domain)
    .bind(external_id)
    .bind(local_id)
    .bind(command_id)
    .fetch_one(pool)
    .await?;
    Ok(snapshot)
}

async fn link_preview(
    app: &Router,
    cookie: &str,
    transport: Uuid,
    document: &MappingConfigDocument,
    external_id: &str,
    target: Uuid,
) -> TestResult<Value> {
    let uri = format!(
        "/api/v1/sync/binding-preparation?provider_id={transport}&source_entity=dcim.sites&external_id={external_id}&object_type=dcim.site&object_id={target}&operation=link&rule_id={}",
        document.reference.logical_id
    );
    let (status, body) = request(app, "GET", &uri, None, Some(cookie)).await?;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    let value: Value = serde_json::from_slice(&body)?;
    Ok(value
        .get("command_preview")
        .filter(|preview| !preview.is_null())
        .cloned()
        .ok_or("link command preview")?)
}

fn link_command(preview: &Value, command_id: Uuid) -> Value {
    json!({
        "command_id": command_id,
        "operation": preview["operation"],
        "provider_id": preview["provider_id"],
        "rule_ref": preview["rule_ref"],
        "external": preview["external"],
        "target": preview["target"],
        "previous_target": Value::Null,
        "expected_revision": preview["expected_revision"],
        "expected_fingerprint": preview["expected_fingerprint"],
        "preview_token": preview["preview_token"],
    })
}

async fn post_link(app: &Router, cookie: &str, body: &Value) -> TestResult<(StatusCode, Value)> {
    let (status, bytes) = request(
        app,
        "POST",
        "/api/v1/sync/bindings/commands",
        Some(&body.to_string()),
        Some(cookie),
    )
    .await?;
    Ok((
        status,
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
    ))
}

async fn session_user_id(app: &Router, cookie: &str) -> TestResult<Uuid> {
    let (status, body) = request(app, "GET", "/api/v1/auth/me", None, Some(cookie)).await?;
    assert_eq!(status, StatusCode::OK);
    let value: Value = serde_json::from_slice(&body)?;
    Ok(Uuid::parse_str(
        value["user_id"].as_str().ok_or("session user id")?,
    )?)
}

async fn delete_scoped_policy(harness: &isolated_app::Harness, id: Uuid) -> TestResult {
    let (status, body) = request(
        &harness.app,
        "DELETE",
        &format!("/api/v1/admin/access-control/policies/{id}"),
        None,
        Some(&harness.cookie),
    )
    .await?;
    assert_eq!(status, StatusCode::OK, "{body:?}");
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn link_binds_an_unmanaged_site_with_receipt_and_audit_only() -> TestResult {
    let harness = isolated_app::harness("pip467_link_apply", 43).await?;
    let state = &harness.state;
    let pool = &state.db_pool;
    let app = &harness.app;
    let admin = &harness.cookie;

    let mock = LinkMockNetbox::spawn(link_site_record(4242, "remote-link-site")).await?;
    let domain = seed_domain(pool).await?;
    let transport = seed_link_transport(pool, domain, &mock.base_url).await?;
    let site = create_local_site(app, admin, &format!("link-site-{}", unique_suffix())).await?;
    let document = seed_site_mapping(state, transport).await?;
    let preview = link_preview(app, admin, transport, &document, LINK_EXTERNAL_ID, site).await?;
    let command_id = Uuid::now_v7();
    let body = link_command(&preview, command_id);

    let before = link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;
    assert!(before.binding.is_none());
    assert_eq!(before.commands, 0);
    assert_eq!(before.link_audits, 0);

    let (status, receipt) = post_link(app, admin, &body).await?;
    assert_eq!(status, StatusCode::OK, "{receipt}");
    assert_eq!(receipt["command_id"], command_id.to_string());
    assert_eq!(receipt["operation"], "link");
    assert_eq!(receipt["outcome"], "applied");
    assert_eq!(receipt["revision"], preview["expected_revision"]);
    assert_eq!(receipt["binding"]["domain_id"], domain.to_string());
    assert_eq!(receipt["binding"]["source_entity"], "dcim.sites");
    assert_eq!(receipt["binding"]["external_id"], LINK_EXTERNAL_ID);
    assert_eq!(receipt["binding"]["target_entity"], "piping.inventory.site");
    assert_eq!(receipt["binding"]["local_id"], site.to_string());
    assert!(receipt["binding"]["sync_revision"].is_null());
    assert!(receipt["binding"]["mapping_fingerprint"].is_null());

    let after = link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;
    assert_eq!(
        after.site, before.site,
        "link must not update the native row"
    );
    assert_eq!(
        after.site_xmin, before.site_xmin,
        "link must not touch the row"
    );
    assert_eq!(after.live_states, before.live_states);
    assert_eq!(after.conflicts, before.conflicts);
    assert_eq!(after.outbound, before.outbound);
    assert_eq!(after.ownerships, before.ownerships);
    assert_eq!(after.create_claims, before.create_claims);
    assert_eq!(after.commands, 1);
    assert_eq!(after.link_audits, 1);

    let binding = after.binding.ok_or("link binding")?;
    assert_eq!(binding["domain_id"], domain.to_string());
    assert_eq!(binding["source_entity"], "dcim.sites");
    assert_eq!(binding["external_id"], LINK_EXTERNAL_ID);
    assert_eq!(binding["target_entity"], "piping.inventory.site");
    assert_eq!(binding["local_id"], site.to_string());
    assert!(binding["sync_revision"].is_null());
    assert!(binding["mapping_fingerprint"].is_null());
    assert!(binding["lifecycle"].is_null());

    let admin_id = session_user_id(app, admin).await?;
    let (audit_id, event_type, actor_kind, actor_user_id, target_id, metadata): (
        Uuid,
        String,
        String,
        Option<Uuid>,
        Option<Uuid>,
        Value,
    ) = sqlx::query_as(
        "SELECT id,event_type,actor_kind,actor_user_id,target_id,metadata FROM audit_event \
         WHERE target_type='piping.inventory.site' AND target_id=$1 \
           AND event_type='sync.binding.linked'",
    )
    .bind(site)
    .fetch_one(pool)
    .await?;
    assert_eq!(event_type, "sync.binding.linked");
    assert_eq!(actor_kind, "user");
    assert_eq!(actor_user_id, Some(admin_id));
    assert_eq!(target_id, Some(site));
    assert_eq!(metadata["command_id"], command_id.to_string());
    assert_eq!(metadata["provider_id"], transport.to_string());
    assert_eq!(metadata["domain_id"], domain.to_string());
    assert_eq!(metadata["source_entity"], "dcim.sites");
    assert_eq!(metadata["external_id"], LINK_EXTERNAL_ID);
    assert_eq!(metadata["local_id"], site.to_string());
    assert_eq!(metadata["rule_ref"], preview["rule_ref"]);
    assert_eq!(receipt["audit_id"], audit_id.to_string());

    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn link_exact_replay_returns_the_stored_receipt_and_a_changed_payload_is_refused()
-> TestResult {
    let harness = isolated_app::harness("pip467_link_replay", 44).await?;
    let state = &harness.state;
    let pool = &state.db_pool;
    let app = &harness.app;
    let admin = &harness.cookie;

    let mock = LinkMockNetbox::spawn(link_site_record(4242, "remote-replay-site")).await?;
    let domain = seed_domain(pool).await?;
    let transport = seed_link_transport(pool, domain, &mock.base_url).await?;
    let site = create_local_site(app, admin, &format!("link-replay-{}", unique_suffix())).await?;
    let document = seed_site_mapping(state, transport).await?;
    let preview = link_preview(app, admin, transport, &document, LINK_EXTERNAL_ID, site).await?;
    let command_id = Uuid::now_v7();
    let body = link_command(&preview, command_id);

    let (status, applied) = post_link(app, admin, &body).await?;
    assert_eq!(status, StatusCode::OK, "{applied}");
    let applied_snapshot =
        link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;

    // The caller lost the first response and repeats the exact command.
    let (status, replayed) = post_link(app, admin, &body).await?;
    assert_eq!(status, StatusCode::OK, "{replayed}");
    assert_eq!(
        replayed, applied,
        "the replay must return the stored receipt"
    );
    let replayed_snapshot =
        link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;
    assert_eq!(
        replayed_snapshot, applied_snapshot,
        "the replay must not write a second binding or audit"
    );

    // The same command id with another target is a different request.
    let other = create_local_site(app, admin, &format!("link-other-{}", unique_suffix())).await?;
    let mut changed = body.clone();
    changed["target"]["object_id"] = json!(other);
    let (status, refused) = post_link(app, admin, &changed).await?;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert!(
        refused.to_string().contains("command_id_conflict"),
        "{refused}"
    );
    let other_bindings: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE local_id=$1")
            .bind(other)
            .fetch_one(pool)
            .await?;
    assert_eq!(other_bindings, 0, "a refused command must not bind");
    let final_snapshot =
        link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;
    assert_eq!(final_snapshot, applied_snapshot);

    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn link_refuses_stale_source_rule_and_native_without_writing() -> TestResult {
    let harness = isolated_app::harness("pip467_link_stale", 45).await?;
    let state = &harness.state;
    let pool = &state.db_pool;
    let app = &harness.app;
    let admin = &harness.cookie;

    let mock = LinkMockNetbox::spawn(link_site_record(4242, "remote-stale-site")).await?;
    let domain = seed_domain(pool).await?;
    let transport = seed_link_transport(pool, domain, &mock.base_url).await?;
    let document = seed_site_mapping(state, transport).await?;
    let native_site =
        create_local_site(app, admin, &format!("link-native-{}", unique_suffix())).await?;
    let source_site =
        create_local_site(app, admin, &format!("link-source-{}", unique_suffix())).await?;
    let rule_site =
        create_local_site(app, admin, &format!("link-rule-{}", unique_suffix())).await?;

    // The native row changed after the preview.
    let native_preview = link_preview(
        app,
        admin,
        transport,
        &document,
        LINK_EXTERNAL_ID,
        native_site,
    )
    .await?;
    let native_command_id = Uuid::now_v7();
    let native_body = link_command(&native_preview, native_command_id);
    let renamed = format!("renamed-{}", unique_suffix());
    let mut native_tx = pool.begin().await?;
    sqlx::query("SET LOCAL piping.inventory_origin='native'")
        .execute(&mut *native_tx)
        .await?;
    sqlx::query("UPDATE dcim_site SET name=$1 WHERE id=$2")
        .bind(&renamed)
        .bind(native_site)
        .execute(&mut *native_tx)
        .await?;
    native_tx.commit().await?;
    let persisted: String = sqlx::query_scalar("SELECT name FROM dcim_site WHERE id=$1")
        .bind(native_site)
        .fetch_one(pool)
        .await?;
    assert_eq!(persisted, renamed, "the native row must change");
    let before = link_state_snapshot(
        pool,
        domain,
        native_site,
        LINK_EXTERNAL_ID,
        native_command_id,
    )
    .await?;
    let (status, refused) = post_link(app, admin, &native_body).await?;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert!(
        refused.to_string().contains("stale_observation"),
        "{refused}"
    );
    let after = link_state_snapshot(
        pool,
        domain,
        native_site,
        LINK_EXTERNAL_ID,
        native_command_id,
    )
    .await?;
    assert_eq!(after, before, "a stale native must not write");

    // The source still answers the requested path under a different identity.
    let source_preview = link_preview(
        app,
        admin,
        transport,
        &document,
        LINK_EXTERNAL_ID,
        source_site,
    )
    .await?;
    let source_command_id = Uuid::now_v7();
    let source_body = link_command(&source_preview, source_command_id);
    mock.set_record(link_site_record(4243, "remote-stale-site"))
        .await;
    let before = link_state_snapshot(
        pool,
        domain,
        source_site,
        LINK_EXTERNAL_ID,
        source_command_id,
    )
    .await?;
    let (status, refused) = post_link(app, admin, &source_body).await?;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert!(refused.to_string().contains("stale_source"), "{refused}");
    let after = link_state_snapshot(
        pool,
        domain,
        source_site,
        LINK_EXTERNAL_ID,
        source_command_id,
    )
    .await?;
    assert_eq!(after, before, "a stale source must not write");
    mock.set_record(link_site_record(4242, "remote-stale-site"))
        .await;

    // The rule retired after the preview.
    let rule_preview = link_preview(
        app,
        admin,
        transport,
        &document,
        LINK_EXTERNAL_ID,
        rule_site,
    )
    .await?;
    let rule_command_id = Uuid::now_v7();
    let rule_body = link_command(&rule_preview, rule_command_id);
    sqlx::query(
        "UPDATE mapping_configurations SET status='retired', retired_at=now() \
         WHERE logical_id=$1 AND version_id=$2",
    )
    .bind(document.reference.logical_id)
    .bind(document.reference.version_id)
    .execute(pool)
    .await?;
    let before =
        link_state_snapshot(pool, domain, rule_site, LINK_EXTERNAL_ID, rule_command_id).await?;
    let (status, refused) = post_link(app, admin, &rule_body).await?;
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert!(
        refused.to_string().contains("rule_unavailable"),
        "{refused}"
    );
    let after =
        link_state_snapshot(pool, domain, rule_site, LINK_EXTERNAL_ID, rule_command_id).await?;
    assert_eq!(after, before, "a stale rule must not write");

    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn link_refuses_revoked_read_execute_and_update_without_writing() -> TestResult {
    let harness = isolated_app::harness("pip467_link_authority", 46).await?;
    let app = &harness.app;
    let pool = &harness.state.db_pool;
    let admin = &harness.cookie;

    let mock = LinkMockNetbox::spawn(link_site_record(4242, "remote-authority-site")).await?;
    let domain = seed_domain(pool).await?;
    let transport = seed_link_transport(pool, domain, &mock.base_url).await?;
    let site = create_local_site(app, admin, &format!("link-auth-{}", unique_suffix())).await?;
    let document = seed_site_mapping(&harness.state, transport).await?;
    let (operator_id, operator) = login_link_operator(&harness, transport, site).await?;
    let preview =
        link_preview(app, &operator, transport, &document, LINK_EXTERNAL_ID, site).await?;
    let command_id = Uuid::now_v7();
    let body = link_command(&preview, command_id);
    let resource = format!("inventory:{site}");
    let operator_id = operator_id.to_string();
    assert_inventory_policy_decision(app, admin, &operator_id, "READ", Some(&resource), "allow")
        .await?;
    assert_inventory_policy_decision(app, admin, &operator_id, "EXECUTE", None, "allow").await?;
    assert_inventory_policy_decision(app, admin, &operator_id, "UPDATE", Some(&resource), "allow")
        .await?;
    let before = link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;

    let deny = |action: &str, resources: Value| {
        json!({
            "name": format!("deny link {action} {}", Uuid::now_v7()),
            "effect": "deny",
            "actions": [action],
            "resource_types": ["inventory"],
            "resources": resources,
        })
    };

    let read_deny = submit_scoped_policy(
        &harness,
        Uuid::parse_str(&operator_id)?,
        deny("READ", json!([resource])),
    )
    .await?;
    let (status, refused) = post_link(app, &operator, &body).await?;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    assert!(
        refused
            .to_string()
            .contains("Sync binding target not found"),
        "{refused}"
    );
    delete_scoped_policy(&harness, read_deny).await?;
    let after = link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;
    assert_eq!(after, before, "a revoked READ must not write");

    let execute_deny = submit_scoped_policy(
        &harness,
        Uuid::parse_str(&operator_id)?,
        deny("EXECUTE", json!(["*"])),
    )
    .await?;
    let (status, refused) = post_link(app, &operator, &body).await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
    assert!(
        refused.to_string().contains("insufficient_authority"),
        "{refused}"
    );
    delete_scoped_policy(&harness, execute_deny).await?;
    let after = link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;
    assert_eq!(after, before, "a revoked EXECUTE must not write");

    let update_deny = submit_scoped_policy(
        &harness,
        Uuid::parse_str(&operator_id)?,
        deny("UPDATE", json!([resource])),
    )
    .await?;
    let (status, refused) = post_link(app, &operator, &body).await?;
    assert_eq!(status, StatusCode::FORBIDDEN, "{refused}");
    assert!(
        refused.to_string().contains("insufficient_authority"),
        "{refused}"
    );
    delete_scoped_policy(&harness, update_deny).await?;
    let after = link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;
    assert_eq!(after, before, "a revoked UPDATE must not write");

    // The same request succeeds once the authority is restored, so each refusal
    // above came from the revoked action, not a malformed command.
    let (status, applied) = post_link(app, &operator, &body).await?;
    assert_eq!(status, StatusCode::OK, "{applied}");
    assert_eq!(applied["outcome"], "applied");
    let audit_actor: Option<Uuid> = sqlx::query_scalar(
        "SELECT actor_user_id FROM audit_event \
         WHERE target_type='piping.inventory.site' AND target_id=$1 \
           AND event_type='sync.binding.linked'",
    )
    .bind(site)
    .fetch_one(pool)
    .await?;
    assert_eq!(audit_actor.map(|id| id.to_string()), Some(operator_id));

    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn link_hides_an_unreadable_target_and_refuses_an_occupied_one() -> TestResult {
    let harness = isolated_app::harness("pip467_link_visibility", 47).await?;
    let app = &harness.app;
    let pool = &harness.state.db_pool;
    let admin = &harness.cookie;

    let mock = LinkMockNetbox::spawn(link_site_record(4242, "remote-visibility-site")).await?;
    let domain = seed_domain(pool).await?;
    let transport = seed_link_transport(pool, domain, &mock.base_url).await?;
    let site = create_local_site(app, admin, &format!("link-hidden-{}", unique_suffix())).await?;
    let document = seed_site_mapping(&harness.state, transport).await?;
    let preview = link_preview(app, admin, transport, &document, LINK_EXTERNAL_ID, site).await?;
    let command_id = Uuid::now_v7();
    let body = link_command(&preview, command_id);
    let before = link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;

    // A principal that can read the source but not the native row cannot tell
    // that row from a missing one.
    let source_only = login_scoped_conflict_reader(&harness, transport, &[], &[]).await?;
    let (status, refused) = post_link(app, &source_only, &body).await?;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    assert!(
        refused
            .to_string()
            .contains("Sync binding target not found"),
        "{refused}"
    );
    let rendered = refused.to_string();
    assert!(!rendered.contains(&site.to_string()));
    assert!(!rendered.contains(LINK_EXTERNAL_ID));
    let after = link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;
    assert_eq!(after, before, "a hidden target must not write");

    // A missing target is the same hidden refusal, with no foreign identity.
    let missing = Uuid::now_v7();
    let mut missing_body = body.clone();
    missing_body["target"]["object_id"] = json!(missing);
    let (status, refused) = post_link(app, admin, &missing_body).await?;
    assert_eq!(status, StatusCode::NOT_FOUND, "{refused}");
    assert!(
        refused
            .to_string()
            .contains("Sync binding target not found"),
        "{refused}"
    );
    assert!(!refused.to_string().contains(&missing.to_string()));

    // The target is already held by another external identity.
    let occupied_external = "9001";
    sqlx::query(
        "INSERT INTO sync_inventory_binding (domain_id,source_entity,external_id,target_entity,local_id) \
         VALUES ($1,'dcim.sites',$2,'piping.inventory.site',$3)",
    )
    .bind(domain)
    .bind(occupied_external)
    .bind(site)
    .execute(pool)
    .await?;
    let (status, refused) = post_link(app, admin, &body).await?;
    let rendered = refused.to_string();
    assert_eq!(status, StatusCode::CONFLICT, "{refused}");
    assert!(
        rendered.contains("stale_observation") || rendered.contains("sync_binding:occupied"),
        "{refused}"
    );
    assert!(!rendered.contains(occupied_external));
    let bindings: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1 AND local_id=$2",
    )
    .bind(domain)
    .bind(site)
    .fetch_one(pool)
    .await?;
    assert_eq!(bindings, 1, "the foreign binding must stay alone");
    let after = link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;
    assert!(after.binding.is_none());
    assert_eq!(after.commands, 0);
    assert_eq!(after.link_audits, 0);

    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn link_audit_failure_rolls_back_the_binding_and_receipt() -> TestResult {
    let harness = isolated_app::harness("pip467_link_audit_rollback", 48).await?;
    let app = &harness.app;
    let pool = &harness.state.db_pool;
    let admin = &harness.cookie;

    let mock = LinkMockNetbox::spawn(link_site_record(4242, "remote-audit-site")).await?;
    let domain = seed_domain(pool).await?;
    let transport = seed_link_transport(pool, domain, &mock.base_url).await?;
    let site = create_local_site(app, admin, &format!("link-audit-{}", unique_suffix())).await?;
    let document = seed_site_mapping(&harness.state, transport).await?;
    let preview = link_preview(app, admin, transport, &document, LINK_EXTERNAL_ID, site).await?;
    let command_id = Uuid::now_v7();
    let body = link_command(&preview, command_id);
    let before = link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;

    let suffix = Uuid::now_v7().simple().to_string();
    let function = format!("link_audit_fail_{suffix}");
    let trigger = format!("link_audit_fail_{suffix}");
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "CREATE FUNCTION {function}() RETURNS trigger LANGUAGE plpgsql AS $$ \
         BEGIN IF NEW.event_type = 'sync.binding.linked' AND NEW.target_id = '{site}'::uuid \
         THEN RAISE EXCEPTION 'synthetic link audit failure'; END IF; RETURN NEW; END $$"
    )))
    .execute(pool)
    .await?;
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "CREATE TRIGGER {trigger} BEFORE INSERT ON audit_event FOR EACH ROW EXECUTE FUNCTION {function}()"
    )))
    .execute(pool)
    .await?;
    let (status, refused) = post_link(app, admin, &body).await?;
    sqlx::query(sqlx::AssertSqlSafe(format!(
        "DROP TRIGGER {trigger} ON audit_event"
    )))
    .execute(pool)
    .await?;
    sqlx::query(sqlx::AssertSqlSafe(format!("DROP FUNCTION {function}()")))
        .execute(pool)
        .await?;
    assert!(status.is_server_error(), "{status} {refused}");

    let after = link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;
    assert!(
        after.binding.is_none(),
        "the failed audit must roll back the binding"
    );
    assert_eq!(
        after.commands, 0,
        "the failed audit must roll back the receipt"
    );
    assert_eq!(after.link_audits, 0);
    assert_eq!(after.site, before.site);
    assert_eq!(after.site_xmin, before.site_xmin);
    assert_eq!(after.live_states, before.live_states);
    assert_eq!(after.outbound, before.outbound);

    isolated_app::shutdown(harness).await?;
    Ok(())
}

#[tokio::test]
#[ignore = "requires PostgreSQL and Redis"]
async fn link_replay_after_unlink_does_not_resurrect_the_binding() -> TestResult {
    let harness = isolated_app::harness("pip467_link_unlink", 49).await?;
    let app = &harness.app;
    let pool = &harness.state.db_pool;
    let admin = &harness.cookie;

    let mock = LinkMockNetbox::spawn(link_site_record(4242, "remote-unlink-site")).await?;
    let domain = seed_domain(pool).await?;
    let transport = seed_link_transport(pool, domain, &mock.base_url).await?;
    let site = create_local_site(app, admin, &format!("link-unlink-{}", unique_suffix())).await?;
    let document = seed_site_mapping(&harness.state, transport).await?;
    let link_preview_value =
        link_preview(app, admin, transport, &document, LINK_EXTERNAL_ID, site).await?;
    let command_id = Uuid::now_v7();
    let body = link_command(&link_preview_value, command_id);
    let (status, applied) = post_link(app, admin, &body).await?;
    assert_eq!(status, StatusCode::OK, "{applied}");

    // A discrepancy over the linked pair lets the canonical Unlink decision
    // remove the binding without a second binding fixture.
    let field = first_site_field()?;
    let key = live_state::LiveKey {
        identity: live_state::LiveIdentity {
            domain_id: domain,
            source_entity: netbox_source(InventoryEntity::Site),
            entity: InventoryEntity::Site,
            external_id: Some(LINK_EXTERNAL_ID.to_string()),
        },
        local_id: site,
    };
    let fingerprint = live_state::mapping_fingerprint(&key, &document)?;
    let conflict = seed_live_pair(
        pool,
        &key,
        &fingerprint,
        "manual_conflict",
        &observation(&field),
        None,
    )
    .await?;
    sqlx::query(
        "INSERT INTO sync_live_field (domain_id,source_entity,local_id,source_field,field_fingerprint,local_present,local_value,remote_present,remote_value) \
         VALUES ($1,'dcim.sites',$2,$3,'f',true,$4,true,$5)",
    )
    .bind(domain)
    .bind(site)
    .bind(&field)
    .bind(json!("local"))
    .bind(json!("remote"))
    .execute(pool)
    .await?;
    let prepared = preview(app, admin, transport, conflict).await?;
    let unlink = command(&prepared, &fingerprint, "unlink", Uuid::now_v7());
    let (status, unlinked) = decide(app, admin, transport, conflict, &unlink).await?;
    assert_eq!(status, StatusCode::OK, "{unlinked}");
    assert_eq!(unlinked["outcome"], "applied");
    let bound_after_unlink: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM sync_inventory_binding \
         WHERE domain_id=$1 AND source_entity='dcim.sites' AND external_id=$2 AND local_id=$3",
    )
    .bind(domain)
    .bind(LINK_EXTERNAL_ID)
    .bind(site)
    .fetch_one(pool)
    .await?;
    assert_eq!(bound_after_unlink, 0);

    // The old receipt replays without reopening the retired binding.
    let (status, replayed) = post_link(app, admin, &body).await?;
    assert_eq!(status, StatusCode::OK, "{replayed}");
    assert_eq!(replayed, applied);
    let after = link_state_snapshot(pool, domain, site, LINK_EXTERNAL_ID, command_id).await?;
    assert!(
        after.binding.is_none(),
        "a replay must not resurrect the binding"
    );
    assert_eq!(
        after.commands, 1,
        "a replay must not write a second receipt"
    );
    assert_eq!(
        after.link_audits, 1,
        "a replay must not write a second audit"
    );
    let lifecycle: String = sqlx::query_scalar(
        "SELECT lifecycle FROM sync_live_state \
         WHERE domain_id=$1 AND source_entity='dcim.sites' AND local_id=$2",
    )
    .bind(domain)
    .bind(site)
    .fetch_one(pool)
    .await?;
    assert_eq!(lifecycle, "retired");

    isolated_app::shutdown(harness).await?;
    Ok(())
}
