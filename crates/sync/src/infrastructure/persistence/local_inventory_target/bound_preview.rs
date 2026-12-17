//! Native projection of a selection observation for already-bound VMs.

use std::collections::{BTreeSet, HashMap};

use serde::Serialize;
use serde_json::Value;
use sqlx::{Postgres, QueryBuilder, Transaction};
use uuid::Uuid;

use piping_inventory_domain::access_control::application::PolicyEvaluationServiceType;
use piping_inventory_domain::access_control::domain::{
    Action, Policy, ResourceType, SYNC_DOMAIN_CONDITION_KEY, VisibilityPredicate,
};
use piping_inventory_domain::errors::AppError;
use piping_inventory_domain::inventory::domain::content_type;
use piping_inventory_domain::inventory::infrastructure::persistence::repositories::object_ref_resolver::object_ref_visibility_columns;
use piping_inventory_domain::inventory::infrastructure::persistence::repositories::visibility_sql::push_visibility_and;
use piping_inventory_domain::shared::request_context::RequestContext;

use super::{PreparedColumns, bind_mapping, find_binding};
use crate::domain::inventory_selection::{
    CompiledPullSelection, SelectionOutcome, SelectionReason,
};
use crate::domain::inventory_sync::{
    InventoryIdentity, MappingConfigDocument, SelectedPullSnapshot, SourceEntity, SourceRecord,
};
use crate::domain::inventory_target_schema::{FieldKind, InventoryEntity};
use crate::domain::{FieldMapping, MappingConfigurationStatus};
use crate::infrastructure::providers::proxmox_source_catalogue;

/// One previewed local object.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, utoipa::ToSchema)]
pub struct BoundPreviewRow {
    /// Local native id the source record is bound to.
    pub local_id: Uuid,
    /// Selection decision for the record.
    pub(crate) outcome: SelectionOutcome,
    /// Value-free explanation. Field names are limited to the mapped scalars.
    pub(crate) reason: SelectionReason,
    /// Proposed cluster, when the rule maps `cluster` and the relation is
    /// confirmed. Absent for excluded/unknown outcomes and scalar-only rules.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub(crate) cluster_id: Option<Uuid>,
}

pub struct BoundPreviewRead<'a> {
    pub vm: &'a VisibilityPredicate,
    pub cluster: &'a VisibilityPredicate,
    pub actor: &'a RequestContext,
    pub policy: &'a PolicyEvaluationServiceType,
    pub policies: &'a [Policy],
}

// Unconditional fields of the native VM read projection. A matching source
// name alone is not enough: the saved rule must map it by identity.
const SCALAR_FIELDS: &[&str] = &["name", "vcpus", "memory"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum BoundPreviewSource {
    Netbox,
    Proxmox,
}

pub struct BoundPreviewRule<'a> {
    config: &'a MappingConfigDocument,
    pub source: SourceEntity,
    pub cluster: Option<&'a FieldMapping>,
    pub flavor: BoundPreviewSource,
    /// The one explicit PVE VMID selected by `include_ids`, or `None` for the
    /// bounded page selection narrowed by typed pool/tags/exclude ids.
    pub selected_id: Option<String>,
}

/// Limit preview to same-name VM scalars and the native cluster relation for
/// NetBox, or `name`, `vcpus` and `memory` for a selected set of PVE QEMU VMs.
pub fn validate_rule(config: &MappingConfigDocument) -> Result<BoundPreviewRule<'_>, AppError> {
    let virtual_machine = InventoryEntity::VirtualMachine;
    let target = virtual_machine.target_key();

    config
        .target_sync_request()
        .ensure_supported()
        .map_err(|_| unsupported())?;
    if config.absence_policy.removes_source_owned_units()
        || config.selection.is_none()
        || config.status != MappingConfigurationStatus::Active
        || config.retired_at.is_some()
    {
        return Err(unsupported());
    }

    let mut enabled = config
        .entity_mappings
        .iter()
        .filter(|mapping| mapping.enabled);
    let Some(mapping) = enabled.next() else {
        return Err(unsupported());
    };
    if enabled.next().is_some()
        || mapping.target_entity != target
        || mapping.mapping_config_logical_id != config.reference.logical_id
        || mapping.mapping_config_version_id != config.reference.version_id
    {
        return Err(unsupported());
    }

    let flavor = match mapping.source_entity.as_str() {
        "virtualization.virtual-machines" => BoundPreviewSource::Netbox,
        "pve.qemu-vms" => BoundPreviewSource::Proxmox,
        _ => return Err(unsupported()),
    };
    let source = SourceEntity::new(mapping.source_entity.as_str()).map_err(|_| unsupported())?;

    let mut mapped = BTreeSet::new();
    let mut cluster = None;
    for field in config
        .field_mappings
        .iter()
        .filter(|field| field.entity_mapping_id == mapping.id)
    {
        let accepted = match flavor {
            BoundPreviewSource::Netbox => {
                field_is_previewable(&field.target_field, virtual_machine)
                    && field.source_field == field.target_field
                    && field.forward_transform_json == identity_expression(&field.target_field)
            }
            BoundPreviewSource::Proxmox => {
                proxmox_preview_field(&field.source_field, &field.target_field)
                    && field.forward_transform_json == identity_expression(&field.source_field)
            }
        };
        if !accepted || !mapped.insert(field.target_field.as_str()) {
            return Err(unsupported());
        }
        if field.target_field == "cluster" {
            cluster = Some(field);
        }
    }
    match flavor {
        BoundPreviewSource::Netbox if !SCALAR_FIELDS.iter().any(|name| mapped.contains(*name)) => {
            return Err(unsupported());
        }
        BoundPreviewSource::Netbox => {}
        BoundPreviewSource::Proxmox => {
            if !["name", "vcpus", "memory"]
                .iter()
                .all(|name| mapped.contains(*name))
            {
                return Err(unsupported());
            }
        }
    }

    let selection = config.selection.as_ref().ok_or_else(unsupported)?;
    let mut selected_id = None;
    match flavor {
        BoundPreviewSource::Netbox => {
            for (entity, object_selection) in &selection.filters {
                if entity != &source {
                    return Err(unsupported());
                }
                for predicate in object_selection
                    .include
                    .iter()
                    .chain(object_selection.exclude.iter())
                {
                    let mapped_scalar = SCALAR_FIELDS.contains(&predicate.field.as_str())
                        && mapped.contains(predicate.field.as_str());
                    if !mapped_scalar {
                        return Err(unsupported());
                    }
                }
            }
        }
        BoundPreviewSource::Proxmox => {
            if selection.filters.len() != 1 {
                return Err(unsupported());
            }
            let Some(object_selection) = selection.filters.get(&source) else {
                return Err(unsupported());
            };
            let canonical_id = |id: &str| {
                id.parse::<u64>()
                    .ok()
                    .filter(|vmid| *vmid > 0)
                    .is_some_and(|vmid| id == vmid.to_string().as_str())
            };
            let mut ids = object_selection.include_ids.iter();
            match (ids.next(), ids.next()) {
                (None, _) => {
                    // A multi-record page selection must be narrowed by at least
                    // one include predicate. Excludes alone do not set a
                    // positive scope for the preview.
                    if object_selection.include.is_empty()
                        || !object_selection
                            .exclude_ids
                            .iter()
                            .all(|excluded| canonical_id(excluded))
                    {
                        return Err(unsupported());
                    }
                }
                (Some(id), None) => {
                    if !canonical_id(id) {
                        return Err(unsupported());
                    }
                    if object_selection.exclude_ids.len() > 1
                        || object_selection
                            .exclude_ids
                            .iter()
                            .any(|excluded| excluded != id)
                    {
                        return Err(unsupported());
                    }
                    selected_id = Some(id.to_string());
                }
                (Some(_), Some(_)) => return Err(unsupported()),
            }
            let mut include_fields = BTreeSet::new();
            for predicate in &object_selection.include {
                if !matches!(predicate.field.as_str(), "pool" | "tags")
                    || !include_fields.insert(predicate.field.as_str())
                {
                    return Err(unsupported());
                }
            }
            let mut exclude_fields = BTreeSet::new();
            for predicate in &object_selection.exclude {
                if !matches!(predicate.field.as_str(), "pool" | "tags")
                    || !exclude_fields.insert(predicate.field.as_str())
                {
                    return Err(unsupported());
                }
            }
            // One typed owner validates the declared field schema, operator and
            // operand shape for both include and exclude before any source I/O.
            CompiledPullSelection::compile(config, &proxmox_source_catalogue()?)
                .map_err(|_| unsupported())?;
        }
    }

    Ok(BoundPreviewRule {
        config,
        source,
        cluster,
        flavor,
        selected_id,
    })
}

/// The only PVE QEMU projection accepted by the linked preview.
fn proxmox_preview_field(source: &str, target: &str) -> bool {
    matches!(
        (source, target),
        ("name", "name") | ("configured_vcpus", "vcpus") | ("configured_memory_mib", "memory")
    )
}

/// The readable bindings at the requested VMID, or across this domain and
/// source kind for a page. An empty set discloses no binding existence.
pub async fn visible_bound_identities(
    transaction: &mut Transaction<'_, Postgres>,
    rule: &BoundPreviewRule<'_>,
    access: &BoundPreviewRead<'_>,
    domain_id: Uuid,
) -> Result<BTreeSet<(String, Uuid)>, AppError> {
    let external_ids: Vec<String> = match &rule.selected_id {
        Some(id) => vec![id.clone()],
        None => {
            sqlx::query_scalar(
                "SELECT external_id FROM sync_inventory_binding \
             WHERE domain_id = $1 AND source_entity = $2 AND target_entity = $3",
            )
            .bind(domain_id)
            .bind(rule.source.as_str())
            .bind(InventoryEntity::VirtualMachine.target_key())
            .fetch_all(&mut **transaction)
            .await?
        }
    };
    let mut identities = BTreeSet::new();
    for external_id in external_ids {
        let identity = InventoryIdentity::new(
            domain_id,
            rule.source.clone(),
            InventoryEntity::VirtualMachine,
            external_id.clone(),
        );
        if let Some(local_id) = readable_binding(transaction, &identity, access.vm, access).await? {
            identities.insert((external_id, local_id));
        }
    }
    Ok(identities)
}

/// Both typed visibility and the addressed read use the caller's snapshot.
pub async fn project(
    transaction: &mut Transaction<'_, Postgres>,
    rule: &BoundPreviewRule<'_>,
    observed: &SelectedPullSnapshot,
    access: &BoundPreviewRead<'_>,
) -> Result<Vec<BoundPreviewRow>, AppError> {
    let config = rule.config;
    if !observed.matches(config) {
        return Err(unsupported());
    }

    let virtual_machine = InventoryEntity::VirtualMachine;
    let included: HashMap<_, _> = if rule.cluster.is_some() {
        observed
            .snapshot()
            .records
            .iter()
            .filter(|record| {
                record.identity.entity == rule.source
                    && record.identity.source_domain_id == config.source_domain_id
            })
            .map(|record| (record.identity.external_id.as_str(), record))
            .collect()
    } else {
        HashMap::new()
    };

    // Traversal rejects duplicate source identities; the binding table has
    // a unique native target key.
    let mut rows = Vec::new();
    for decision in observed.decisions() {
        if decision.identity.entity != rule.source
            || decision.identity.source_domain_id != config.source_domain_id
        {
            continue;
        }
        let identity = InventoryIdentity::new(
            decision.identity.source_domain_id,
            decision.identity.entity.clone(),
            virtual_machine,
            decision.identity.external_id.clone(),
        );
        let Some(local_id) = readable_binding(transaction, &identity, access.vm, access).await?
        else {
            continue;
        };

        let cluster_id = match (decision.outcome, rule.cluster) {
            (SelectionOutcome::Included, Some(field_mapping)) => {
                let Some(record) = included.get(decision.identity.external_id.as_str()) else {
                    continue;
                };
                let Some(cluster_id) =
                    resolve_cluster(transaction, access, record, field_mapping).await?
                else {
                    continue;
                };
                Some(cluster_id)
            }
            _ => None,
        };

        rows.push(BoundPreviewRow {
            local_id,
            outcome: decision.outcome,
            reason: decision.reason.clone(),
            cluster_id,
        });
    }
    Ok(rows)
}

fn field_is_previewable(name: &str, virtual_machine: InventoryEntity) -> bool {
    match name {
        name if SCALAR_FIELDS.contains(&name) => virtual_machine
            .field(name)
            .is_some_and(|field| matches!(field.kind(), FieldKind::Scalar)),
        "cluster" => virtual_machine.field("cluster").is_some_and(|field| {
            matches!(
                field.kind(),
                FieldKind::ForeignKey {
                    target: Some(InventoryEntity::Cluster)
                }
            )
        }),
        _ => false,
    }
}

fn identity_expression(field: &str) -> Value {
    serde_json::json!({ "op": "identity", "args": [{ "field": field }] })
}

fn unsupported() -> AppError {
    AppError::Validation("sync.bound_preview:unsupported_rule".into())
}

fn access_unavailable() -> AppError {
    AppError::Internal("sync.bound_preview:access_unavailable".into())
}

async fn readable_binding(
    transaction: &mut Transaction<'_, Postgres>,
    identity: &InventoryIdentity,
    visibility: &VisibilityPredicate,
    access: &BoundPreviewRead<'_>,
) -> Result<Option<Uuid>, AppError> {
    let Some(local_id) = find_binding(transaction, identity).await? else {
        return Ok(None);
    };
    let Some(row) =
        visible_row_attributes(transaction, identity.entity, local_id, visibility).await?
    else {
        return Ok(None);
    };
    Ok(
        authorized_read(access, local_id, identity.entity, &row, identity.domain_id)?
            .then_some(local_id),
    )
}

/// The native row as JSON when it exists and passes the caller's typed
/// visibility. The same projection feeds the addressed policy attributes.
async fn visible_row_attributes(
    transaction: &mut Transaction<'_, Postgres>,
    entity: InventoryEntity,
    local_id: Uuid,
    visibility: &VisibilityPredicate,
) -> Result<Option<Value>, AppError> {
    let (app_label, model) = entity
        .content_type()
        .ok_or_else(|| AppError::Internal("bound preview entity has no content type".into()))?;
    let token = content_type::token(app_label, model);
    let definition = content_type::by_token(&token)
        .ok_or_else(|| AppError::Internal("bound preview content type is not registered".into()))?;
    let mut query = QueryBuilder::<Postgres>::new("SELECT to_jsonb(t) FROM ");
    query
        .push(definition.table)
        .push(" t WHERE t.id = ")
        .push_bind(local_id);
    push_visibility_and(
        &mut query,
        visibility,
        &object_ref_visibility_columns(definition),
    );
    Ok(query
        .build_query_scalar()
        .fetch_optional(&mut **transaction)
        .await?)
}

/// The addressed Inventory `Read` leg. Typed visibility can drop a
/// `sync_domain_id`-scoped deny, so the exact bound object is evaluated with
/// its own attributes and its own confirmed domain. `Forbidden` hides the row;
/// any other failure aborts the preview without detail.
fn authorized_read(
    access: &BoundPreviewRead<'_>,
    local_id: Uuid,
    entity: InventoryEntity,
    row: &Value,
    domain_id: Uuid,
) -> Result<bool, AppError> {
    let attributes = super::template_validation::mutation_policy_attributes(entity, row)
        .map_err(|_| access_unavailable())?;
    let mut attributes: HashMap<String, Value> =
        serde_json::from_value(attributes).map_err(|_| access_unavailable())?;
    attributes.insert(
        SYNC_DOMAIN_CONDITION_KEY.to_owned(),
        Value::String(domain_id.to_string()),
    );
    let resource = format!("inventory:{local_id}");
    match access.policy.ensure_access_with_policies(
        access.actor,
        Action::Read,
        ResourceType::Inventory,
        Some(&resource),
        Some(&attributes),
        access.policies,
    ) {
        Ok(()) => Ok(true),
        Err(AppError::Forbidden(_)) => Ok(false),
        Err(_) => Err(access_unavailable()),
    }
}

/// Resolve the confirmed `cluster` relation. Any missing, explicit-null,
/// unbound or unauthorized relation withholds the dependent included row.
async fn resolve_cluster(
    transaction: &mut Transaction<'_, Postgres>,
    access: &BoundPreviewRead<'_>,
    record: &SourceRecord,
    field_mapping: &FieldMapping,
) -> Result<Option<Uuid>, AppError> {
    let virtual_machine = InventoryEntity::VirtualMachine;
    let cluster = InventoryEntity::Cluster;
    let cluster_field = virtual_machine
        .field("cluster")
        .ok_or_else(|| AppError::Internal("virtual machine cluster field is missing".into()))?;

    let sample = Value::Object(record.fields.clone());
    let mut columns = PreparedColumns::default();
    if bind_mapping(
        virtual_machine,
        record,
        field_mapping,
        &sample,
        &mut columns,
    )
    .is_err()
    {
        return Ok(None);
    }
    // An explicit null would clear a previous relation that this preview cannot
    // observe, so it is not a confirmed plan either.
    if columns.cleared.iter().any(|field| *field == cluster_field) {
        return Ok(None);
    }
    let mut references = columns
        .references
        .into_iter()
        .filter(|(field, _)| *field == cluster_field);
    let Some((_, binding)) = references.next() else {
        return Ok(None);
    };
    if references.next().is_some() || binding.target != Some(cluster) {
        return Ok(None);
    }

    // The FK binding is stored under the cluster's own NetBox source entity,
    // not under the VM record's source kind. The bound-preview rule admits only
    // the NetBox VM source, so the native cluster's source identity is the exact
    // typed target here.
    let identity = InventoryIdentity::for_entity(
        record.identity.source_domain_id,
        cluster,
        binding.external_id,
    );
    readable_binding(transaction, &identity, access.cluster, access).await
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn pve_config(fields: &[(&str, &str)], include_ids: &[&str]) -> MappingConfigDocument {
        let entity_id = "00000000-0000-4000-8000-000000004823";
        let field_mappings: Vec<serde_json::Value> = fields
            .iter()
            .enumerate()
            .map(|(index, (source, target))| {
                json!({
                    "id": format!("00000000-0000-4000-8000-0000000048{:02}", 24 + index),
                    "entity_mapping_id": entity_id,
                    "source_field": source,
                    "target_field": target,
                    "forward_transform_json": {"op": "identity", "args": [{"field": source}]},
                    "reverse_transform_json": null,
                    "round_trip_critical": false,
                    "created_at": "2026-12-02T00:00:00Z"
                })
            })
            .collect();
        serde_json::from_value(json!({
            "reference": {"logical_id": "00000000-0000-4000-8000-000000004820", "version_id": 1},
            "name": "pve preview",
            "description": null,
            "source_provider_id": "00000000-0000-4000-8000-000000004821",
            "source_domain_id": "00000000-0000-4000-8000-000000004822",
            "target": {"kind": "local_inventory"},
            "status": "active",
            "direction": "pull",
            "conflict_mode": "source_wins",
            "absence_policy": "retain_and_report",
            "selection": {"filters": {"pve.qemu-vms": {
                "include_ids": include_ids,
                "exclude_ids": [],
                "include": [],
                "exclude": []
            }}},
            "created_by": null,
            "created_at": "2026-12-02T00:00:00Z",
            "retired_at": null,
            "entity_mappings": [{
                "id": entity_id,
                "mapping_config_logical_id": "00000000-0000-4000-8000-000000004820",
                "mapping_config_version_id": 1,
                "source_entity": "pve.qemu-vms",
                "target_entity": "piping.inventory.virtualmachine",
                "enabled": true,
                "created_at": "2026-12-02T00:00:00Z"
            }],
            "field_mappings": field_mappings
        }))
        .expect("pve preview mapping")
    }

    #[test]
    fn pve_preview_accepts_only_the_three_canonical_fields_and_one_id() {
        let config = pve_config(
            &[
                ("name", "name"),
                ("configured_vcpus", "vcpus"),
                ("configured_memory_mib", "memory"),
            ],
            &["100"],
        );
        let rule = validate_rule(&config).expect("canonical PVE preview");
        assert_eq!(rule.flavor, BoundPreviewSource::Proxmox);
        assert_eq!(rule.source.as_str(), "pve.qemu-vms");
        assert_eq!(rule.selected_id.as_deref(), Some("100"));
        assert!(rule.cluster.is_none());
    }

    #[test]
    fn pve_bound_record_keeps_only_mapped_fields_and_an_absent_value_stays_absent() {
        let config = pve_config(
            &[
                ("name", "name"),
                ("configured_vcpus", "vcpus"),
                ("configured_memory_mib", "memory"),
            ],
            &["101"],
        );
        let identity = crate::domain::SourceIdentity::new(
            config.source_domain_id,
            SourceEntity::new("pve.qemu-vms").expect("pve entity"),
            "101",
        )
        .expect("identity");
        let fields = json!({
            "external_id": "101",
            "name": "selected-vm",
            "node": "pve-solo",
            "configured_memory_mib": 1024,
            "pool": "prod",
            "tags": ["blue"],
            "observed_cpu_ratio": 0.5,
            "net0": "virtio=AA:BB:CC:DD:EE:FF,bridge=vmbr0"
        });
        let snapshot = crate::application::inventory_pull::select_bound_record(
            &config,
            SourceRecord::new(identity, fields.as_object().expect("object").clone()),
        )
        .expect("selected record");
        assert_eq!(snapshot.decisions().len(), 1);
        let record = &snapshot.snapshot().records[0];
        assert_eq!(record.fields.get("name"), Some(&json!("selected-vm")));
        assert_eq!(
            record.fields.get("configured_memory_mib"),
            Some(&json!(1024))
        );
        assert!(!record.fields.contains_key("configured_vcpus"));
        assert!(!record.fields.contains_key("observed_cpu_ratio"));
        assert!(!record.fields.contains_key("pool"));
        assert!(!record.fields.contains_key("tags"));
        assert!(!record.fields.contains_key("net0"));
        assert!(!record.fields.contains_key("node"));
    }

    #[test]
    fn pve_preview_rejects_two_ids_and_extra_fields() {
        let two_ids = pve_config(
            &[
                ("name", "name"),
                ("configured_vcpus", "vcpus"),
                ("configured_memory_mib", "memory"),
            ],
            &["100", "101"],
        );
        assert!(validate_rule(&two_ids).is_err());

        let no_id = pve_config(
            &[
                ("name", "name"),
                ("configured_vcpus", "vcpus"),
                ("configured_memory_mib", "memory"),
            ],
            &[],
        );
        assert!(validate_rule(&no_id).is_err());

        let extra = pve_config(
            &[
                ("name", "name"),
                ("configured_vcpus", "vcpus"),
                ("configured_memory_mib", "memory"),
                ("status", "status"),
            ],
            &["100"],
        );
        assert!(validate_rule(&extra).is_err());
    }
    fn pve_selection_config(pool: Option<&str>, tags: Option<&str>) -> MappingConfigDocument {
        let mut config = pve_config(
            &[
                ("name", "name"),
                ("configured_vcpus", "vcpus"),
                ("configured_memory_mib", "memory"),
            ],
            &["100"],
        );
        let entity = SourceEntity::new("pve.qemu-vms").expect("pve entity");
        let object = config
            .selection
            .as_mut()
            .expect("selection")
            .filters
            .get_mut(&entity)
            .expect("pve filter");
        if let Some(pool) = pool {
            object
                .include
                .push(crate::domain::inventory_selection::FieldPredicate {
                    field: "pool".into(),
                    equals: Some(json!(pool)),
                    contains: None,
                });
        }
        if let Some(tags) = tags {
            object
                .include
                .push(crate::domain::inventory_selection::FieldPredicate {
                    field: "tags".into(),
                    equals: None,
                    contains: Some(json!(tags)),
                });
        }
        config
    }

    #[test]
    fn pve_preview_accepts_pool_tags_and_matching_exclude_id() {
        let mut config = pve_selection_config(Some("prod"), Some("blue"));
        config
            .selection
            .as_mut()
            .expect("selection")
            .filters
            .get_mut(&SourceEntity::new("pve.qemu-vms").expect("entity"))
            .expect("filter")
            .exclude_ids
            .insert("100".into());
        let rule = validate_rule(&config).expect("pool/tags/exclude rule");
        assert_eq!(rule.selected_id.as_deref(), Some("100"));
    }

    #[test]
    fn pve_preview_accepts_typed_exclude_tags() {
        let mut config = pve_selection_config(Some("prod"), None);
        add_exclude_tags(&mut config, "blocked");
        let rule = validate_rule(&config).expect("typed exclude tags");
        assert_eq!(rule.selected_id.as_deref(), Some("100"));
    }

    #[test]
    fn pve_preview_rejects_other_exclude_id_and_unknown_predicates() {
        let mut other_exclude = pve_selection_config(None, None);
        other_exclude
            .selection
            .as_mut()
            .expect("selection")
            .filters
            .get_mut(&SourceEntity::new("pve.qemu-vms").expect("entity"))
            .expect("filter")
            .exclude_ids
            .insert("101".into());
        assert!(validate_rule(&other_exclude).is_err());

        for field in ["status", "net0", "configured_vcpus"] {
            let mut config = pve_selection_config(None, None);
            config
                .selection
                .as_mut()
                .expect("selection")
                .filters
                .get_mut(&SourceEntity::new("pve.qemu-vms").expect("entity"))
                .expect("filter")
                .include
                .push(crate::domain::inventory_selection::FieldPredicate {
                    field: field.into(),
                    equals: Some(json!("x")),
                    contains: None,
                });
            assert!(validate_rule(&config).is_err(), "{field}");
        }
    }

    #[test]
    fn pve_pool_tags_match_and_stay_out_of_mapped_projection() {
        let config = pve_selection_config(Some("prod"), Some("blue"));
        let identity = crate::domain::SourceIdentity::new(
            config.source_domain_id,
            SourceEntity::new("pve.qemu-vms").expect("entity"),
            "100",
        )
        .expect("identity");
        let fields = json!({
            "name": "selected-vm",
            "configured_memory_mib": 1024,
            "configured_vcpus": 2,
            "pool": "prod",
            "tags": ["blue", "gold"]
        });
        let snapshot = crate::application::inventory_pull::select_bound_record(
            &config,
            SourceRecord::new(identity, fields.as_object().expect("object").clone()),
        )
        .expect("selected record");
        assert_eq!(snapshot.decisions()[0].outcome, SelectionOutcome::Included);
        let record = &snapshot.snapshot().records[0];
        assert!(record.fields.contains_key("name"));
        assert!(!record.fields.contains_key("pool"));
        assert!(!record.fields.contains_key("tags"));
    }

    #[test]
    fn pve_pool_mismatch_is_excluded_not_unknown() {
        let config = pve_selection_config(Some("prod"), None);
        let identity = crate::domain::SourceIdentity::new(
            config.source_domain_id,
            SourceEntity::new("pve.qemu-vms").expect("entity"),
            "100",
        )
        .expect("identity");
        let fields = json!({
            "name": "selected-vm",
            "configured_memory_mib": 1024,
            "configured_vcpus": 2,
            "pool": "other"
        });
        let snapshot = crate::application::inventory_pull::select_bound_record(
            &config,
            SourceRecord::new(identity, fields.as_object().expect("object").clone()),
        )
        .expect("selected record");
        assert_eq!(snapshot.decisions()[0].outcome, SelectionOutcome::Excluded);
        assert!(snapshot.snapshot().records.is_empty());
        assert!(!format!("{:?}", snapshot.decisions()[0].reason).contains("prod"));
    }

    fn add_exclude_tags(config: &mut MappingConfigDocument, tag: &str) {
        config
            .selection
            .as_mut()
            .expect("selection")
            .filters
            .get_mut(&SourceEntity::new("pve.qemu-vms").expect("entity"))
            .expect("filter")
            .exclude
            .push(crate::domain::inventory_selection::FieldPredicate {
                field: "tags".into(),
                equals: None,
                contains: Some(json!(tag)),
            });
    }

    fn pve_record(config: &MappingConfigDocument, fields: Value) -> SelectedPullSnapshot {
        let identity = crate::domain::SourceIdentity::new(
            config.source_domain_id,
            SourceEntity::new("pve.qemu-vms").expect("entity"),
            "100",
        )
        .expect("identity");
        crate::application::inventory_pull::select_bound_record(
            config,
            SourceRecord::new(identity, fields.as_object().expect("object").clone()),
        )
        .expect("selected record")
    }

    #[test]
    fn pve_exclude_tag_beats_matching_pool_and_absent_tag_is_unknown() {
        let mut config = pve_selection_config(Some("prod"), None);
        add_exclude_tags(&mut config, "blocked");

        let excluded = pve_record(
            &config,
            json!({
                "name": "selected-vm",
                "configured_vcpus": 2,
                "configured_memory_mib": 1024,
                "pool": "prod",
                "tags": ["blocked", "blue"]
            }),
        );
        assert_eq!(excluded.decisions()[0].outcome, SelectionOutcome::Excluded);
        assert_eq!(
            excluded.decisions()[0].reason,
            SelectionReason::ExcludeMatched {
                field: "tags".into()
            }
        );

        let included = pve_record(
            &config,
            json!({
                "name": "selected-vm",
                "configured_vcpus": 2,
                "configured_memory_mib": 1024,
                "pool": "prod",
                "tags": ["blue"]
            }),
        );
        assert_eq!(included.decisions()[0].outcome, SelectionOutcome::Included);

        let unknown = pve_record(
            &config,
            json!({
                "name": "selected-vm",
                "configured_vcpus": 2,
                "configured_memory_mib": 1024,
                "pool": "prod"
            }),
        );
        assert_eq!(unknown.decisions()[0].outcome, SelectionOutcome::Unknown);
        assert_eq!(
            unknown.decisions()[0].reason,
            SelectionReason::ExcludeUnknown {
                field: "tags".into()
            }
        );
    }

    #[test]
    fn pve_explicit_exclude_id_has_priority() {
        let mut config = pve_selection_config(Some("prod"), None);
        config
            .selection
            .as_mut()
            .expect("selection")
            .filters
            .get_mut(&SourceEntity::new("pve.qemu-vms").expect("entity"))
            .expect("filter")
            .exclude_ids
            .insert("100".into());
        let snapshot = pve_record(
            &config,
            json!({
                "name": "selected-vm",
                "configured_vcpus": 2,
                "configured_memory_mib": 1024,
                "pool": "prod"
            }),
        );
        assert_eq!(snapshot.decisions()[0].outcome, SelectionOutcome::Excluded);
        assert_eq!(
            snapshot.decisions()[0].reason,
            SelectionReason::ObjectIdExcluded
        );
    }

    #[test]
    fn pve_rejects_wrong_operator_type_and_field_before_source() {
        for (field, operator, value) in [
            ("pool", "contains", json!("prod")),
            ("tags", "equals", json!("blue")),
            ("pool", "equals", json!(7)),
            ("tags", "contains", json!(7)),
        ] {
            let mut config = pve_selection_config(None, None);
            let object = config
                .selection
                .as_mut()
                .expect("selection")
                .filters
                .get_mut(&SourceEntity::new("pve.qemu-vms").expect("entity"))
                .expect("filter");
            object
                .include
                .push(crate::domain::inventory_selection::FieldPredicate {
                    field: field.into(),
                    equals: (operator == "equals").then(|| value.clone()),
                    contains: (operator == "contains").then(|| value.clone()),
                });
            assert!(validate_rule(&config).is_err(), "{field} {operator}");
        }
    }

    #[test]
    fn pve_absent_selection_field_is_unknown_not_empty() {
        let config = pve_selection_config(Some("prod"), None);
        let identity = crate::domain::SourceIdentity::new(
            config.source_domain_id,
            SourceEntity::new("pve.qemu-vms").expect("entity"),
            "100",
        )
        .expect("identity");
        let fields = json!({
            "name": "selected-vm",
            "configured_memory_mib": 1024,
            "configured_vcpus": 2
        });
        let snapshot = crate::application::inventory_pull::select_bound_record(
            &config,
            SourceRecord::new(identity, fields.as_object().expect("object").clone()),
        )
        .expect("selected record");
        assert_eq!(snapshot.decisions()[0].outcome, SelectionOutcome::Unknown);
        assert!(snapshot.snapshot().records.is_empty());
        assert!(!format!("{:?}", snapshot.decisions()[0].reason).contains("prod"));
    }
}
