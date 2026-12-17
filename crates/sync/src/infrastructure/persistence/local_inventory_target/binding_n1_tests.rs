//! Behavioral N:1 binding proof on synthetic data (PIP-468).
//!
//! One native row carries two source bindings. The test proves the read side
//! resolves each binding by its exact domain, capture refuses to choose one,
//! shared-row writes/deletes are refused, and an unlink keeps the native UUID,
//! foreign fields and the other binding's history. It also applies the new
//! migration to a pre-populated database and checks the old identity survives.

use super::*;
use crate::domain::{
    AbsencePolicy, CaptureDestination, ConflictMode, InventoryCommitAuthorisation,
    MappingConfiguration, MappingConfigurationStatus, MappingDirection, MappingRef, MappingTarget,
    OutboundBindingChange, OutboundEvent, OutboundEventStatus, Provider, ProviderType,
};
use crate::infrastructure::persistence::capture::SqlxCapturedChangeRepository;
use crate::infrastructure::persistence::live_state;
use crate::infrastructure::{
    MappingConfigurationRepository, MappingVersionBase, OutboundEventRepository,
    ProviderRepository, SqlxMappingConfigurationRepository, SqlxOutboundEventRepository,
    SqlxProviderRepository,
};
use chrono::Utc;
use futures_util::future::BoxFuture;
use piping_inventory_domain::access_control::domain::Action;
use serde_json::json;
use sqlx::PgPool;
use sqlx::migrate::Migrator;
use std::path::{Path, PathBuf};

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// Copy the `1..=75` migrations into a temporary source and apply them, leaving
/// the baseline before PIP-468. The disposable database must be empty when the
/// test starts.
async fn apply_pre_pip468_baseline(pool: &PgPool, all_migrations: &Path) -> TestResult<PathBuf> {
    let tail = std::env::temp_dir().join(format!("pip468-migrations-{}", Uuid::now_v7()));
    std::fs::create_dir_all(&tail)?;
    for entry in std::fs::read_dir(all_migrations)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let version: i64 = name
            .split_once('_')
            .and_then(|(version, _)| version.parse().ok())
            .unwrap_or(0);
        if name.ends_with(".sql") && version <= 75 {
            std::fs::copy(entry.path(), tail.join(&name))?;
        }
    }
    Migrator::new(tail.as_path()).await?.run(pool).await?;
    Ok(tail)
}

#[tokio::test]
#[ignore = "requires an empty disposable PostgreSQL database"]
async fn n1_read_set_unlink_upgrade_and_shared_row_refusals() -> TestResult {
    let url = std::env::var("PIPING_DATABASE__URL")?;
    let pool = PgPool::connect(&url).await?;
    let all_migrations = std::path::PathBuf::from(concat!(
        env!("CARGO_MANIFEST_DIR"),
        "/../../apps/api/migrations"
    ));

    // --- Upgrade fixture: the 1.0 baseline before PIP-468. -----------------
    let tail = apply_pre_pip468_baseline(&pool, &all_migrations).await?;
    let local_id = Uuid::now_v7();
    let left = Uuid::now_v7();
    let right = Uuid::now_v7();
    sqlx::query("INSERT INTO sync_domain (id, name) VALUES ($1, 'n1-left'), ($2, 'n1-right')")
        .bind(left)
        .bind(right)
        .execute(&pool)
        .await?;
    // The native capture trigger requires explicit mutation provenance.
    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL piping.inventory_origin = 'native'")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO dcim_site \
         (id, custom_field_data, name, slug, status, facility, description, \
          physical_address, shipping_address, comments) \
         VALUES ($1, $2, 'n1-site', 'n1-site', 'active', '', 'native-owned', \
                 'addr-a', 'addr-b', '')",
    )
    .bind(local_id)
    .bind(json!({"foreign": "kept"}))
    .execute(&mut *tx)
    .await?;
    // v75 allowed one local UUID to name a Site and a Region binding in the
    // same domain; the upgrade must keep both.
    sqlx::query(
        "INSERT INTO dcim_region \
         (id, custom_field_data, name, slug, description, lft, rght, tree_id, level, comments) \
         VALUES ($1, $2, 'n1-region', 'n1-region', 'native-region', 1, 2, 1, 0, '')",
    )
    .bind(local_id)
    .bind(json!({"foreign": "kept"}))
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;
    sqlx::query(
        "INSERT INTO sync_inventory_binding \
         (domain_id, source_entity, external_id, target_entity, local_id) \
         VALUES ($1, 'dcim.sites', '1', 'piping.inventory.site', $2), \
                ($1, 'dcim.regions', '1', 'piping.inventory.region', $2)",
    )
    .bind(left)
    .bind(local_id)
    .execute(&pool)
    .await?;
    let legacy_left = Uuid::now_v7();
    let legacy_right = Uuid::now_v7();
    // v75 could replay the first lost POST against Y and record success. Keep
    // an unreplayed failure on a separate row and transport as a control.
    let legacy_creates = [
        (
            Uuid::now_v7(),
            legacy_left,
            legacy_right,
            "succeeded",
            2_i64,
        ),
        (Uuid::now_v7(), legacy_right, legacy_left, "dead_letter", 1),
    ];
    let never_sent = Uuid::now_v7();
    for (domain, name) in [
        (legacy_left, "n1-legacy-left"),
        (legacy_right, "n1-legacy-right"),
    ] {
        sqlx::query("INSERT INTO sync_domain (id, name) VALUES ($1, $2)")
            .bind(domain)
            .bind(name)
            .execute(&pool)
            .await?;
        let principal = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO service_principal \
             (id, name, slug, description, kind, owner_domain_id) \
             VALUES ($1, $2, $3, 'legacy fixture', 'inventory_source', $4)",
        )
        .bind(principal)
        .bind(name)
        .bind(format!("legacy-{}", domain.simple()))
        .bind(domain)
        .execute(&pool)
        .await?;
        sqlx::query(
            "INSERT INTO sync_provider \
             (id, domain_id, name, provider_type, config, is_enabled, service_principal_id) \
             VALUES ($1, $1, $2, 'netbox', jsonb_build_object('sync_mode','bidirectional'), true, $3)",
        )
        .bind(domain)
        .bind(name)
        .bind(principal)
        .execute(&pool)
        .await?;
    }
    let legacy_mapping = Uuid::now_v7();
    sqlx::query(
        "WITH rule AS (
             INSERT INTO mapping_configurations
                 (logical_id, version_id, name, source_provider_id, status, direction, conflict_mode)
             VALUES ($1, 1, 'legacy Site', $2, 'active', 'bidirectional', 'source_wins')
             RETURNING logical_id
         )
         INSERT INTO entity_mappings
             (id, mapping_config_logical_id, mapping_config_version_id, source_entity, target_entity, enabled)
         SELECT gen_random_uuid(), logical_id, 1, 'dcim.sites', 'piping.inventory.site', true FROM rule",
    )
    .bind(legacy_mapping)
    .bind(legacy_left)
    .execute(&pool)
    .await?;
    for (row, source, _, status, generation) in legacy_creates {
        sqlx::query(
            "INSERT INTO sync_outbound_event \
             (id, source_id, resource_type, operation, payload, status, attempts, \
              claim_id, claim_generation, processed_at) \
             VALUES (gen_random_uuid(), $1, 'dcim.sites', 'create', $2, $3, 1, \
                     gen_random_uuid(), $4, now())",
        )
        .bind(source)
        .bind(json!({"local_id": row}))
        .bind(status)
        .bind(generation)
        .execute(&pool)
        .await?;
        sqlx::query(
            "INSERT INTO sync_inventory_binding \
             (domain_id, source_entity, external_id, target_entity, local_id) \
             VALUES ($1, 'dcim.sites', 'Y', 'piping.inventory.site', $2)",
        )
        .bind(source)
        .bind(row)
        .execute(&pool)
        .await?;
    }
    sqlx::query(
        "INSERT INTO sync_outbound_event \
         (id, source_id, resource_type, operation, payload, status, attempts) \
         VALUES (gen_random_uuid(), $1, 'dcim.sites', 'create', $2, 'succeeded', 0)",
    )
    .bind(legacy_left)
    .bind(json!({"local_id": never_sent}))
    .execute(&pool)
    .await?;

    // --- Upgrade to PIP-468: existing identity is conserved. ---------------
    piping_inventory_domain::inventory::infrastructure::migrations::run_migrations_from(
        &pool,
        std::path::Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../apps/api/migrations"
        )),
    )
    .await?;
    std::fs::remove_dir_all(&tail).ok();
    let kept: (Uuid, String, Value, String, String) = sqlx::query_as(
        "SELECT id, description, custom_field_data, physical_address, shipping_address \
         FROM dcim_site WHERE id = $1",
    )
    .bind(local_id)
    .fetch_one(&pool)
    .await?;
    assert_eq!(kept.0, local_id, "upgrade must keep the native row UUID");
    assert_eq!(kept.1, "native-owned");
    assert_eq!(kept.2, json!({"foreign": "kept"}));
    assert_eq!(kept.3, "addr-a");
    assert_eq!(kept.4, "addr-b");
    let kept_binding: (String, Uuid) = sqlx::query_as(
        "SELECT external_id, local_id FROM sync_inventory_binding \
         WHERE domain_id = $1 AND source_entity = 'dcim.sites' \
           AND target_entity = 'piping.inventory.site'",
    )
    .bind(left)
    .fetch_one(&pool)
    .await?;
    assert_eq!(
        kept_binding,
        ("1".to_string(), local_id),
        "upgrade must keep the existing binding identity"
    );
    let kept_region: (Uuid, String, Value) =
        sqlx::query_as("SELECT id, description, custom_field_data FROM dcim_region WHERE id = $1")
            .bind(local_id)
            .fetch_one(&pool)
            .await?;
    assert_eq!(kept_region.0, local_id, "upgrade must keep the Region UUID");
    assert_eq!(kept_region.1, "native-region");
    assert_eq!(kept_region.2, json!({"foreign": "kept"}));
    let kept_region_binding: (Uuid,) = sqlx::query_as(
        "SELECT local_id FROM sync_inventory_binding \
         WHERE domain_id = $1 AND source_entity = 'dcim.regions' \
           AND target_entity = 'piping.inventory.region' AND external_id = '1'",
    )
    .bind(left)
    .fetch_one(&pool)
    .await?;
    assert_eq!(
        kept_region_binding.0, local_id,
        "the same local UUID must keep its Region binding"
    );
    let presend_held: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM sync_inventory_create_claim WHERE local_id=$1)",
    )
    .bind(never_sent)
    .fetch_one(&pool)
    .await?;
    assert!(!presend_held, "a never-attempted create needs no hold");
    let providers = SqlxProviderRepository::new(pool.clone());
    let outbox = SqlxOutboundEventRepository::new(pool.clone());
    let legacy_target = InventoryEntity::Site.target_key();
    for (row, source, other, status, _) in legacy_creates {
        let claim: (Option<Uuid>, Option<Uuid>, String) = sqlx::query_as(
            "SELECT source_id, domain_id, owner_kind FROM sync_inventory_create_claim \
             WHERE target_entity=$1 AND local_id=$2",
        )
        .bind(&legacy_target)
        .bind(row)
        .fetch_one(&pool)
        .await?;
        assert_eq!(claim, (None, None, "legacy_uncertain".to_string()));
        assert!(matches!(
            providers.delete(source).await,
            Err(AppError::Conflict(reason)) if reason == "outbound_create:transport_has_uncertain_create"
        ));
        let recorded: String = sqlx::query_scalar(
            "SELECT status FROM sync_outbound_event \
             WHERE source_id=$1 AND payload->>'local_id'=$2 AND attempts=1",
        )
        .bind(source)
        .bind(row.to_string())
        .fetch_one(&pool)
        .await?;
        assert_eq!(recorded, status, "the original audit event survives");
        let capture = SqlxCapturedChangeRepository::new();
        let mut probe = pool.begin().await?;
        let bound = capture
            .resolve_destination(&mut probe, InventoryEntity::Site, row)
            .await?;
        probe.rollback().await?;
        let expected = if source == legacy_left {
            CaptureDestination::Ready {
                provider_id: source,
                mapping: MappingRef::new(legacy_mapping, 1),
            }
        } else {
            CaptureDestination::BoundUnavailable { domain_id: source }
        };
        assert_eq!(bound, expected, "the binding still routes its own edits");
        let unlinked = sqlx::query(
            "DELETE FROM sync_inventory_binding WHERE domain_id=$1 AND local_id=$2 AND external_id='Y'",
        )
        .bind(source)
        .bind(row)
        .execute(&pool)
        .await?;
        assert_eq!(unlinked.rows_affected(), 1);
        let mut probe = pool.begin().await?;
        let unbound = capture
            .resolve_destination(&mut probe, InventoryEntity::Site, row)
            .await?;
        probe.rollback().await?;
        assert_eq!(unbound, CaptureDestination::Ambiguous);
        let event = OutboundEvent {
            id: Uuid::now_v7(),
            source_id: other,
            resource_type: InventoryEntity::Site.source_key().to_string(),
            operation: "create".to_string(),
            payload: json!({ "local_id": row }),
            status: OutboundEventStatus::Pending,
            attempts: 0,
            claim_id: None,
            claim_generation: 0,
            recovered: false,
            next_attempt_at: None,
            processed_at: None,
            correlation_id: None,
            last_error: None,
            created_at: Utc::now(),
        };
        outbox.enqueue(&event).await?;
        let replay = outbox
            .claim(event.id)
            .await?
            .ok_or("the other domain must be able to claim its event")?;
        assert!(
            !outbox
                .begin_create_attempt(&replay, &legacy_target, row)
                .await?,
            "a v75 {status} cannot authorize another POST after Y is unlinked"
        );
    }

    // --- N:1 read: two sources are two concrete bindings of one row. -------
    sqlx::query(
        "INSERT INTO sync_inventory_binding \
         (domain_id, source_entity, external_id, target_entity, local_id) \
         VALUES ($1, 'dcim.sites', '7', 'piping.inventory.site', $2)",
    )
    .bind(right)
    .bind(local_id)
    .execute(&pool)
    .await?;
    for (domain, external) in [(left, "1"), (right, "7")] {
        sqlx::query(
            "INSERT INTO sync_live_state \
             (domain_id, source_entity, local_id, target_entity, external_id, mapping_fingerprint) \
             VALUES ($1, 'dcim.sites', $2, 'piping.inventory.site', $3, 'fingerprint')",
        )
        .bind(domain)
        .bind(local_id)
        .bind(external)
        .execute(&pool)
        .await?;
    }

    let catalog = LocalInventoryCatalog::new(pool.clone());
    let bindings = catalog
        .bindings_for_local(InventoryEntity::Site, local_id)
        .await?;
    assert_eq!(bindings.len(), 2, "both concrete bindings must be visible");
    let mut seen: Vec<(Uuid, String)> = bindings
        .iter()
        .map(|binding| {
            (
                binding.identity.domain_id,
                binding.identity.external_id.clone(),
            )
        })
        .collect();
    seen.sort();
    let mut expected = vec![(left, "1".to_string()), (right, "7".to_string())];
    expected.sort();
    assert_eq!(seen, expected);

    let region_bindings = catalog
        .bindings_for_local(InventoryEntity::Region, local_id)
        .await?;
    assert_eq!(
        region_bindings.len(),
        1,
        "the shared local UUID keeps one concrete Region binding"
    );
    assert_eq!(region_bindings[0].identity.domain_id, left);
    assert_eq!(region_bindings[0].identity.external_id, "1");

    let exact_left = catalog
        .binding_for_local_in_domain(InventoryEntity::Site, local_id, left)
        .await?
        .expect("left binding");
    let exact_right = catalog
        .binding_for_local_in_domain(InventoryEntity::Site, local_id, right)
        .await?
        .expect("right binding");
    assert_eq!(exact_left.identity.external_id, "1");
    assert_eq!(exact_right.identity.external_id, "7");
    assert!(
        catalog
            .binding_for_local_in_domain(InventoryEntity::Site, local_id, Uuid::now_v7())
            .await?
            .is_none(),
        "an unrelated domain owns no binding"
    );

    // Capture routing refuses to pick one of two bound domains.
    let mut probe = pool.begin().await?;
    let destination = SqlxCapturedChangeRepository::new()
        .resolve_destination(&mut probe, InventoryEntity::Site, local_id)
        .await?;
    probe.rollback().await?;
    assert_eq!(destination, CaptureDestination::Ambiguous);

    // --- Shared row: no write/delete may act on it. ------------------------
    let mut tx = pool.begin().await?;
    let refusal = ensure_exclusive_binding(&mut tx, InventoryEntity::Site, local_id).await;
    assert!(
        matches!(refusal, Err(AppError::Conflict(ref reason)) if reason.contains("shared_local_target")),
        "a shared native row must refuse a single-writer decision"
    );
    tx.rollback().await?;

    // The schema boundary: one binding per domain per native row, but another
    // domain may bind the same row.
    let mut tx = pool.begin().await?;
    let duplicate = sqlx::query(
        "INSERT INTO sync_inventory_binding \
         (domain_id, source_entity, external_id, target_entity, local_id) \
         VALUES ($1, 'dcim.sites', '99', 'piping.inventory.site', $2)",
    )
    .bind(right)
    .bind(local_id)
    .execute(&mut *tx)
    .await;
    assert!(
        duplicate.is_err(),
        "a domain cannot hold two identities for one native row"
    );
    tx.rollback().await?;
    let mut tx = pool.begin().await?;
    let third = Uuid::now_v7();
    sqlx::query("INSERT INTO sync_domain (id, name) VALUES ($1, 'n1-third')")
        .bind(third)
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO sync_inventory_binding \
         (domain_id, source_entity, external_id, target_entity, local_id) \
         VALUES ($1, 'dcim.sites', '3', 'piping.inventory.site', $2)",
    )
    .bind(third)
    .bind(local_id)
    .execute(&mut *tx)
    .await?;
    tx.rollback().await?;

    // --- Unlink one binding: native row, foreign fields and history stay. ---
    let mut tx = pool.begin().await?;
    remove_binding(&mut tx, &exact_left).await?;
    live_state::retire_local(&mut tx, left, InventoryEntity::Site, local_id).await?;
    tx.commit().await?;

    let remaining = catalog
        .bindings_for_local(InventoryEntity::Site, local_id)
        .await?;
    assert_eq!(remaining.len(), 1);
    assert_eq!(remaining[0].identity.domain_id, right);
    assert_eq!(remaining[0].identity.external_id, "7");
    let after: (Uuid, String, Value, String, String) = sqlx::query_as(
        "SELECT id, description, custom_field_data, physical_address, shipping_address \
         FROM dcim_site WHERE id = $1",
    )
    .bind(local_id)
    .fetch_one(&pool)
    .await?;
    assert_eq!(after, kept, "unlink must not touch the native row");
    let history: Vec<(Uuid, String)> = sqlx::query_as(
        "SELECT domain_id, lifecycle FROM sync_live_state \
         WHERE source_entity = 'dcim.sites' AND local_id = $1",
    )
    .bind(local_id)
    .fetch_all(&pool)
    .await?;
    let mut observed = history;
    observed.sort();
    let mut expected = vec![(left, "retired".to_string()), (right, "active".to_string())];
    expected.sort();
    assert_eq!(observed, expected, "unlink retires only its own history");

    Ok(())
}

/// The claim test calls the dispatcher boundary directly; authority is already
/// covered by the auth suites, so this boundary records no policy decisions.
struct AllowAll;

impl InventoryCommitAuthorisation for AllowAll {
    fn ensure_owned(&self) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async { Ok(()) })
    }

    fn ensure_reference_access(&self, _: Uuid, _: Value) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async { Ok(()) })
    }

    fn ensure_mutation_access(
        &self,
        _: Action,
        _: Uuid,
        _: Value,
    ) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async { Ok(()) })
    }
}

#[tokio::test]
#[ignore = "requires an empty disposable PostgreSQL database"]
async fn one_outbound_create_claim_blocks_the_second_domain() -> TestResult {
    let url = std::env::var("PIPING_DATABASE__URL")?;
    let pool = PgPool::connect(&url).await?;
    piping_inventory_domain::inventory::infrastructure::migrations::run_migrations_from(
        &pool,
        std::path::Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../apps/api/migrations"
        )),
    )
    .await?;
    let providers = SqlxProviderRepository::new(pool.clone());
    let outbox = SqlxOutboundEventRepository::new(pool.clone());
    let left_domain = Uuid::now_v7();
    let right_domain = Uuid::now_v7();
    let left_provider = left_domain;
    let right_provider = right_domain;
    for (id, domain, name) in [
        (left_provider, left_domain, "claim-left"),
        (right_provider, right_domain, "claim-right"),
    ] {
        providers
            .create(Provider {
                id,
                domain_id: domain,
                name: name.into(),
                provider_type: ProviderType::Netbox,
                config: json!({}),
                is_enabled: true,
            })
            .await?;
    }
    let local_id = Uuid::now_v7();
    let event = |source_id| OutboundEvent {
        id: Uuid::now_v7(),
        source_id,
        resource_type: InventoryEntity::Site.source_key().to_string(),
        operation: "create".to_string(),
        payload: json!({ "local_id": local_id.to_string() }),
        status: OutboundEventStatus::Pending,
        attempts: 0,
        claim_id: None,
        claim_generation: 0,
        recovered: false,
        next_attempt_at: None,
        processed_at: None,
        correlation_id: None,
        last_error: None,
        created_at: Utc::now(),
    };
    let left_event = event(left_provider);
    let right_event = event(right_provider);
    outbox.enqueue(&left_event).await?;
    outbox.enqueue(&right_event).await?;
    let left = outbox
        .claim(left_event.id)
        .await?
        .ok_or("left create event must be claimable")?;
    let right = outbox
        .claim(right_event.id)
        .await?
        .ok_or("right create event must be claimable")?;
    let target = InventoryEntity::Site.target_key();

    assert!(
        outbox
            .begin_create_attempt(&left, &target, local_id)
            .await?,
        "the first domain claims the native row"
    );
    let mut probe = pool.begin().await?;
    let destination = SqlxCapturedChangeRepository::new()
        .resolve_destination(&mut probe, InventoryEntity::Site, local_id)
        .await?;
    probe.rollback().await?;
    assert_eq!(
        destination,
        CaptureDestination::Ambiguous,
        "capture enqueue must not start a second create while the claim is held"
    );
    assert!(
        !outbox
            .begin_create_attempt(&right, &target, local_id)
            .await?,
        "a second domain must not start a remote create for the claimed row"
    );
    // A fresh dispatcher instance stands in for a process restart: the durable
    // claim, not in-memory state, keeps the second domain out.
    let restarted = SqlxOutboundEventRepository::new(pool.clone());
    assert!(
        !restarted
            .begin_create_attempt(&right, &target, local_id)
            .await?,
        "a restarted dispatcher must not start the second domain's POST"
    );
    let claims: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_inventory_create_claim")
        .fetch_one(&pool)
        .await?;
    assert_eq!(claims, 1);

    // Until the first create commits, the claim keeps blocking the second
    // domain, including an uncertain outcome that never reaches `complete`.
    assert!(
        !outbox
            .begin_create_attempt(&right, &target, local_id)
            .await?,
        "an incomplete first create still blocks the second domain"
    );

    // The marker is in the DB; the original in-memory event still says zero.
    assert_eq!(left.attempts, 0);
    assert!(matches!(
        outbox.complete(&left, OutboundBindingChange::None, &AllowAll).await,
        Err(AppError::Conflict(reason)) if reason == "outbound_create:causal_identity_unproven"
    ));
    // Only the confirmed binding releases this claim.
    let binding = InventoryBinding {
        identity: InventoryIdentity::netbox(left_domain, InventoryEntity::Site, &json!("1"))?,
        local_id,
    };
    outbox
        .complete(&left, OutboundBindingChange::Bind(binding), &AllowAll)
        .await?;
    let claims: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_inventory_create_claim")
        .fetch_one(&pool)
        .await?;
    assert_eq!(claims, 0, "a committed create releases its claim");
    let bindings: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE local_id=$1")
            .bind(local_id)
            .fetch_one(&pool)
            .await?;
    assert_eq!(bindings, 1);
    assert!(
        !outbox
            .begin_create_attempt(&right, &target, local_id)
            .await?,
        "the second domain cannot create after the first bound the row"
    );

    // A prior same-domain binding does not prove that this event's POST made
    // that remote object: an attempted create replay holds, keeps the claim,
    // and never reports success.
    sqlx::query(
        "INSERT INTO sync_inventory_create_claim \
         (target_entity, local_id, source_id, domain_id, event_id, claim_generation, owner_kind) \
         VALUES ($1, $2, $3, $4, $5, 0, 'event')",
    )
    .bind(&target)
    .bind(local_id)
    .bind(left_provider)
    .bind(left_domain)
    .bind(Uuid::now_v7())
    .execute(&pool)
    .await?;
    let attempted_replay = event(left_provider);
    outbox.enqueue(&attempted_replay).await?;
    sqlx::query("UPDATE sync_outbound_event SET attempts=1 WHERE id=$1")
        .bind(attempted_replay.id)
        .execute(&pool)
        .await?;
    let attempted_replay = outbox
        .claim(attempted_replay.id)
        .await?
        .ok_or("attempted replay must be claimable")?;
    assert!(matches!(
        outbox
            .complete(&attempted_replay, OutboundBindingChange::None, &AllowAll)
            .await,
        Err(AppError::Conflict(_))
    ));
    let pending_claims: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM sync_inventory_create_claim \
         WHERE target_entity=$1 AND local_id=$2",
    )
    .bind(&target)
    .bind(local_id)
    .fetch_one(&pool)
    .await?;
    assert_eq!(pending_claims, 1, "the uncertain attempt keeps its claim");
    let status: String = sqlx::query_scalar("SELECT status FROM sync_outbound_event WHERE id=$1")
        .bind(attempted_replay.id)
        .fetch_one(&pool)
        .await?;
    assert_ne!(status, "succeeded", "an unproven replay must not succeed");

    // A pre-send duplicate (attempts=0) did not POST: it may acknowledge, but
    // only its own exact claim, never the old uncertain one.
    let presend = event(left_provider);
    outbox.enqueue(&presend).await?;
    let presend = outbox
        .claim(presend.id)
        .await?
        .ok_or("pre-send replay must be claimable")?;
    outbox
        .complete(&presend, OutboundBindingChange::None, &AllowAll)
        .await?;
    let pending_claims: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM sync_inventory_create_claim \
         WHERE target_entity=$1 AND local_id=$2",
    )
    .bind(&target)
    .bind(local_id)
    .fetch_one(&pool)
    .await?;
    assert_eq!(
        pending_claims, 1,
        "a pre-send ack leaves the old uncertain claim in place"
    );

    Ok(())
}

/// Field-authority prewrite proof on the canonical `plan_read_only` path.
///
/// A PVE source kind (`pve.qemu-vms`) has no NetBox source-key entry; the
/// native model must come from the binding `target_entity`. Unknown target and
/// private foreign field are one value-free hold, and the plan writes nothing.
/// A confirmed disjoint mapping is not an apply authority: the shared native
/// row still hits the unchanged single-writer guard.
#[tokio::test]
#[ignore = "requires an empty disposable PostgreSQL database"]
async fn field_authority_holds_unknown_and_disjoint_stays_single_writer() -> TestResult {
    use crate::domain::{
        Absent, ConflictMode, MappingConfigurationStatus, MappingDirection, MappingTarget,
        SourceIdentity,
    };

    fn vm_configuration(provider_id: Uuid) -> MappingConfigDocument {
        let mut config = MappingConfigDocument {
            absence_policy: Default::default(),
            selection: None,
            reference: MappingRef::new(Uuid::now_v7(), 1),
            name: "field-authority-netbox".into(),
            description: None,
            source_provider_id: provider_id,
            source_domain_id: provider_id,
            target: MappingTarget::LocalInventory,
            status: MappingConfigurationStatus::Active,
            direction: MappingDirection::Pull,
            conflict_mode: ConflictMode::SourceWins,
            created_by: None,
            created_at: Utc::now(),
            retired_at: None,
            entity_mappings: Vec::new(),
            field_mappings: Vec::new(),
        };
        let mapping_id = Uuid::now_v7();
        config.entity_mappings.push(EntityMapping {
            id: mapping_id,
            mapping_config_logical_id: config.reference.logical_id,
            mapping_config_version_id: config.reference.version_id,
            source_entity: "virtualization.virtual-machines".into(),
            target_entity: InventoryEntity::VirtualMachine.target_key(),
            enabled: true,
            created_at: Utc::now(),
        });
        for field in InventoryEntity::VirtualMachine.field_iter() {
            let mapped = field.name() == "name";
            if !mapped && field.absent() != Absent::Reject {
                continue;
            }
            let expression = if mapped {
                json!({"op": "identity", "args": [{"field": "name"}]})
            } else {
                json!({"op": "literal", "args": [match field.name() {
                    "status" => "active",
                    "start_on_boot" => "no",
                    _ => "",
                }]})
            };
            config.field_mappings.push(FieldMapping {
                id: Uuid::now_v7(),
                entity_mapping_id: mapping_id,
                source_field: field.name().into(),
                target_field: field.name().into(),
                forward_transform_json: expression,
                reverse_transform_json: None,
                round_trip_critical: false,
                created_at: Utc::now(),
            });
        }
        config
    }

    async fn other_rule(
        pool: &PgPool,
        provider: Uuid,
        target_entity: &str,
        target_field: &str,
    ) -> TestResult<(Uuid, Uuid)> {
        let logical_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO mapping_configurations \
             (logical_id, version_id, name, source_provider_id, status, direction, conflict_mode) \
             VALUES ($1, 1, 'pve', $2, 'active', 'pull', 'source_wins')",
        )
        .bind(logical_id)
        .bind(provider)
        .execute(pool)
        .await?;
        let entity_mapping_id = Uuid::now_v7();
        sqlx::query(
            "INSERT INTO entity_mappings \
             (id, mapping_config_logical_id, mapping_config_version_id, \
              source_entity, target_entity, enabled) \
             VALUES ($1, $2, 1, 'pve.qemu-vms', $3, true)",
        )
        .bind(entity_mapping_id)
        .bind(logical_id)
        .bind(target_entity)
        .execute(pool)
        .await?;
        sqlx::query(
            "INSERT INTO field_mappings \
             (id, entity_mapping_id, source_field, target_field, forward_transform) \
             VALUES ($1, $2, $3, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(entity_mapping_id)
        .bind(target_field)
        .bind(json!({"op": "identity", "args": [{"field": target_field}]}))
        .execute(pool)
        .await?;
        Ok((logical_id, entity_mapping_id))
    }

    let url = std::env::var("PIPING_DATABASE__URL")?;
    let pool = PgPool::connect(&url).await?;
    piping_inventory_domain::inventory::infrastructure::migrations::run_migrations_from(
        &pool,
        std::path::Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../apps/api/migrations"
        )),
    )
    .await?;
    let providers = SqlxProviderRepository::new(pool.clone());
    let source_domain = Uuid::now_v7();
    let other_domain = Uuid::now_v7();
    for (id, name, kind) in [
        (
            source_domain,
            "field-authority-netbox",
            ProviderType::Netbox,
        ),
        (other_domain, "field-authority-pve", ProviderType::Proxmox),
    ] {
        providers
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

    let config = vm_configuration(source_domain);
    let record = SourceRecord::new(
        SourceIdentity::new(
            source_domain,
            SourceEntity::new("virtualization.virtual-machines")?,
            "1",
        )?,
        serde_json::Map::from_iter([("name".into(), json!("vm-1"))]),
    );
    let batch = assess_preparation(
        &config,
        &SourceSnapshot {
            coverage: None,
            records: vec![record],
        },
    )
    .batch
    .ok_or("synthetic VM batch rejected")?;
    let local_id = batch.rows[0].local_id();

    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL piping.inventory_origin = 'native'")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO virtualization_virtualmachine \
         (id, custom_field_data, name, status, comments, description, \
          interface_count, virtual_disk_count, serial, start_on_boot) \
         VALUES ($1, '{}'::jsonb, 'vm-1', 'active', '', '', 0, 0, '', 'no')",
    )
    .bind(local_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    let bind = |domain: Uuid, source: &'static str, external: &'static str, target: String| {
        let pool = pool.clone();
        async move {
            sqlx::query(
                "INSERT INTO sync_inventory_binding \
                 (domain_id, source_entity, external_id, target_entity, local_id) \
                 VALUES ($1, $2, $3, $4, $5)",
            )
            .bind(domain)
            .bind(source)
            .bind(external)
            .bind(target)
            .bind(local_id)
            .execute(&pool)
            .await?;
            Ok::<(), sqlx::Error>(())
        }
    };
    bind(
        source_domain,
        "virtualization.virtual-machines",
        "1",
        InventoryEntity::VirtualMachine.target_key(),
    )
    .await?;
    bind(
        other_domain,
        "pve.qemu-vms",
        "pve-1",
        InventoryEntity::VirtualMachine.target_key(),
    )
    .await?;

    let (_logical_id, entity_mapping_id) = other_rule(
        &pool,
        other_domain,
        &InventoryEntity::VirtualMachine.target_key(),
        "name",
    )
    .await?;
    let target = LocalInventoryCatalog::new(pool.clone());
    let jobs_before: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_job")
        .fetch_one(&pool)
        .await?;

    // PVE source kind with a known target is resolved by target: overlap is
    // named only from our own plan and is not silently disjoint.
    let report = target.plan_read_only(&batch).await?;
    assert!(
        report.findings.iter().any(|finding| {
            finding.code == FindingCode::FieldAuthorityOverlap
                && finding.field_path.as_deref() == Some("name")
        }),
        "PVE source kind must resolve through the native target: {:?}",
        report.findings
    );
    let encoded = serde_json::to_string(&report)?;
    assert!(
        !encoded.contains("pve.qemu-vms"),
        "the foreign origin kind must not be published"
    );

    // A private foreign target field is one value-free hold, never a hash of
    // its name or a per-field count.
    sqlx::query("UPDATE field_mappings SET target_field='private_secret', source_field='private_secret' WHERE entity_mapping_id=$1")
        .bind(entity_mapping_id)
        .execute(&pool)
        .await?;
    let report = target.plan_read_only(&batch).await?;
    let holds: Vec<_> = report
        .findings
        .iter()
        .filter(|finding| finding.code == FindingCode::FieldAuthorityHold)
        .collect();
    assert_eq!(holds.len(), 1, "private field must be one hold");
    assert!(holds[0].field_path.is_none(), "no foreign field path");
    let encoded = serde_json::to_string(&report)?;
    assert!(!encoded.contains("private_secret"));
    assert!(!encoded.contains(&digest(b"private_secret")));
    assert!(!report.analysis_complete);

    // A mapping target that does not resolve to the binding's native model is
    // one fail-closed hold, even though the source kind is known.
    sqlx::query(
        "UPDATE entity_mappings SET target_entity='piping.inventory.not_a_model' WHERE id=$1",
    )
    .bind(entity_mapping_id)
    .execute(&pool)
    .await?;
    let report = target.plan_read_only(&batch).await?;
    let holds: Vec<_> = report
        .findings
        .iter()
        .filter(|finding| finding.code == FindingCode::FieldAuthorityHold)
        .collect();
    assert_eq!(holds.len(), 1, "unknown target must be one hold");
    assert!(holds[0].field_path.is_none());
    let encoded = serde_json::to_string(&report)?;
    assert!(!encoded.contains("not_a_model"));
    assert!(!encoded.contains(&digest(b"not_a_model")));
    assert!(!report.analysis_complete);

    // A confirmed disjoint mapping adds no field-authority finding. The apply
    // gate is still the unchanged shared-row single-writer guard.
    sqlx::query("UPDATE entity_mappings SET target_entity=$1 WHERE id=$2")
        .bind(InventoryEntity::VirtualMachine.target_key())
        .bind(entity_mapping_id)
        .execute(&pool)
        .await?;
    sqlx::query("UPDATE field_mappings SET target_field='vcpus', source_field='vcpus' WHERE entity_mapping_id=$1")
        .bind(entity_mapping_id)
        .execute(&pool)
        .await?;
    let report = target.plan_read_only(&batch).await?;
    assert!(
        !report.findings.iter().any(|finding| matches!(
            finding.code,
            FindingCode::FieldAuthorityOverlap | FindingCode::FieldAuthorityHold
        )),
        "a confirmed disjoint mapping must not hold: {:?}",
        report.findings
    );
    let mut tx = pool.begin().await?;
    let refusal =
        ensure_exclusive_binding(&mut tx, InventoryEntity::VirtualMachine, local_id).await;
    assert!(
        matches!(refusal, Err(AppError::Conflict(ref reason)) if reason.contains("shared_local_target")),
        "disjoint field authority must not bypass the shared-row guard"
    );
    tx.rollback().await?;

    let jobs_after: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_job")
        .fetch_one(&pool)
        .await?;
    assert_eq!(jobs_before, jobs_after, "preview must not create a job");
    Ok(())
}

/// The binding key keeps the stored source kind and typed native target. A PVE
/// source kind is not resolved through the NetBox source-key table, and the
/// same VMID under another source kind is a different identity.
#[tokio::test]
#[ignore = "requires an empty disposable PostgreSQL database"]
async fn pve_source_kind_binding_find_write_and_decode() -> TestResult {
    let url = std::env::var("PIPING_DATABASE__URL")?;
    let pool = PgPool::connect(&url).await?;
    piping_inventory_domain::inventory::infrastructure::migrations::run_migrations_from(
        &pool,
        std::path::Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../apps/api/migrations"
        )),
    )
    .await?;
    let domain = Uuid::now_v7();
    SqlxProviderRepository::new(pool.clone())
        .create(Provider {
            id: domain,
            domain_id: domain,
            name: "pve-guest-binding".into(),
            provider_type: ProviderType::Proxmox,
            config: json!({}),
            is_enabled: true,
        })
        .await?;

    let local_id = Uuid::now_v7();
    let site_id = Uuid::now_v7();
    let mut tx = pool.begin().await?;
    sqlx::query("SET LOCAL piping.inventory_origin = 'native'")
        .execute(&mut *tx)
        .await?;
    sqlx::query(
        "INSERT INTO virtualization_virtualmachine \
         (id, custom_field_data, name, status, comments, description, \
          interface_count, virtual_disk_count, serial, start_on_boot) \
         VALUES ($1, '{}'::jsonb, 'pve-guest-binding', 'active', '', '', 0, 0, '', 'no')",
    )
    .bind(local_id)
    .execute(&mut *tx)
    .await?;
    sqlx::query(
        "INSERT INTO dcim_site \
         (id, custom_field_data, name, slug, status, facility, description, \
          physical_address, shipping_address, comments) \
         VALUES ($1, '{}'::jsonb, 'pve-guest-site', 'pve-guest-site', 'active', '', '', '', '', '')",
    )
    .bind(site_id)
    .execute(&mut *tx)
    .await?;
    tx.commit().await?;

    let qemu = InventoryIdentity::new(
        domain,
        SourceEntity::new("pve.qemu-vms")?,
        InventoryEntity::VirtualMachine,
        "100".into(),
    );
    let lxc = InventoryIdentity::new(
        domain,
        SourceEntity::new("pve.lxc-containers")?,
        InventoryEntity::VirtualMachine,
        "100".into(),
    );
    assert_ne!(
        qemu.local_id(),
        lxc.local_id(),
        "same VMID under QEMU and LXC must be distinct"
    );

    let binding = InventoryBinding {
        identity: qemu.clone(),
        local_id,
    };
    let mut tx = pool.begin().await?;
    write_binding(&mut tx, &binding, None, None).await?;
    tx.commit().await?;

    // The same remote identity can bind a different native target. It must not
    // overwrite the VM binding in the lookup.
    let site = InventoryIdentity::new(
        domain,
        SourceEntity::new("pve.qemu-vms")?,
        InventoryEntity::Site,
        "100".into(),
    );
    let site_binding = InventoryBinding {
        identity: site.clone(),
        local_id: site_id,
    };
    let mut tx = pool.begin().await?;
    write_binding(&mut tx, &site_binding, None, None).await?;
    tx.commit().await?;

    let mut tx = pool.begin().await?;
    assert_eq!(find_binding(&mut tx, &qemu).await?, Some(local_id));
    assert_eq!(find_binding(&mut tx, &site).await?, Some(site_id));
    assert_eq!(find_binding(&mut tx, &lxc).await?, None);
    let decoded = LocalInventoryCatalog::new(pool.clone())
        .bindings_for_local(InventoryEntity::VirtualMachine, local_id)
        .await?;
    assert_eq!(decoded.len(), 1);
    assert_eq!(decoded[0].identity.source_entity.as_str(), "pve.qemu-vms");
    assert_eq!(decoded[0].identity.entity, InventoryEntity::VirtualMachine);
    assert_eq!(decoded[0].local_id, local_id);
    let loaded = load_bindings(&mut tx, domain).await?;
    let targets = loaded
        .valid
        .get(&("pve.qemu-vms".to_string(), "100".to_string()))
        .expect("typed targets");
    assert_eq!(
        targets.get(&InventoryEntity::VirtualMachine).copied(),
        Some(local_id)
    );
    assert_eq!(targets.get(&InventoryEntity::Site).copied(), Some(site_id));
    for (target, id) in targets {
        let table = target.table().expect("row target");
        let mut query = QueryBuilder::<Postgres>::new("SELECT EXISTS(SELECT 1 FROM ");
        query
            .push(table)
            .push(" WHERE id=")
            .push_bind(*id)
            .push(")");
        let exists: bool = query.build_query_scalar().fetch_one(&mut *tx).await?;
        assert!(exists, "retained target row for {target:?}");
    }
    tx.rollback().await?;

    let mut tx = pool.begin().await?;
    remove_binding(&mut tx, &binding).await?;
    tx.commit().await?;
    let mut tx = pool.begin().await?;
    assert_eq!(find_binding(&mut tx, &qemu).await?, None);
    assert_eq!(find_binding(&mut tx, &site).await?, Some(site_id));
    tx.rollback().await?;
    Ok(())
}

/// Seed one active local-inventory mapping version with one entity mapping and
/// the declared target fields.
async fn insert_active_rule_on(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    reference: MappingRef,
    source_provider_id: Uuid,
    source_entity: &str,
    target_entity: &str,
    target_fields: &[&str],
) -> TestResult {
    sqlx::query(
        "INSERT INTO mapping_configurations \
         (logical_id, version_id, name, source_provider_id, status, direction, conflict_mode) \
         VALUES ($1, $2, 'activation-authority', $3, 'active', 'pull', 'source_wins')",
    )
    .bind(reference.logical_id)
    .bind(reference.version_id)
    .bind(source_provider_id)
    .execute(&mut **transaction)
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
    .execute(&mut **transaction)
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
        .execute(&mut **transaction)
        .await?;
    }
    Ok(())
}

async fn seed_active_rule(
    pool: &PgPool,
    reference: MappingRef,
    source_provider_id: Uuid,
    source_entity: &str,
    target_entity: &str,
    target_fields: &[&str],
) -> TestResult {
    let mut transaction = pool.begin().await?;
    insert_active_rule_on(
        &mut transaction,
        reference,
        source_provider_id,
        source_entity,
        target_entity,
        target_fields,
    )
    .await?;
    transaction.commit().await?;
    Ok(())
}

async fn seed_binding(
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

/// Build the exact activation inputs for one declared version.
fn activation_parts(
    reference: MappingRef,
    source_provider_id: Uuid,
    source_entity: &str,
    target_entity: &str,
    target_fields: &[&str],
) -> (MappingConfiguration, EntityMapping, Vec<FieldMapping>) {
    let now = Utc::now();
    let configuration = MappingConfiguration {
        logical_id: reference.logical_id,
        version_id: reference.version_id,
        name: "activation-authority".into(),
        description: None,
        source_provider_id,
        target: MappingTarget::LocalInventory,
        status: MappingConfigurationStatus::Active,
        direction: MappingDirection::Pull,
        conflict_mode: ConflictMode::SourceWins,
        absence_policy: AbsencePolicy::default(),
        selection: None,
        created_by: None,
        created_at: now,
        retired_at: None,
    };
    let entity_mapping_id = Uuid::now_v7();
    let entity = EntityMapping {
        id: entity_mapping_id,
        mapping_config_logical_id: reference.logical_id,
        mapping_config_version_id: reference.version_id,
        source_entity: source_entity.into(),
        target_entity: target_entity.into(),
        enabled: true,
        created_at: now,
    };
    let fields: Vec<FieldMapping> = target_fields
        .iter()
        .map(|target_field| FieldMapping {
            id: Uuid::now_v7(),
            entity_mapping_id,
            source_field: (*target_field).into(),
            target_field: (*target_field).into(),
            forward_transform_json: json!({"op": "identity", "args": [{"field": *target_field}]}),
            reverse_transform_json: None,
            round_trip_critical: false,
            created_at: now,
        })
        .collect();
    (configuration, entity, fields)
}

/// Publish one active version through the repository; activation must take the
/// same transaction as publication.
async fn publish_active_version(
    repository: &SqlxMappingConfigurationRepository,
    reference: MappingRef,
    source_provider_id: Uuid,
    source_entity: &str,
    target_entity: &str,
    target_fields: &[&str],
    base: MappingVersionBase,
) -> Result<(), AppError> {
    let (configuration, entity, fields) = activation_parts(
        reference,
        source_provider_id,
        source_entity,
        target_entity,
        target_fields,
    );
    repository
        .insert_new_version(&configuration, &[entity], &fields, base)
        .await
}

/// Field authority on version activation. A new active version whose declared
/// fields provably overlap another domain on a native row this source domain
/// already shares must not become active; a disjoint own version change and an
/// unshared row still publish, and the refusal is value-free.
#[tokio::test]
#[ignore = "requires an empty disposable PostgreSQL database"]
async fn activation_refuses_proven_overlap_on_an_already_shared_row() -> TestResult {
    let url = std::env::var("PIPING_DATABASE__URL")?;
    let pool = PgPool::connect(&url).await?;
    piping_inventory_domain::inventory::infrastructure::migrations::run_migrations_from(
        &pool,
        std::path::Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../apps/api/migrations"
        )),
    )
    .await?;

    let providers = SqlxProviderRepository::new(pool.clone());
    let source_domain = Uuid::now_v7();
    let foreign_domain = Uuid::now_v7();
    let separate_domain = Uuid::now_v7();
    for (id, name, kind) in [
        (
            source_domain,
            "activation-authority-source",
            ProviderType::Netbox,
        ),
        (
            foreign_domain,
            "activation-authority-foreign",
            ProviderType::Proxmox,
        ),
        (
            separate_domain,
            "activation-authority-separate",
            ProviderType::Netbox,
        ),
    ] {
        providers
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

    let native_target = InventoryEntity::VirtualMachine.target_key();
    let source_entity = "virtualization.virtual-machines";
    // The shared-row identity is the typed native target key, not the source
    // kind: the PVE origin below must still resolve by target_entity/local_id.
    assert!(InventoryEntity::from_source_key("pve.qemu-vms").is_none());
    assert_eq!(
        InventoryEntity::from_target_key(&native_target),
        Some(InventoryEntity::VirtualMachine)
    );
    let shared_local_id = Uuid::now_v7();
    let separate_local_id = Uuid::now_v7();

    // Another domain already owns `vcpus` on the shared native VM. Its
    // unaddressable `custom_fields` sibling must not hide that known field.
    let foreign_logical_id = Uuid::now_v7();
    seed_active_rule(
        &pool,
        MappingRef::new(foreign_logical_id, 1),
        foreign_domain,
        "pve.qemu-vms",
        &native_target,
        &["vcpus", "custom_fields"],
    )
    .await?;
    seed_binding(
        &pool,
        foreign_domain,
        "pve.qemu-vms",
        "pve-1",
        &native_target,
        shared_local_id,
    )
    .await?;

    // This source rule's version 1 owns `name` on the same native row.
    let logical_id = Uuid::now_v7();
    seed_active_rule(
        &pool,
        MappingRef::new(logical_id, 1),
        source_domain,
        source_entity,
        &native_target,
        &["name"],
    )
    .await?;
    seed_binding(
        &pool,
        source_domain,
        source_entity,
        "vm-1",
        &native_target,
        shared_local_id,
    )
    .await?;

    // A same-type rule with an unshared native row declares the foreign field.
    let separate_logical_id = Uuid::now_v7();
    seed_active_rule(
        &pool,
        MappingRef::new(separate_logical_id, 1),
        separate_domain,
        source_entity,
        &native_target,
        &["vcpus"],
    )
    .await?;
    seed_binding(
        &pool,
        separate_domain,
        source_entity,
        "vm-2",
        &native_target,
        separate_local_id,
    )
    .await?;

    let repository = SqlxMappingConfigurationRepository::new(pool.clone());

    // A normal own version change with a disjoint claim still publishes.
    publish_active_version(
        &repository,
        MappingRef::new(logical_id, 2),
        source_domain,
        source_entity,
        &native_target,
        &["name"],
        MappingVersionBase::FromVersion(1),
    )
    .await?;
    assert!(repository.get(logical_id, 2).await?.is_some());

    // The version that adds the foreign field on the shared row is refused.
    let refusal = publish_active_version(
        &repository,
        MappingRef::new(logical_id, 3),
        source_domain,
        source_entity,
        &native_target,
        &["name", "vcpus"],
        MappingVersionBase::FromVersion(2),
    )
    .await
    .expect_err("proven overlap must refuse publication");
    match &refusal {
        AppError::Conflict(message) => {
            assert_eq!(message.as_str(), "sync.mapping_field_authority_conflict");
            assert!(!message.contains("vcpus") && !message.contains("pve"));
            assert!(!message.contains(&foreign_domain.to_string()));
        }
        other => panic!("expected a generic conflict, got {other:?}"),
    }
    assert!(
        repository.get(logical_id, 3).await?.is_none(),
        "the refused version must not be published"
    );
    assert!(
        repository.get(logical_id, 2).await?.is_some(),
        "the prior active version must remain"
    );

    // Adding an unaddressable sibling to our own version must not erase the
    // known overlap.
    let refusal = publish_active_version(
        &repository,
        MappingRef::new(logical_id, 4),
        source_domain,
        source_entity,
        &native_target,
        &["name", "vcpus", "custom_fields"],
        MappingVersionBase::FromVersion(2),
    )
    .await
    .expect_err("known overlap must survive our own unaddressable sibling");
    assert!(matches!(refusal, AppError::Conflict(_)));
    assert!(
        repository.get(logical_id, 4).await?.is_none(),
        "the refused version with custom_fields must not be published"
    );

    // The same declared field on an unshared row is not a conflict.
    publish_active_version(
        &repository,
        MappingRef::new(separate_logical_id, 2),
        separate_domain,
        source_entity,
        &native_target,
        &["vcpus"],
        MappingVersionBase::FromVersion(1),
    )
    .await?;
    assert!(repository.get(separate_logical_id, 2).await?.is_some());

    Ok(())
}

async fn seed_provider(pool: &PgPool, id: Uuid, name: &str, kind: ProviderType) -> TestResult {
    SqlxProviderRepository::new(pool.clone())
        .create(Provider {
            id,
            domain_id: id,
            name: name.into(),
            provider_type: kind,
            config: json!({}),
            is_enabled: true,
        })
        .await?;
    Ok(())
}

/// A proven overlap in a later keyset page must still refuse. A page limit that
/// silently drops the tail would publish this version.
#[tokio::test]
#[ignore = "requires an empty disposable PostgreSQL database"]
async fn activation_walks_past_the_first_page_before_declaring_disjoint() -> TestResult {
    let url = std::env::var("PIPING_DATABASE__URL")?;
    let pool = PgPool::connect(&url).await?;
    piping_inventory_domain::inventory::infrastructure::migrations::run_migrations_from(
        &pool,
        std::path::Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../apps/api/migrations"
        )),
    )
    .await?;

    let source_domain = Uuid::now_v7();
    let foreign_domain = Uuid::now_v7();
    seed_provider(
        &pool,
        source_domain,
        "activation-pages-source",
        ProviderType::Netbox,
    )
    .await?;
    seed_provider(
        &pool,
        foreign_domain,
        "activation-pages-foreign",
        ProviderType::Proxmox,
    )
    .await?;

    let target = InventoryEntity::VirtualMachine.target_key();
    let source_entity = "virtualization.virtual-machines";
    let logical_id = Uuid::now_v7();
    seed_active_rule(
        &pool,
        MappingRef::new(logical_id, 1),
        source_domain,
        source_entity,
        &target,
        &["name"],
    )
    .await?;

    // The foreign domain writes `comments` on the first 299 rows and `vcpus`
    // only on the last row. The page size is smaller than 300, so a truncated
    // walk would never see the conflicting tail.
    let foreign_comments = Uuid::now_v7();
    seed_active_rule(
        &pool,
        MappingRef::new(foreign_comments, 1),
        foreign_domain,
        "other.shallow",
        &target,
        &["comments"],
    )
    .await?;
    let foreign_vcpus = Uuid::now_v7();
    seed_active_rule(
        &pool,
        MappingRef::new(foreign_vcpus, 1),
        foreign_domain,
        "pve.qemu-vms",
        &target,
        &["vcpus"],
    )
    .await?;

    sqlx::query(
        "INSERT INTO sync_inventory_binding \
         (domain_id, source_entity, external_id, target_entity, local_id) \
         SELECT $1, $2, 'vm-' || g::text, $3, \
                ('00000000-0000-0000-0000-' || lpad(g::text, 12, '0'))::uuid \
         FROM generate_series(1, 300) AS g",
    )
    .bind(source_domain)
    .bind(source_entity)
    .bind(&target)
    .execute(&pool)
    .await?;
    sqlx::query(
        "INSERT INTO sync_inventory_binding \
         (domain_id, source_entity, external_id, target_entity, local_id) \
         SELECT $1, \
                CASE WHEN g = 300 THEN 'pve.qemu-vms' ELSE 'other.shallow' END, \
                CASE WHEN g = 300 THEN 'pve-300' ELSE 'shallow-' || g::text END, \
                $2, \
                ('00000000-0000-0000-0000-' || lpad(g::text, 12, '0'))::uuid \
         FROM generate_series(1, 300) AS g",
    )
    .bind(foreign_domain)
    .bind(&target)
    .execute(&pool)
    .await?;

    let repository = SqlxMappingConfigurationRepository::new(pool.clone());
    let refusal = publish_active_version(
        &repository,
        MappingRef::new(logical_id, 2),
        source_domain,
        source_entity,
        &target,
        &["name", "vcpus"],
        MappingVersionBase::FromVersion(1),
    )
    .await
    .expect_err("the overlap on the last page must refuse publication");
    assert!(matches!(refusal, AppError::Conflict(_)));
    assert!(
        repository.get(logical_id, 2).await?.is_none(),
        "the refused version must not be published"
    );

    Ok(())
}

/// Two real simultaneous activations in different domains both add `vcpus` to
/// the same already-shared native row. The bounded activation-target lock
/// serializes them; the second re-evaluates after the first commits and gets a
/// value-free conflict. At most one version is published, both prior versions
/// survive, and the loser can publish a disjoint retry.
#[tokio::test]
#[ignore = "requires an empty disposable PostgreSQL database"]
async fn concurrent_activations_on_a_shared_row_commit_at_most_one() -> TestResult {
    let url = std::env::var("PIPING_DATABASE__URL")?;
    // Both activations hold a connection while one waits on the target lock.
    let pool = sqlx::postgres::PgPoolOptions::new()
        .max_connections(4)
        .connect(&url)
        .await?;
    piping_inventory_domain::inventory::infrastructure::migrations::run_migrations_from(
        &pool,
        std::path::Path::new(concat!(
            env!("CARGO_MANIFEST_DIR"),
            "/../../apps/api/migrations"
        )),
    )
    .await?;

    let domain_a = Uuid::now_v7();
    let domain_b = Uuid::now_v7();
    seed_provider(&pool, domain_a, "activation-race-a", ProviderType::Netbox).await?;
    seed_provider(&pool, domain_b, "activation-race-b", ProviderType::Proxmox).await?;

    let target = InventoryEntity::VirtualMachine.target_key();
    let source_a = "virtualization.virtual-machines";
    let source_b = "pve.qemu-vms";
    let shared_local_id = Uuid::now_v7();
    let logical_a = Uuid::now_v7();
    let logical_b = Uuid::now_v7();
    seed_active_rule(
        &pool,
        MappingRef::new(logical_a, 1),
        domain_a,
        source_a,
        &target,
        &["name"],
    )
    .await?;
    seed_active_rule(
        &pool,
        MappingRef::new(logical_b, 1),
        domain_b,
        source_b,
        &target,
        &["comments"],
    )
    .await?;
    seed_binding(&pool, domain_a, source_a, "vm-a", &target, shared_local_id).await?;
    seed_binding(&pool, domain_b, source_b, "pve-b", &target, shared_local_id).await?;

    let repository = SqlxMappingConfigurationRepository::new(pool.clone());
    let first = publish_active_version(
        &repository,
        MappingRef::new(logical_a, 2),
        domain_a,
        source_a,
        &target,
        &["name", "vcpus"],
        MappingVersionBase::FromVersion(1),
    );
    let second = publish_active_version(
        &repository,
        MappingRef::new(logical_b, 2),
        domain_b,
        source_b,
        &target,
        &["comments", "vcpus"],
        MappingVersionBase::FromVersion(1),
    );
    let (result_a, result_b) = tokio::join!(first, second);

    fn assert_conflict(error: &AppError) {
        match error {
            AppError::Conflict(message) => {
                assert_eq!(message.as_str(), "sync.mapping_field_authority_conflict");
                assert!(!message.contains("vcpus") && !message.contains("pve"));
            }
            other => panic!("expected a value-free activation conflict, got {other:?}"),
        }
    }

    let (winner, loser, loser_domain, loser_source, loser_field) = match (result_a, result_b) {
        (Ok(()), Err(error)) => {
            assert_conflict(&error);
            (logical_a, logical_b, domain_b, source_b, "comments")
        }
        (Err(error), Ok(())) => {
            assert_conflict(&error);
            (logical_b, logical_a, domain_a, source_a, "name")
        }
        (result_a, result_b) => {
            panic!("exactly one activation must commit, got {result_a:?} / {result_b:?}")
        }
    };

    assert!(
        repository.get(winner, 2).await?.is_some(),
        "the winner must publish version 2"
    );
    assert!(
        repository.get(loser, 2).await?.is_none(),
        "the loser must not publish version 2"
    );
    assert!(
        repository.get(logical_a, 1).await?.is_some()
            && repository.get(logical_b, 1).await?.is_some(),
        "both prior active versions must remain"
    );

    // The loser re-evaluates against the committed winner and publishes a
    // disjoint version; it must not silently disappear or stay blocked.
    publish_active_version(
        &repository,
        MappingRef::new(loser, 2),
        loser_domain,
        loser_source,
        &target,
        &[loser_field],
        MappingVersionBase::FromVersion(1),
    )
    .await?;
    assert!(repository.get(loser, 2).await?.is_some());

    Ok(())
}
