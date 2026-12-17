//! Focused persistence proof for PIP-486 one executable mapping version per
//! logical rule. These tests require a disposable PostgreSQL database:
//! `PIPING_DATABASE__URL=... cargo test --test integration_mapping_rule_head -- --ignored --test-threads=1`.

mod common;

use std::path::Path;

use chrono::{Duration, Utc};
use piping_inventory_domain::errors::AppError;
use piping_sync::domain::{
    AbsencePolicy, ConflictMode, EntityMapping, FieldMapping, MappingConfiguration,
    MappingConfigurationStatus, MappingDirection, MappingRef, MappingTarget, Provider,
    ProviderType,
};
use piping_sync::infrastructure::persistence::{
    MappingConfigurationRepository, MappingVersionBase, ProviderRepository,
    SqlxMappingConfigurationRepository, SqlxProviderRepository, SqlxPullScheduleRepository,
};
use serde_json::{Value, json};
use sqlx::migrate::MigrateDatabase;
use sqlx::{PgPool, Postgres};
use uuid::Uuid;

type TestResult<T = ()> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

async fn fresh_database(prefix: &str) -> TestResult<(String, PgPool)> {
    let mut url = url::Url::parse(&common::database_url())?;
    url.set_path(&format!("/{prefix}_{}", Uuid::now_v7().simple()));
    let url = url.to_string();
    <Postgres as MigrateDatabase>::create_database(&url).await?;
    let pool = PgPool::connect(&url).await?;
    Ok((url, pool))
}

async fn close_database(url: &str, pool: PgPool) -> TestResult {
    pool.close().await;
    <Postgres as MigrateDatabase>::force_drop_database(url).await?;
    Ok(())
}

fn mapping(
    logical_id: Uuid,
    version_id: i32,
    source_provider_id: Uuid,
    field: &str,
) -> (MappingConfiguration, EntityMapping, FieldMapping) {
    let now = Utc::now();
    let entity_id = Uuid::now_v7();
    (
        MappingConfiguration {
            logical_id,
            version_id,
            name: format!("rule-head-{logical_id}"),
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
        },
        EntityMapping {
            id: entity_id,
            mapping_config_logical_id: logical_id,
            mapping_config_version_id: version_id,
            source_entity: "virtualization.virtual-machines".into(),
            target_entity: "piping.inventory.virtualmachine".into(),
            enabled: true,
            created_at: now,
        },
        FieldMapping {
            id: Uuid::now_v7(),
            entity_mapping_id: entity_id,
            source_field: field.into(),
            target_field: field.into(),
            forward_transform_json: json!({"op": "identity", "args": [{"field": field}]}),
            reverse_transform_json: None,
            round_trip_critical: false,
            created_at: now,
        },
    )
}

async fn provider(pool: &PgPool, id: Uuid, name: &str) -> TestResult {
    SqlxProviderRepository::new(pool.clone())
        .create(Provider {
            id,
            domain_id: id,
            name: name.into(),
            provider_type: ProviderType::Netbox,
            config: json!({"sync_mode": "pull_only"}),
            is_enabled: true,
        })
        .await?;
    Ok(())
}

/// Publishes v1 `name`, then v2 `vcpus`; v1 loses authority, a stale v1 base is
/// refused, provider changes fail closed, history stays readable and a pinned
/// schedule keeps its old version instead of being retargeted.
#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database"]
async fn mapping_rule_head_replacement_retires_old_authority_and_keeps_history() -> TestResult {
    let (url, pool) = fresh_database("pip486_rule_head").await?;
    let result = run_rule_head(&pool).await;
    close_database(&url, pool).await?;
    result
}

async fn run_rule_head(pool: &PgPool) -> TestResult {
    piping_inventory_domain::inventory::infrastructure::migrations::run_migrations(pool).await?;

    let source = Uuid::now_v7();
    let other_source = Uuid::now_v7();
    provider(pool, source, "rule-head-source").await?;
    provider(pool, other_source, "rule-head-other-source").await?;

    let logical_a = Uuid::now_v7();
    let logical_b = Uuid::now_v7();
    let repository = SqlxMappingConfigurationRepository::new(pool.clone());

    let (a1, a1_entity, a1_field) = mapping(logical_a, 1, source, "name");
    repository
        .insert_new_version(&a1, &[a1_entity], &[a1_field], MappingVersionBase::NewRule)
        .await?;
    let (b1, b1_entity, b1_field) = mapping(logical_b, 1, source, "comments");
    repository
        .insert_new_version(&b1, &[b1_entity], &[b1_field], MappingVersionBase::NewRule)
        .await?;

    let job_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO sync_job (id, provider_id, mapping_version, status, stats) \
         VALUES ($1, $2, $3, 'completed', $4)",
    )
    .bind(job_id)
    .bind(source)
    .bind(MappingRef::new(logical_a, 1).to_wire())
    .bind(json!({"marker": "v1"}))
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO sync_job_step (id, job_id, step_key, status, metadata) \
         VALUES ($1, $2, 'pull', 'completed', $3)",
    )
    .bind(Uuid::now_v7())
    .bind(job_id)
    .bind(json!({"marker": "v1"}))
    .execute(pool)
    .await?;

    let providers = SqlxProviderRepository::new(pool.clone());
    let principal = providers
        .domain_principal(source, source, Some(true))
        .await?
        .ok_or("source principal missing")?;
    let schedules = SqlxPullScheduleRepository::new(pool.clone());
    let schedule = schedules
        .create(
            source,
            MappingRef::new(logical_a, 1),
            principal,
            "* * * * *",
            "UTC",
            Utc::now() + Duration::minutes(5),
        )
        .await?;
    assert_eq!(schedule.mapping_version_id, 1);

    let (a2, a2_entity, a2_field) = mapping(logical_a, 2, source, "vcpus");
    repository
        .insert_new_version(
            &a2,
            &[a2_entity],
            &[a2_field],
            MappingVersionBase::FromVersion(1),
        )
        .await?;

    let a1 = repository.get(logical_a, 1).await?.ok_or("v1 missing")?;
    let a2 = repository.get(logical_a, 2).await?.ok_or("v2 missing")?;
    let b1 = repository
        .get(logical_b, 1)
        .await?
        .ok_or("other rule missing")?;
    assert_eq!(a1.status, MappingConfigurationStatus::Retired);
    assert_eq!(a2.status, MappingConfigurationStatus::Active);
    assert_eq!(b1.status, MappingConfigurationStatus::Active);

    let v1_fields: Vec<String> = sqlx::query_scalar(
        "SELECT fm.target_field FROM field_mappings fm \
         JOIN entity_mappings em ON em.id = fm.entity_mapping_id \
         WHERE em.mapping_config_logical_id = $1 AND em.mapping_config_version_id = 1",
    )
    .bind(logical_a)
    .fetch_all(pool)
    .await?;
    let v2_fields: Vec<String> = sqlx::query_scalar(
        "SELECT fm.target_field FROM field_mappings fm \
         JOIN entity_mappings em ON em.id = fm.entity_mapping_id \
         WHERE em.mapping_config_logical_id = $1 AND em.mapping_config_version_id = 2",
    )
    .bind(logical_a)
    .fetch_all(pool)
    .await?;
    assert_eq!(v1_fields, vec!["name"]);
    assert_eq!(v2_fields, vec!["vcpus"]);

    let (job_status, job_stats): (String, Value) =
        sqlx::query_as("SELECT status, stats FROM sync_job WHERE id = $1")
            .bind(job_id)
            .fetch_one(pool)
            .await?;
    assert_eq!(job_status, "completed");
    assert_eq!(job_stats, json!({"marker": "v1"}));
    let step_metadata: Value = sqlx::query_scalar(
        "SELECT metadata FROM sync_job_step WHERE job_id = $1 AND step_key = 'pull'",
    )
    .bind(job_id)
    .fetch_one(pool)
    .await?;
    assert_eq!(step_metadata, json!({"marker": "v1"}));

    let persisted = schedules
        .get(schedule.id)
        .await?
        .ok_or("schedule missing")?;
    assert_eq!(
        persisted.mapping_version_id, 1,
        "old schedule must not be retargeted"
    );
    let rejected_schedule = schedules
        .create(
            source,
            MappingRef::new(logical_a, 1),
            principal,
            "* * * * *",
            "UTC",
            Utc::now() + Duration::minutes(10),
        )
        .await;
    assert!(
        rejected_schedule.is_err(),
        "a new schedule pinned to the retired version must be rejected"
    );

    let (a3, a3_entity, a3_field) = mapping(logical_a, 3, source, "memory");
    let stale = repository
        .insert_new_version(
            &a3,
            &[a3_entity],
            &[a3_field],
            MappingVersionBase::FromVersion(1),
        )
        .await;
    assert!(
        matches!(stale, Err(AppError::Conflict(ref message)) if message.as_str() == "sync.mapping_revision_conflict"),
        "a patch based on a retired version must not recreate it: {stale:?}"
    );
    assert!(repository.get(logical_a, 3).await?.is_none());

    let (a4, a4_entity, a4_field) = mapping(logical_a, 4, other_source, "serial");
    let change = repository
        .insert_new_version(
            &a4,
            &[a4_entity],
            &[a4_field],
            MappingVersionBase::FromVersion(2),
        )
        .await;
    assert!(
        matches!(change, Err(AppError::Conflict(ref message)) if message.as_str() == "sync.mapping_provider_authority_conflict"),
        "a provider change must not move authority: {change:?}"
    );
    assert!(repository.get(logical_a, 4).await?.is_none());

    // A newer draft is the authoring base even before it is executable. Saving
    // the older active version must not bypass it; publishing the draft retires
    // the active head and leaves the draft as history.
    let logical_draft = Uuid::now_v7();
    let (d1, d1_entity, d1_field) = mapping(logical_draft, 1, source, "name");
    repository
        .insert_new_version(&d1, &[d1_entity], &[d1_field], MappingVersionBase::NewRule)
        .await?;
    let (mut d2, d2_entity, d2_field) = mapping(logical_draft, 2, source, "vcpus");
    d2.status = MappingConfigurationStatus::Draft;
    repository
        .insert_new_version(
            &d2,
            &[d2_entity],
            &[d2_field],
            MappingVersionBase::FromVersion(1),
        )
        .await?;
    assert_eq!(
        repository
            .get(logical_draft, 1)
            .await?
            .ok_or("draft test v1 missing")?
            .status,
        MappingConfigurationStatus::Active,
        "a draft alone must not revoke the executable v1"
    );
    let (d3, d3_entity, d3_field) = mapping(logical_draft, 3, source, "memory");
    let stale_active = repository
        .insert_new_version(
            &d3,
            &[d3_entity],
            &[d3_field],
            MappingVersionBase::FromVersion(1),
        )
        .await;
    assert!(
        matches!(stale_active, Err(AppError::Conflict(ref message)) if message.as_str() == "sync.mapping_revision_conflict"),
        "an older active base must not bypass a newer draft: {stale_active:?}"
    );
    let stale_delete = repository.retire(logical_draft, 1, source).await;
    assert!(matches!(stale_delete, Err(AppError::NotFound(_))));
    let (d4, d4_entity, d4_field) = mapping(logical_draft, 3, source, "memory");
    repository
        .insert_new_version(
            &d4,
            &[d4_entity],
            &[d4_field],
            MappingVersionBase::FromVersion(2),
        )
        .await?;
    assert_eq!(
        repository
            .get(logical_draft, 1)
            .await?
            .ok_or("draft test v1 missing")?
            .status,
        MappingConfigurationStatus::Retired
    );
    assert_eq!(
        repository
            .get(logical_draft, 2)
            .await?
            .ok_or("draft test v2 missing")?
            .status,
        MappingConfigurationStatus::Draft
    );
    assert_eq!(
        repository
            .get(logical_draft, 3)
            .await?
            .ok_or("published draft missing")?
            .status,
        MappingConfigurationStatus::Active
    );

    let (mut draft, entity, field) = mapping(logical_draft, 4, source, "comments");
    draft.status = MappingConfigurationStatus::Draft;
    repository
        .insert_new_version(
            &draft,
            &[entity],
            &[field],
            MappingVersionBase::FromVersion(3),
        )
        .await?;
    assert!(
        repository
            .retire(logical_draft, 4, other_source)
            .await
            .is_err()
    );
    repository.retire(logical_draft, 4, source).await?;
    for version in [3, 4] {
        assert_eq!(
            repository
                .get(logical_draft, version)
                .await?
                .ok_or("history missing")?
                .status,
            MappingConfigurationStatus::Retired
        );
    }

    let historic = repository.retire(logical_a, 1, source).await;
    assert!(
        matches!(historic, Err(AppError::NotFound(_))),
        "retiring an already-retired historical version must be opaque"
    );
    assert_eq!(
        repository
            .get(logical_a, 2)
            .await?
            .ok_or("v2 missing")?
            .status,
        MappingConfigurationStatus::Active,
        "deleting history must not retire the current head"
    );

    Ok(())
}

/// Two concurrent replacements of the same editable base: exactly one commits,
/// the other gets a revision conflict. A pinned schedule for the old base is
/// refused while the new head is accepted.
#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database"]
async fn competing_replacements_of_one_base_commit_at_most_one() -> TestResult {
    let (url, pool) = fresh_database("pip486_rule_head_race").await?;
    let result = run_competing_replacements(&pool).await;
    close_database(&url, pool).await?;
    result
}

async fn run_competing_replacements(pool: &PgPool) -> TestResult {
    piping_inventory_domain::inventory::infrastructure::migrations::run_migrations(pool).await?;
    let source = Uuid::now_v7();
    provider(pool, source, "rule-head-race").await?;
    let logical_id = Uuid::now_v7();
    let repository = SqlxMappingConfigurationRepository::new(pool.clone());

    let (v1, v1_entity, v1_field) = mapping(logical_id, 1, source, "name");
    repository
        .insert_new_version(&v1, &[v1_entity], &[v1_field], MappingVersionBase::NewRule)
        .await?;

    let (first, first_entity, first_field) = mapping(logical_id, 2, source, "vcpus");
    let (second, second_entity, second_field) = mapping(logical_id, 2, source, "memory");
    let (first_result, second_result) = tokio::join!(
        repository.insert_new_version(
            &first,
            std::slice::from_ref(&first_entity),
            std::slice::from_ref(&first_field),
            MappingVersionBase::FromVersion(1),
        ),
        repository.insert_new_version(
            &second,
            std::slice::from_ref(&second_entity),
            std::slice::from_ref(&second_field),
            MappingVersionBase::FromVersion(1),
        ),
    );
    let winner_field = match (first_result, second_result) {
        (Ok(()), Err(AppError::Conflict(ref message)))
            if message.as_str() == "sync.mapping_revision_conflict" =>
        {
            "vcpus"
        }
        (Err(AppError::Conflict(ref message)), Ok(()))
            if message.as_str() == "sync.mapping_revision_conflict" =>
        {
            "memory"
        }
        (first_result, second_result) => {
            return Err(format!(
                "exactly one replacement must commit: {first_result:?} / {second_result:?}"
            )
            .into());
        }
    };

    let v1_status = repository
        .get(logical_id, 1)
        .await?
        .ok_or("v1 missing")?
        .status;
    assert_eq!(v1_status, MappingConfigurationStatus::Retired);
    let v2_fields: Vec<String> = sqlx::query_scalar(
        "SELECT fm.target_field FROM field_mappings fm \
         JOIN entity_mappings em ON em.id = fm.entity_mapping_id \
         WHERE em.mapping_config_logical_id = $1 AND em.mapping_config_version_id = 2",
    )
    .bind(logical_id)
    .fetch_all(pool)
    .await?;
    assert_eq!(v2_fields, vec![winner_field.to_string()]);

    let providers = SqlxProviderRepository::new(pool.clone());
    let principal = providers
        .domain_principal(source, source, Some(true))
        .await?
        .ok_or("source principal missing")?;
    let schedules = SqlxPullScheduleRepository::new(pool.clone());
    assert!(
        schedules
            .create(
                source,
                MappingRef::new(logical_id, 1),
                principal,
                "* * * * *",
                "UTC",
                Utc::now() + Duration::minutes(5),
            )
            .await
            .is_err(),
        "a pin to the replaced base must be refused"
    );
    schedules
        .create(
            source,
            MappingRef::new(logical_id, 2),
            principal,
            "* * * * *",
            "UTC",
            Utc::now() + Duration::minutes(5),
        )
        .await?;

    Ok(())
}

async fn seed_mapping_with_status(
    pool: &PgPool,
    logical_id: Uuid,
    version_id: i32,
    provider: Uuid,
    status: &str,
    fields: &[&str],
) -> TestResult {
    sqlx::query(
        "INSERT INTO mapping_configurations \
         (logical_id, version_id, name, source_provider_id, status, direction, conflict_mode) \
         VALUES ($1, $2, $3, $4, $5, 'pull', 'source_wins')",
    )
    .bind(logical_id)
    .bind(version_id)
    .bind(format!("rule-head-{logical_id}-{version_id}"))
    .bind(provider)
    .bind(status)
    .execute(pool)
    .await?;
    let entity_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO entity_mappings \
         (id, mapping_config_logical_id, mapping_config_version_id, source_entity, target_entity, enabled) \
         VALUES ($1, $2, $3, 'virtualization.virtual-machines', 'piping.inventory.virtualmachine', true)",
    )
    .bind(entity_id)
    .bind(logical_id)
    .bind(version_id)
    .execute(pool)
    .await?;
    for field in fields {
        sqlx::query(
            "INSERT INTO field_mappings \
             (id, entity_mapping_id, source_field, target_field, forward_transform) \
             VALUES ($1, $2, $3, $3, $4)",
        )
        .bind(Uuid::now_v7())
        .bind(entity_id)
        .bind(*field)
        .bind(json!({"op": "identity", "args": [{"field": *field}]}))
        .execute(pool)
        .await?;
    }
    Ok(())
}

async fn seed_active_mapping(
    pool: &PgPool,
    logical_id: Uuid,
    version_id: i32,
    provider: Uuid,
    fields: &[&str],
) -> TestResult {
    seed_mapping_with_status(pool, logical_id, version_id, provider, "active", fields).await
}

async fn apply_baseline_through_77(pool: &PgPool) -> TestResult {
    let manifest_dir = Path::new(env!("CARGO_MANIFEST_DIR"));
    let migrations = manifest_dir.join("migrations");
    let prefix = tempfile::tempdir()?;
    for entry in std::fs::read_dir(&migrations)? {
        let entry = entry?;
        let name = entry.file_name().to_string_lossy().into_owned();
        let Some(version) = name
            .split('_')
            .next()
            .and_then(|prefix| prefix.parse::<u32>().ok())
        else {
            continue;
        };
        if version <= 77 && name.ends_with(".sql") {
            std::fs::copy(entry.path(), prefix.path().join(&name))?;
        }
    }
    sqlx::migrate::Migrator::new(prefix.path())
        .await?
        .run(pool)
        .await?;
    Ok(())
}

async fn preserved_history(pool: &PgPool) -> TestResult<Value> {
    Ok(sqlx::query_scalar(
        "SELECT jsonb_build_object(
            'rules', (SELECT jsonb_agg(to_jsonb(m) - 'status' - 'retired_at' ORDER BY logical_id, version_id) FROM mapping_configurations m),
            'entities', (SELECT jsonb_agg(to_jsonb(e) ORDER BY id) FROM entity_mappings e),
            'fields', (SELECT jsonb_agg(to_jsonb(f) ORDER BY id) FROM field_mappings f),
            'jobs', (SELECT jsonb_agg(to_jsonb(j) ORDER BY id) FROM sync_job j),
            'steps', (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM sync_job_step s),
            'schedules', (SELECT jsonb_agg(to_jsonb(s) ORDER BY id) FROM sync_pull_schedule s)
        )",
    ).fetch_one(pool).await?)
}

/// Existing installations can contain several active rows for one logical id.
/// The forward migration retires every non-head active row, keeps all payloads
/// and history, and the partial unique index blocks future duplicates.
#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database"]
async fn one_active_migration_conserves_history_and_blocks_future_duplicates() -> TestResult {
    let (url, pool) = fresh_database("pip486_rule_head_mig").await?;
    let result = run_one_active_migration(&pool).await;
    close_database(&url, pool).await?;
    result
}

async fn run_one_active_migration(pool: &PgPool) -> TestResult {
    apply_baseline_through_77(pool).await?;
    let source = Uuid::now_v7();
    provider(pool, source, "rule-head-migration-source").await?;
    let logical_a = Uuid::now_v7();
    let logical_b = Uuid::now_v7();
    seed_active_mapping(pool, logical_a, 1, source, &["name"]).await?;
    seed_active_mapping(pool, logical_a, 2, source, &["vcpus"]).await?;
    seed_active_mapping(pool, logical_b, 1, source, &["comments"]).await?;
    // A newer retired version leaves the older active one ambiguous. The
    // migration must keep both rows and remove executable authority.
    let logical_c = Uuid::now_v7();
    seed_active_mapping(pool, logical_c, 1, source, &["serial"]).await?;
    seed_mapping_with_status(pool, logical_c, 2, source, "retired", &["description"]).await?;
    seed_mapping_with_status(pool, logical_c, 3, source, "draft", &["rack"]).await?;
    let logical_d = Uuid::now_v7();
    seed_active_mapping(pool, logical_d, 1, source, &["facility"]).await?;
    seed_mapping_with_status(pool, logical_d, 2, source, "draft", &["physical_address"]).await?;

    let job_id = Uuid::now_v7();
    sqlx::query(
        "INSERT INTO sync_job (id, provider_id, mapping_version, status, stats) \
         VALUES ($1, $2, $3, 'completed', $4)",
    )
    .bind(job_id)
    .bind(source)
    .bind(MappingRef::new(logical_a, 1).to_wire())
    .bind(json!({"marker": "legacy"}))
    .execute(pool)
    .await?;
    sqlx::query(
        "INSERT INTO sync_job_step (id, job_id, step_key, status, metadata) \
         VALUES ($1, $2, 'pull', 'completed', $3)",
    )
    .bind(Uuid::now_v7())
    .bind(job_id)
    .bind(json!({"marker": "legacy"}))
    .execute(pool)
    .await?;

    let principal = SqlxProviderRepository::new(pool.clone())
        .domain_principal(source, source, Some(true))
        .await?
        .ok_or("source principal missing")?;
    let schedule = SqlxPullScheduleRepository::new(pool.clone())
        .create(
            source,
            MappingRef::new(logical_a, 1),
            principal,
            "* * * * *",
            "UTC",
            Utc::now() + Duration::minutes(5),
        )
        .await?;
    assert_eq!(schedule.mapping_version_id, 1);
    let before = preserved_history(pool).await?;

    let migrations = Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations");
    sqlx::migrate::Migrator::new(migrations.as_path())
        .await?
        .run(pool)
        .await?;

    let a1 = SqlxMappingConfigurationRepository::new(pool.clone())
        .get(logical_a, 1)
        .await?
        .ok_or("v1 missing")?;
    let a2 = SqlxMappingConfigurationRepository::new(pool.clone())
        .get(logical_a, 2)
        .await?
        .ok_or("v2 missing")?;
    let b1 = SqlxMappingConfigurationRepository::new(pool.clone())
        .get(logical_b, 1)
        .await?
        .ok_or("other rule missing")?;
    let c1 = SqlxMappingConfigurationRepository::new(pool.clone())
        .get(logical_c, 1)
        .await?
        .ok_or("withdrawn rule older version missing")?;
    let c2 = SqlxMappingConfigurationRepository::new(pool.clone())
        .get(logical_c, 2)
        .await?
        .ok_or("withdrawn rule newer version missing")?;
    let c3 = SqlxMappingConfigurationRepository::new(pool.clone())
        .get(logical_c, 3)
        .await?
        .ok_or("withdrawn rule draft missing")?;
    let d1 = SqlxMappingConfigurationRepository::new(pool.clone())
        .get(logical_d, 1)
        .await?
        .ok_or("draft rule active version missing")?;
    let d2 = SqlxMappingConfigurationRepository::new(pool.clone())
        .get(logical_d, 2)
        .await?
        .ok_or("draft rule draft missing")?;
    assert_eq!(a1.status, MappingConfigurationStatus::Retired);
    assert_eq!(a2.status, MappingConfigurationStatus::Active);
    assert_eq!(b1.status, MappingConfigurationStatus::Active);
    assert_eq!(c1.status, MappingConfigurationStatus::Retired);
    assert_eq!(c2.status, MappingConfigurationStatus::Retired);
    assert_eq!(
        c3.status,
        MappingConfigurationStatus::Draft,
        "a newer draft does not become executable and does not revive v1"
    );
    assert_eq!(
        d1.status,
        MappingConfigurationStatus::Active,
        "a newer draft alone does not revoke the active v1"
    );
    assert_eq!(d2.status, MappingConfigurationStatus::Draft);

    assert_eq!(preserved_history(pool).await?, before);

    let duplicate = sqlx::query(
        "INSERT INTO mapping_configurations \
         (logical_id, version_id, name, source_provider_id, status, direction, conflict_mode) \
         VALUES ($1, 3, 'duplicate', $2, 'active', 'pull', 'source_wins')",
    )
    .bind(logical_a)
    .bind(source)
    .execute(pool)
    .await;
    assert!(
        matches!(
            duplicate,
            Err(sqlx::Error::Database(ref database))
                if database.code().as_deref() == Some("23505")
        ),
        "the partial unique index must block a second active head: {duplicate:?}"
    );

    let repository = SqlxMappingConfigurationRepository::new(pool.clone());
    repository.retire(logical_a, 2, source).await?;
    assert_eq!(
        repository
            .get(logical_a, 1)
            .await?
            .ok_or("v1 missing")?
            .status,
        MappingConfigurationStatus::Retired,
        "retiring the newer head must not revive the old version"
    );
    assert!(repository.get(logical_a, 3).await?.is_none());
    Ok(())
}

/// Ambiguous provider identity on existing active rows must abort the migration
/// instead of choosing a winner.
#[tokio::test]
#[ignore = "requires a disposable PostgreSQL database"]
async fn one_active_migration_fails_closed_on_ambiguous_provider() -> TestResult {
    let (url, pool) = fresh_database("pip486_rule_head_amb").await?;
    let result = run_ambiguous_migration(&pool).await;
    close_database(&url, pool).await?;
    result
}

async fn run_ambiguous_migration(pool: &PgPool) -> TestResult {
    apply_baseline_through_77(pool).await?;
    let source = Uuid::now_v7();
    let other_source = Uuid::now_v7();
    provider(pool, source, "rule-head-ambiguous-a").await?;
    provider(pool, other_source, "rule-head-ambiguous-b").await?;
    let logical = Uuid::now_v7();
    seed_active_mapping(pool, logical, 1, source, &["name"]).await?;
    seed_active_mapping(pool, logical, 2, other_source, &["vcpus"]).await?;

    let migrations = Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations");
    let error = sqlx::migrate::Migrator::new(migrations.as_path())
        .await?
        .run(pool)
        .await
        .expect_err("ambiguous provider authority must abort the migration");
    assert!(
        error.to_string().contains("ambiguous source provider"),
        "unexpected migration error: {error}"
    );

    let active: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM mapping_configurations WHERE logical_id = $1 AND status = 'active'",
    )
    .bind(logical)
    .fetch_one(pool)
    .await?;
    assert_eq!(
        active, 2,
        "failed migration must roll back and move no authority"
    );
    let index: Option<String> = sqlx::query_scalar(
        "SELECT to_regclass('public.mapping_configurations_one_active_per_logical')::text",
    )
    .fetch_one(pool)
    .await?;
    assert!(
        index.is_none(),
        "failed migration must not leave the unique index"
    );
    Ok(())
}
