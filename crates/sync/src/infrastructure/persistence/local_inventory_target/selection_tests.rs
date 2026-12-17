use super::*;
use std::collections::BTreeSet;
use std::sync::Arc;

use crate::application::inventory_pull::preview_selected_pull;
use crate::domain::inventory_selection::PullSelection;
use crate::domain::inventory_sync::{SourceIdentity, SourcePage, inventory_source_seal};
use crate::domain::source_catalogue::{
    AccessGrant, CapabilityGrant, RelationCardinality, ScalarType, SourceCatalogue, SourceCoverage,
    SourceFieldConstraints, SourceFieldSchema, SourceOperation, SourceResourceSchema,
    SourceValueSchema,
};
use crate::domain::{InventorySource, MappingConfiguration, Provider, ProviderType};
use crate::infrastructure::persistence::{
    MappingConfigurationRepository, MappingVersionBase, ProviderRepository,
    SqlxMappingConfigurationRepository, SqlxProviderRepository, SqlxSyncJobRepository,
    SyncJobRepository,
};
use futures_util::future::BoxFuture;
use serde_json::json;

struct Source {
    entity: SourceEntity,
    records: Vec<SourceRecord>,
}

impl Source {
    fn canonical(entity: InventoryEntity, records: Vec<SourceRecord>) -> Self {
        Self {
            entity: SourceEntity::new(entity.source_key()).expect("canonical source entity"),
            records,
        }
    }

    fn opaque(kind: &str, records: Vec<SourceRecord>) -> Self {
        Self {
            entity: SourceEntity::new(kind).expect("opaque source kind"),
            records,
        }
    }
}

fn opaque_record(provider: Uuid, kind: &str, id: &str, fields: Value) -> SourceRecord {
    let identity = SourceIdentity::new(provider, SourceEntity::new(kind).unwrap(), id).unwrap();
    let Value::Object(fields) = fields else {
        panic!("fields must be an object");
    };
    SourceRecord::new(identity, fields)
}

impl inventory_source_seal::Sealed for Source {}

impl InventorySource for Source {
    fn supported_entities(&self) -> Vec<SourceEntity> {
        vec![self.entity.clone()]
    }

    fn catalogue(&self) -> Result<SourceCatalogue, AppError> {
        Ok(SourceCatalogue {
            coverage: SourceCoverage::Complete,
            resources: vec![SourceResourceSchema {
                entity: self.entity.clone(),
                operations: BTreeSet::from([SourceOperation::ReadPage]),
                unmapped_operations: BTreeSet::new(),
                fields: ["name", "vcpus", "memory", "cluster"]
                    .into_iter()
                    .map(|name| SourceFieldSchema {
                        name: name.into(),
                        value: match name {
                            "cluster" => SourceValueSchema::Relation {
                                target: SourceEntity::new(InventoryEntity::Cluster.source_key())
                                    .unwrap(),
                                cardinality: RelationCardinality::One,
                            },
                            name => SourceValueSchema::Scalar {
                                scalar: match name {
                                    "vcpus" => ScalarType::Number,
                                    "memory" => ScalarType::Integer,
                                    _ => ScalarType::Text,
                                },
                            },
                        },
                        required: false,
                        nullable: true,
                        read_only: true,
                        constraints: SourceFieldConstraints::default(),
                        unit: None,
                        description: String::new(),
                    })
                    .collect(),
                event_model: None,
            }],
        })
    }

    fn credential_grant(&self) -> CapabilityGrant {
        CapabilityGrant::new(
            AccessGrant::known([SourceOperation::ReadPage]),
            AccessGrant::known(["name", "vcpus", "memory", "cluster"].map(str::to_owned)),
        )
    }

    async fn fetch_page(
        &self,
        _: &SourceEntity,
        cursor: Option<&str>,
    ) -> Result<SourcePage, AppError> {
        assert!(cursor.is_none());
        Ok(SourcePage {
            records: self.records.clone(),
            next_cursor: None,
        })
    }
}

struct Permit;
impl InventoryCommitAuthorisation for Permit {
    fn ensure_owned(&self) -> BoxFuture<'_, Result<(), AppError>> {
        Box::pin(async { Ok(()) })
    }
    fn ensure_operation_access(
        &self,
        _: InventoryCommitOperation,
    ) -> BoxFuture<'_, Result<(), AppError>> {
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

async fn save_version(
    repo: &SqlxMappingConfigurationRepository,
    document: &MappingConfigDocument,
    base: MappingVersionBase,
) -> Result<(), AppError> {
    let configuration = MappingConfiguration {
        logical_id: document.reference.logical_id,
        version_id: document.reference.version_id,
        name: document.name.clone(),
        description: document.description.clone(),
        source_provider_id: document.source_provider_id,
        target: document.target.clone(),
        status: document.status,
        direction: document.direction,
        conflict_mode: document.conflict_mode,
        absence_policy: document.absence_policy,
        selection: document.selection.clone(),
        created_by: document.created_by,
        created_at: document.created_at,
        retired_at: document.retired_at,
    };
    repo.insert_new_version(
        &configuration,
        &document.entity_mappings,
        &document.field_mappings,
        base,
    )
    .await
}

async fn job(pool: &PgPool, document: &MappingConfigDocument) -> Result<SyncJob, AppError> {
    let job = SyncJob {
        id: Uuid::now_v7(),
        provider_id: document.source_provider_id,
        mapping_version: document.reference.to_wire(),
        status: SyncStatus::Running,
        started_at: Some(chrono::Utc::now()),
        finished_at: None,
        stats: json!({}),
    };
    sqlx::query("INSERT INTO sync_job(id,provider_id,mapping_version,status,started_at,stats) VALUES ($1,$2,$3,'running',$4,'{}'::jsonb)")
        .bind(job.id).bind(job.provider_id).bind(&job.mapping_version).bind(job.started_at)
        .execute(pool).await?;
    Ok(job)
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL with integrated migrations and PIPING_DATABASE__URL"]
async fn inventory_selection_native_apply_and_stale_version()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let pool = PgPool::connect(&std::env::var("PIPING_DATABASE__URL")?).await?;
    let domain = Uuid::now_v7();
    SqlxProviderRepository::new(pool.clone())
        .create(Provider {
            id: domain,
            domain_id: domain,
            name: format!("selection-{domain}"),
            provider_type: ProviderType::Netbox,
            config: json!({}),
            is_enabled: false,
        })
        .await?;
    let mut document = super::tests::assessment_config(
        InventoryEntity::VirtualMachine,
        domain,
        &["name", "vcpus", "memory"],
    );
    document.reference.logical_id = Uuid::now_v7();
    document.selection = Some(PullSelection {
        filters: BTreeMap::new(),
    });
    document
        .field_mappings
        .retain(|field| ["name", "vcpus", "memory"].contains(&field.target_field.as_str()));
    document.entity_mappings[0].mapping_config_logical_id = document.reference.logical_id;
    document.entity_mappings[0].id = Uuid::now_v7();
    for field in &mut document.field_mappings {
        field.entity_mapping_id = document.entity_mappings[0].id;
    }
    let repo = SqlxMappingConfigurationRepository::new(pool.clone());
    save_version(&repo, &document, MappingVersionBase::NewRule).await?;
    let document = repo
        .get_document(document.reference.logical_id, document.reference.version_id)
        .await?
        .unwrap();
    let vm = Uuid::now_v7();
    let ip = Uuid::now_v7();
    let tag = Uuid::now_v7();
    let mut tx = pool.begin().await?;
    InventoryMutationContext::internal(InternalMutationOrigin::SnapshotRun(Uuid::now_v7()))?
        .scope(write_transaction::initialize(&mut tx))
        .await?;
    sqlx::query("INSERT INTO ipam_ipaddress (id,address,status,dns_name,description,comments,custom_field_data) VALUES ($1,$2::inet,'active','','','','{}')")
        .bind(ip)
        .bind(format!("198.18.{}.{}/32", ip.as_bytes()[14], ip.as_bytes()[15]))
        .execute(&mut *tx).await?;
    sqlx::query("INSERT INTO inventory_tag (id,name,slug) VALUES ($1,$2,$2)")
        .bind(tag)
        .bind(format!("keep-{tag}"))
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO virtualization_virtualmachine (id,name,status,vcpus,memory,comments,primary_ip4_id,description,interface_count,virtual_disk_count,serial,start_on_boot,tags,custom_field_data) VALUES ($1,$2,'active',1,512,'keep',$3,'',0,0,'','',$4,'{}')")
        .bind(vm).bind(format!("before-{vm}")).bind(ip).bind(vec![tag.to_string()]).execute(&mut *tx).await?;
    sqlx::query("INSERT INTO sync_inventory_binding(domain_id,source_entity,external_id,target_entity,local_id) VALUES ($1,$2,'1',$3,$4)")
        .bind(domain).bind(InventoryEntity::VirtualMachine.source_key()).bind(InventoryEntity::VirtualMachine.target_key()).bind(vm)
        .execute(&mut *tx).await?;
    tx.commit().await?;

    let selected_name = format!("selected-{vm}");
    let record = |id, source_domain, name: String| {
        super::tests::provider_record(
            source_domain,
            InventoryEntity::VirtualMachine,
            id,
            json!({"name": name, "vcpus": 4, "memory": 2048, "comments":"must-not-apply", "tags":[]}),
        )
    };
    let source = Source::canonical(
        InventoryEntity::VirtualMachine,
        vec![
            record("1", domain, selected_name.clone()),
            record("2", Uuid::now_v7(), "foreign".into()),
        ],
    );
    let target = LocalInventoryCatalog::new(pool.clone());
    let (selection, batch) = preview_selected_pull(&source, &target, &document).await?;
    assert_eq!(selection.stats().included, 1);
    assert_eq!(selection.stats().excluded, 1);
    let done = target
        .commit_pull(CommitPull {
            job: job(&pool, &document).await?,
            batch,
            traversal: None,
            authorisation: Arc::new(Permit),
            completion_actor: None,
        })
        .await?;
    assert_eq!(done.status, SyncStatus::Completed);
    let runs = SqlxSyncJobRepository::new(pool.clone());
    assert_eq!(
        runs.selection_for_run(&done).await?,
        Some(selection.stats())
    );
    let mut other_rule = done.clone();
    other_rule.mapping_version = format!("{}:1", Uuid::now_v7());
    assert_eq!(runs.selection_for_run(&other_rule).await?, None);
    let values: (String, String, i32, String, Option<Uuid>, Vec<String>) = sqlx::query_as(
        "SELECT name,vcpus::text,memory,comments,primary_ip4_id,tags FROM virtualization_virtualmachine WHERE id=$1",
    ).bind(vm).fetch_one(&pool).await?;
    assert_eq!(
        values,
        (
            selected_name.clone(),
            "4.00".into(),
            2048,
            "keep".into(),
            Some(ip),
            vec![tag.to_string()]
        )
    );
    let unbound = Source::canonical(
        InventoryEntity::VirtualMachine,
        vec![record("3", domain, "unbound".into())],
    );
    let error = match preview_selected_pull(&unbound, &target, &document).await {
        Err(error) => error,
        Ok(_) => panic!("unbound VM must not be inserted"),
    };
    assert!(error.to_string().contains("binding.update_only"), "{error}");
    let stale_source = Source::canonical(
        InventoryEntity::VirtualMachine,
        vec![record("1", domain, format!("stale-{vm}"))],
    );
    let (_, stale_batch) = preview_selected_pull(&stale_source, &target, &document).await?;
    let stale_job = job(&pool, &document).await?;
    let mut next = document.clone();
    next.reference.version_id += 1;
    next.entity_mappings[0].mapping_config_version_id = next.reference.version_id;
    next.entity_mappings[0].id = Uuid::now_v7();
    for field in &mut next.field_mappings {
        field.id = Uuid::now_v7();
        field.entity_mapping_id = next.entity_mappings[0].id;
    }
    let mut cluster_field = next.field_mappings[0].clone();
    cluster_field.id = Uuid::now_v7();
    cluster_field.source_field = "cluster".into();
    cluster_field.target_field = "cluster".into();
    cluster_field.forward_transform_json =
        json!({"op": "identity", "args": [{"field": "cluster"}]});
    next.field_mappings.push(cluster_field);
    save_version(&repo, &next, MappingVersionBase::FromVersion(1)).await?;
    let error = target
        .commit_pull(CommitPull {
            job: stale_job,
            batch: stale_batch,
            traversal: None,
            authorisation: Arc::new(Permit),
            completion_actor: None,
        })
        .await
        .expect_err("retired preview cannot write");
    assert!(
        error.to_string().contains("sync.selection_mapping_changed"),
        "{error}"
    );
    let name: String =
        sqlx::query_scalar("SELECT name FROM virtualization_virtualmachine WHERE id=$1")
            .bind(vm)
            .fetch_one(&pool)
            .await?;
    assert_eq!(name, selected_name);
    let bindings: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1")
            .bind(domain)
            .fetch_one(&pool)
            .await?;
    assert_eq!(bindings, 1);
    let current = repo
        .get_document(next.reference.logical_id, next.reference.version_id)
        .await?
        .unwrap();
    let missing_cluster = Source::canonical(
        InventoryEntity::VirtualMachine,
        vec![super::tests::provider_record(
            domain,
            InventoryEntity::VirtualMachine,
            "1",
            json!({"name": "must-not-write", "vcpus": 8, "memory": 4096, "cluster": {"id": 987654}}),
        )],
    );
    let error = match preview_selected_pull(&missing_cluster, &target, &current).await {
        Err(error) => error,
        Ok(_) => panic!("missing cluster binding must block preview"),
    };
    assert!(
        error.to_string().contains("target_reference_missing"),
        "{error}"
    );
    let name: String =
        sqlx::query_scalar("SELECT name FROM virtualization_virtualmachine WHERE id=$1")
            .bind(vm)
            .fetch_one(&pool)
            .await?;
    assert_eq!(name, selected_name);
    Ok(())
}

/// A verified selected pull may keep a provider-opaque kind; the native entity
/// is the one compiled target key the single authored mapping names.
#[test]
fn selected_opaque_source_kind_resolves_native_entity_from_target_key() {
    let domain = Uuid::now_v7();
    let mut document = super::tests::assessment_config(
        InventoryEntity::VirtualMachine,
        domain,
        &["name", "vcpus", "memory"],
    );
    document.reference.logical_id = Uuid::now_v7();
    document.entity_mappings[0].mapping_config_logical_id = document.reference.logical_id;
    document.entity_mappings[0].id = Uuid::now_v7();
    document.entity_mappings[0].source_entity = "pve.qemu-vms".into();
    document.selection = Some(PullSelection {
        filters: BTreeMap::new(),
    });
    for field in &mut document.field_mappings {
        field.entity_mapping_id = document.entity_mappings[0].id;
    }
    document
        .field_mappings
        .retain(|field| ["name", "vcpus", "memory"].contains(&field.target_field.as_str()));
    let record = opaque_record(
        domain,
        "pve.qemu-vms",
        "vm-1",
        json!({"name": "opaque-vm", "vcpus": 2, "memory": 1024}),
    );
    let snapshot = SourceSnapshot::unsealed(vec![record]);
    let selected = assess_preparation_with_evidence(
        &document,
        &snapshot,
        None,
        SyncScope::Snapshot,
        PreparationMode::SelectedUpdate,
        None,
    );
    let batch = selected
        .batch
        .expect("verified selected opaque kind must plan");
    assert_eq!(batch.rows.len(), 1);
    let row = &batch.rows[0];
    assert_eq!(row.entity, InventoryEntity::VirtualMachine);
    assert_eq!(row.source_entity, "pve.qemu-vms");
    assert_eq!(row.external_id, "vm-1");
    assert_eq!(row.scalars.len(), 3);

    let unconfirmed = assess_preparation(&document, &snapshot);
    assert!(unconfirmed.batch.is_none());
    assert!(
        unconfirmed
            .findings
            .iter()
            .any(|finding| finding.code == FindingCode::ModelUnsupported)
    );
}

#[tokio::test]
#[ignore = "requires disposable PostgreSQL with integrated migrations and PIPING_DATABASE__URL"]
async fn inventory_selection_opaque_source_kind_native_apply()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    const KIND: &str = "pve.qemu-vms";
    let pool = PgPool::connect(&std::env::var("PIPING_DATABASE__URL")?).await?;
    let domain = Uuid::now_v7();
    SqlxProviderRepository::new(pool.clone())
        .create(Provider {
            id: domain,
            domain_id: domain,
            name: format!("selection-opaque-{domain}"),
            provider_type: ProviderType::Netbox,
            config: json!({}),
            is_enabled: false,
        })
        .await?;
    let mut document = super::tests::assessment_config(
        InventoryEntity::VirtualMachine,
        domain,
        &["name", "vcpus", "memory"],
    );
    document.reference.logical_id = Uuid::now_v7();
    document.selection = Some(PullSelection {
        filters: BTreeMap::new(),
    });
    document.entity_mappings[0].source_entity = KIND.into();
    document.entity_mappings[0].mapping_config_logical_id = document.reference.logical_id;
    document.entity_mappings[0].id = Uuid::now_v7();
    for field in &mut document.field_mappings {
        field.entity_mapping_id = document.entity_mappings[0].id;
    }
    document
        .field_mappings
        .retain(|field| ["name", "vcpus", "memory"].contains(&field.target_field.as_str()));
    let repo = SqlxMappingConfigurationRepository::new(pool.clone());
    save_version(&repo, &document, MappingVersionBase::NewRule).await?;
    let document = repo
        .get_document(document.reference.logical_id, document.reference.version_id)
        .await?
        .unwrap();

    let vm = Uuid::now_v7();
    let mut tx = pool.begin().await?;
    InventoryMutationContext::internal(InternalMutationOrigin::SnapshotRun(Uuid::now_v7()))?
        .scope(write_transaction::initialize(&mut tx))
        .await?;
    sqlx::query("INSERT INTO virtualization_virtualmachine (id,name,status,vcpus,memory,comments,primary_ip4_id,description,interface_count,virtual_disk_count,serial,start_on_boot,tags,custom_field_data) VALUES ($1,$2,'active',1,512,'keep',NULL,'',0,0,'','','{}','{}')")
        .bind(vm)
        .bind(format!("before-{vm}"))
        .execute(&mut *tx)
        .await?;
    sqlx::query("INSERT INTO sync_inventory_binding(domain_id,source_entity,external_id,target_entity,local_id) VALUES ($1,$2,'1',$3,$4)")
        .bind(domain)
        .bind(KIND)
        .bind(InventoryEntity::VirtualMachine.target_key())
        .bind(vm)
        .execute(&mut *tx)
        .await?;
    tx.commit().await?;

    let record = |id, source_domain, name: String| {
        opaque_record(
            source_domain,
            KIND,
            id,
            json!({"name": name, "vcpus": 4, "memory": 2048}),
        )
    };
    let selected_name = format!("opaque-{vm}");
    let source = Source::opaque(
        KIND,
        vec![
            record("1", domain, selected_name.clone()),
            record("2", Uuid::now_v7(), "foreign".into()),
        ],
    );
    let target = LocalInventoryCatalog::new(pool.clone());
    let (selection, batch) = preview_selected_pull(&source, &target, &document).await?;
    assert_eq!(selection.stats().included, 1);
    assert_eq!(selection.stats().excluded, 1);
    let done = target
        .commit_pull(CommitPull {
            job: job(&pool, &document).await?,
            batch,
            traversal: None,
            authorisation: Arc::new(Permit),
            completion_actor: None,
        })
        .await?;
    assert_eq!(done.status, SyncStatus::Completed);
    let values: (String, String, i32, String) = sqlx::query_as(
        "SELECT name,vcpus::text,memory,comments FROM virtualization_virtualmachine WHERE id=$1",
    )
    .bind(vm)
    .fetch_one(&pool)
    .await?;
    assert_eq!(
        values,
        (selected_name.clone(), "4.00".into(), 2048, "keep".into())
    );
    let binding: (String, String, String, Uuid) = sqlx::query_as(
        "SELECT source_entity,external_id,target_entity,local_id FROM sync_inventory_binding WHERE domain_id=$1",
    )
    .bind(domain)
    .fetch_one(&pool)
    .await?;
    assert_eq!(
        binding,
        (
            KIND.to_string(),
            "1".into(),
            InventoryEntity::VirtualMachine.target_key(),
            vm
        )
    );

    let unbound = Source::opaque(KIND, vec![record("3", domain, "unbound".into())]);
    let error = match preview_selected_pull(&unbound, &target, &document).await {
        Err(error) => error,
        Ok(_) => panic!("unbound opaque VM must not be inserted"),
    };
    assert!(error.to_string().contains("binding.update_only"), "{error}");

    let mut next = document.clone();
    next.reference.version_id += 1;
    next.entity_mappings[0].mapping_config_version_id = next.reference.version_id;
    next.entity_mappings[0].id = Uuid::now_v7();
    for field in &mut next.field_mappings {
        field.id = Uuid::now_v7();
        field.entity_mapping_id = next.entity_mappings[0].id;
    }
    let mut cluster_field = next.field_mappings[0].clone();
    cluster_field.id = Uuid::now_v7();
    cluster_field.source_field = "cluster".into();
    cluster_field.target_field = "cluster".into();
    cluster_field.forward_transform_json =
        json!({"op": "identity", "args": [{"field": "cluster"}]});
    next.field_mappings.push(cluster_field);
    save_version(
        &repo,
        &next,
        MappingVersionBase::FromVersion(document.reference.version_id),
    )
    .await?;
    let current = repo
        .get_document(next.reference.logical_id, next.reference.version_id)
        .await?
        .unwrap();
    let missing_cluster = Source::opaque(
        KIND,
        vec![opaque_record(
            domain,
            KIND,
            "1",
            json!({"name": "must-not-write", "vcpus": 8, "memory": 4096, "cluster": {"id": 987654}}),
        )],
    );
    let error = match preview_selected_pull(&missing_cluster, &target, &current).await {
        Err(error) => error,
        Ok(_) => panic!("missing cluster binding must block opaque preview"),
    };
    assert!(
        error.to_string().contains("target_reference_missing"),
        "{error}"
    );
    let name: String =
        sqlx::query_scalar("SELECT name FROM virtualization_virtualmachine WHERE id=$1")
            .bind(vm)
            .fetch_one(&pool)
            .await?;
    assert_eq!(name, selected_name);
    let vms: i64 = sqlx::query_scalar("SELECT count(*) FROM virtualization_virtualmachine")
        .fetch_one(&pool)
        .await?;
    assert_eq!(vms, 1);
    let bindings: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1")
            .bind(domain)
            .fetch_one(&pool)
            .await?;
    assert_eq!(bindings, 1);
    Ok(())
}

/// A prospective-create plan is a preview only. The shared write owner refuses
/// the intent even when a caller builds a batch directly.
#[tokio::test]
#[ignore = "requires disposable PostgreSQL with integrated migrations and PIPING_DATABASE__URL"]
async fn prospective_create_intent_is_not_writable()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let pool = PgPool::connect(&std::env::var("PIPING_DATABASE__URL")?).await?;
    let domain = Uuid::now_v7();
    SqlxProviderRepository::new(pool.clone())
        .create(Provider {
            id: domain,
            domain_id: domain,
            name: format!("prospective-{domain}"),
            provider_type: ProviderType::Netbox,
            config: json!({}),
            is_enabled: false,
        })
        .await?;
    let mut document = super::tests::assessment_config(
        InventoryEntity::VirtualMachine,
        domain,
        &["name", "vcpus", "memory"],
    );
    document.selection = Some(PullSelection {
        filters: BTreeMap::new(),
    });
    let target = LocalInventoryCatalog::new(pool.clone());
    let mut batch = LocalInventoryBatch::default();
    batch.source_domain_id = document.source_domain_id;
    batch.scope = SyncScope::Snapshot;
    batch.selection = Some(super::SelectedPullPlan {
        mapping: document.reference,
        provider_id: document.source_provider_id,
        stats: Default::default(),
        evidence: super::SelectedSourceEvidence::Collection(None),
        plan_digest: None,
        intent: super::SelectedPullIntent::ProspectiveCreate,
    });
    let error = target
        .commit_pull(CommitPull {
            job: job(&pool, &document).await?,
            batch,
            traversal: None,
            authorisation: Arc::new(Permit),
            completion_actor: None,
        })
        .await
        .expect_err("a prospective-create intent must never commit");
    assert!(
        error
            .to_string()
            .contains("sync.prospective_preview:read_only"),
        "{error}"
    );
    let jobs: i64 = sqlx::query_scalar("SELECT count(*) FROM sync_job WHERE provider_id=$1")
        .bind(document.source_provider_id)
        .fetch_one(&pool)
        .await?;
    assert_eq!(
        jobs, 1,
        "the fixture job exists; the guard wrote nothing else"
    );
    Ok(())
}

/// An ordinary snapshot without a selected pull keeps the normal CREATE path.
/// The ExistingOnly requirement above is scoped to a selected update, not to
/// every snapshot write.
#[tokio::test]
#[ignore = "requires disposable PostgreSQL with integrated migrations and PIPING_DATABASE__URL"]
async fn ordinary_snapshot_without_selection_creates()
-> Result<(), Box<dyn std::error::Error + Send + Sync>> {
    let pool = PgPool::connect(&std::env::var("PIPING_DATABASE__URL")?).await?;
    let domain = Uuid::now_v7();
    SqlxProviderRepository::new(pool.clone())
        .create(Provider {
            id: domain,
            domain_id: domain,
            name: format!("snapshot-{domain}"),
            provider_type: ProviderType::Netbox,
            config: json!({}),
            is_enabled: false,
        })
        .await?;
    let mut document = super::tests::assessment_config(
        InventoryEntity::VirtualMachine,
        domain,
        &["name", "vcpus", "memory"],
    );
    document.reference.logical_id = Uuid::now_v7();
    document.entity_mappings[0].mapping_config_logical_id = document.reference.logical_id;
    document.entity_mappings[0].id = Uuid::now_v7();
    for field in &mut document.field_mappings {
        field.entity_mapping_id = document.entity_mappings[0].id;
    }
    assert!(document.selection.is_none());
    let repo = SqlxMappingConfigurationRepository::new(pool.clone());
    save_version(&repo, &document, MappingVersionBase::NewRule).await?;
    let document = repo
        .get_document(document.reference.logical_id, document.reference.version_id)
        .await?
        .expect("saved mapping");

    let name = format!("snapshot-created-{domain}");
    let snapshot = SourceSnapshot::unsealed(vec![super::tests::provider_record(
        domain,
        InventoryEntity::VirtualMachine,
        "1",
        json!({"name": name, "vcpus": 2, "memory": 1024}),
    )]);
    let assessment = super::assess_preparation(&document, &snapshot);
    let batch = assessment
        .batch
        .unwrap_or_else(|| panic!("ordinary snapshot blocked: {:?}", assessment.findings));
    let target = LocalInventoryCatalog::new(pool.clone());
    let done = target
        .commit_pull(CommitPull {
            job: job(&pool, &document).await?,
            batch,
            traversal: None,
            authorisation: Arc::new(Permit),
            completion_actor: None,
        })
        .await?;
    assert_eq!(done.status, SyncStatus::Completed);
    let created: i64 =
        sqlx::query_scalar("SELECT count(*) FROM virtualization_virtualmachine WHERE name=$1")
            .bind(&name)
            .fetch_one(&pool)
            .await?;
    let bindings: i64 =
        sqlx::query_scalar("SELECT count(*) FROM sync_inventory_binding WHERE domain_id=$1")
            .bind(domain)
            .fetch_one(&pool)
            .await?;
    assert_eq!(created, 1, "an ordinary snapshot must create the VM");
    assert_eq!(bindings, 1, "the created VM must be bound");
    Ok(())
}
