//! The single production owner of a mapped NetBox UPDATE request.
//!
//! It decides which authored reverse fields may leave Piping, whether the
//! selected patch is a real change, and which precondition the transport may
//! carry. The outbound worker remains the only owner of authority, domain
//! locks, the durable attempt marker, the HTTP request and the read-back.
//!
//! Site, Manufacturer and Tenant have distinct closed field shapes. Adding
//! another model requires its own entry here; there is no generic CRUD surface.

use std::collections::BTreeMap;

use serde_json::Value;

use crate::domain::inventory_sync::{InventoryIdentity, MappingConfigDocument, SourceEntity};
use crate::domain::inventory_target_schema::{FieldKind, InventoryEntity, InventoryField};
use crate::domain::{FieldMapping, MappingConfigurationStatus, MappingDirection, MappingTarget};
use crate::infrastructure::netbox::{
    NetboxPrecondition, NetboxPreconditionRefusal, NetboxValidator,
};
use piping_inventory_domain::errors::AppError;

/// One planned reverse update, produced only from the saved mapping and the
/// live decision's remote patch.
#[derive(Debug, Clone, PartialEq)]
pub enum MappedUpdate {
    /// Nothing changed relative to the acknowledged baseline: complete the
    /// event without a remote request.
    Unchanged,
    /// Exactly these mapped fields differ and are safe to send.
    Changed(ChangedUpdate),
}

#[derive(Debug, Clone, PartialEq)]
pub struct ChangedUpdate {
    body: BTreeMap<String, Value>,
    external_id: String,
}

impl ChangedUpdate {
    /// The exact JSON object the worker may send. It contains no identity,
    /// no routing hint and no field outside the closed entity shape.
    #[must_use]
    pub fn body(&self) -> Value {
        Value::Object(self.body.clone().into_iter().collect())
    }

    /// The exact remote id the request URL and the validator both describe.
    #[must_use]
    pub fn external_id(&self) -> &str {
        &self.external_id
    }

    #[must_use]
    pub fn fields(&self) -> impl Iterator<Item = &str> {
        self.body.keys().map(String::as_str)
    }
}

/// Build the exact reverse request for one bound local row.
///
/// `remote_patch` is the live decision's selected remote write. Every key must
/// belong to the entity's closed reverse shape, be a scalar string, and have an
/// identical identity reverse mapping. An empty patch is the unchanged outcome;
/// the worker must not send an empty PATCH.
pub fn plan_mapped_update(
    config: &MappingConfigDocument,
    identity: &InventoryIdentity,
    remote_patch: &BTreeMap<String, Value>,
) -> Result<MappedUpdate, AppError> {
    let entity = identity.entity;
    if !supported_entity(entity) {
        return Err(AppError::Validation(
            "mapped_update:unsupported_entity".into(),
        ));
    }
    // This sender is NetBox-only. The stored binding source must be exactly the
    // NetBox source kind of the native model; a foreign source kind is not
    // replaced by the target model and must never reach a remote write.
    let netbox_source = SourceEntity::new(entity.source_key()).expect("catalog source key");
    if identity.source_entity != netbox_source {
        return Err(AppError::Conflict("mapped_update:source_kind".into()));
    }
    if config.direction != MappingDirection::Bidirectional
        || config.status != MappingConfigurationStatus::Active
        || config.target != MappingTarget::LocalInventory
        || config.source_domain_id != identity.domain_id
    {
        return Err(AppError::Conflict("mapped_update:mapping_scope".into()));
    }
    let entity_mapping = config
        .entity_mappings
        .iter()
        .filter(|mapping| {
            mapping.enabled
                && mapping.source_entity == identity.source_entity.as_str()
                && mapping.target_entity == entity.target_key()
        })
        .collect::<Vec<_>>();
    let [entity_mapping] = entity_mapping.as_slice() else {
        return Err(AppError::Validation("mapped_update:mapping".into()));
    };
    // The stored binding spelling is the only accepted remote id at write.
    // Reading may have normalised a digit string into this value; the write
    // never reinterprets leading zeroes or any other alternative spelling.
    let external_id = exact_external_id(&identity.external_id)?;
    if remote_patch.is_empty() {
        return Ok(MappedUpdate::Unchanged);
    }
    let mut body = BTreeMap::new();
    for (field, value) in remote_patch {
        let mapping = reverse_scalar_mapping(config, entity_mapping.id, field)?;
        let target = entity
            .field(&mapping.target_field)
            .ok_or_else(|| AppError::Validation("mapped_update:unknown_field".into()))?;
        if !writable_shape(entity, &target, field, value) {
            return Err(AppError::Validation(format!(
                "mapped_update:unsupported_field:{field}"
            )));
        }
        body.insert(field.clone(), value.clone());
    }
    if body.is_empty() {
        return Ok(MappedUpdate::Unchanged);
    }
    Ok(MappedUpdate::Changed(ChangedUpdate { body, external_id }))
}

/// Attach the only precondition this owner permits.
///
/// A missing, wildcard or malformed server validator cannot become a write.
/// There is no fallback to an unconditional request.
pub fn conditional_precondition<'a>(
    validator: Result<&'a NetboxValidator, NetboxPreconditionRefusal>,
) -> Result<NetboxPrecondition<'a>, AppError> {
    validator
        .map(NetboxPrecondition::IfMatch)
        .map_err(|refusal| AppError::Conflict(refusal.code().to_string()))
}

/// Whether the mapped-event sender may plan an update for this entity.
///
/// The single list behind both the outbound admission gate and the closed
/// reverse shape: an entity is admitted exactly when it declares one.
pub(crate) fn supported_entity(entity: InventoryEntity) -> bool {
    allowed_fields(entity).is_some()
}

/// The closed reverse shape of each supported model. Site keeps the previous
/// string-only six fields, including `status`; Manufacturer has its four scalar
/// fields. Tenant admits only `description`, the single field with an authored
/// outbound proof — its `name`, `slug` and `comments` stay pull-only until each
/// is proven sendable. A future model is added explicitly, never inferred.
fn allowed_fields(entity: InventoryEntity) -> Option<&'static [&'static str]> {
    match entity {
        InventoryEntity::Site => Some(&[
            "name",
            "slug",
            "status",
            "description",
            "comments",
            "facility",
        ]),
        InventoryEntity::Manufacturer => Some(&["name", "slug", "description", "comments"]),
        InventoryEntity::Tenant => Some(&["description"]),
        _ => None,
    }
}

fn allowed_field(entity: InventoryEntity, field: &str) -> bool {
    allowed_fields(entity).is_some_and(|fields| fields.contains(&field))
}

fn writable_shape(
    entity: InventoryEntity,
    target: &InventoryField,
    field: &str,
    value: &Value,
) -> bool {
    matches!(target.kind(), FieldKind::Scalar) && allowed_field(entity, field) && value.is_string()
}

fn exact_external_id(raw: &str) -> Result<String, AppError> {
    if raw.is_empty() || raw.len() > 20 || !raw.bytes().all(|byte| byte.is_ascii_digit()) {
        return Err(AppError::Conflict(
            "mapped_update:noncanonical_remote_id".into(),
        ));
    }
    let id = raw
        .parse::<u64>()
        .ok()
        .filter(|id| *id > 0)
        .ok_or_else(|| AppError::Conflict("mapped_update:nonpositive_remote_id".into()))?;
    if id.to_string() != raw {
        return Err(AppError::Conflict(
            "mapped_update:noncanonical_remote_id".into(),
        ));
    }
    Ok(raw.to_owned())
}

fn reverse_scalar_mapping<'a>(
    config: &'a MappingConfigDocument,
    entity_mapping_id: uuid::Uuid,
    source_field: &str,
) -> Result<&'a FieldMapping, AppError> {
    let identity = serde_json::json!({"op": "identity", "args": [{"field": source_field}]});
    config
        .field_mappings
        .iter()
        .find(|mapping| {
            mapping.entity_mapping_id == entity_mapping_id
                && mapping.source_field == source_field
                && mapping.target_field == source_field
                && mapping.forward_transform_json == identity
                && mapping.reverse_transform_json.as_ref() == Some(&identity)
        })
        .ok_or_else(|| AppError::Validation(format!("mapped_update:not_reversible:{source_field}")))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{
        AbsencePolicy, ConflictMode, FieldMapping, MappingConfigurationStatus, MappingRef,
        MappingTarget,
    };
    use chrono::Utc;
    use serde_json::json;
    use uuid::Uuid;

    fn identity_json(name: &str) -> Value {
        json!({"op": "identity", "args": [{"field": name}]})
    }

    fn document(entity: InventoryEntity, fields: &[(&str, bool)]) -> (MappingConfigDocument, Uuid) {
        let logical_id = Uuid::now_v7();
        let domain = Uuid::now_v7();
        let entity_id = Uuid::now_v7();
        let now = Utc::now();
        let field_mappings = fields
            .iter()
            .map(|(name, reversible)| FieldMapping {
                id: Uuid::now_v7(),
                entity_mapping_id: entity_id,
                source_field: (*name).into(),
                target_field: (*name).into(),
                forward_transform_json: identity_json(name),
                reverse_transform_json: reversible.then(|| identity_json(name)),
                round_trip_critical: false,
                created_at: now,
            })
            .collect();
        (
            MappingConfigDocument {
                reference: MappingRef::new(logical_id, 1),
                name: "mapped-update".into(),
                description: None,
                source_provider_id: domain,
                source_domain_id: domain,
                target: MappingTarget::LocalInventory,
                status: MappingConfigurationStatus::Active,
                direction: MappingDirection::Bidirectional,
                conflict_mode: ConflictMode::SourceWins,
                absence_policy: AbsencePolicy::RetainAndReport,
                selection: None,
                created_by: None,
                created_at: now,
                retired_at: None,
                entity_mappings: vec![crate::domain::EntityMapping {
                    id: entity_id,
                    mapping_config_logical_id: logical_id,
                    mapping_config_version_id: 1,
                    source_entity: entity.source_key().into(),
                    target_entity: entity.target_key(),
                    enabled: true,
                    created_at: now,
                }],
                field_mappings,
            },
            domain,
        )
    }

    fn identity(domain: Uuid, entity: InventoryEntity, external_id: &str) -> InventoryIdentity {
        InventoryIdentity::for_entity(domain, entity, external_id.into())
    }

    fn patch(fields: &[(&str, Value)]) -> BTreeMap<String, Value> {
        fields
            .iter()
            .map(|(name, value)| ((*name).to_string(), value.clone()))
            .collect()
    }

    #[test]
    fn manufacturer_sends_only_its_reversible_scalar_fields() {
        let (config, domain) = document(
            InventoryEntity::Manufacturer,
            &[("name", true), ("description", true)],
        );
        let plan = plan_mapped_update(
            &config,
            &identity(domain, InventoryEntity::Manufacturer, "42"),
            &patch(&[("description", json!("new"))]),
        )
        .expect("plan");
        let MappedUpdate::Changed(update) = plan else {
            panic!("expected a changed update");
        };
        assert_eq!(update.fields().collect::<Vec<_>>(), ["description"]);
        assert_eq!(update.external_id(), "42");
        assert_eq!(update.body(), json!({"description": "new"}));
    }

    #[test]
    fn site_keeps_its_closed_string_only_shape() {
        let (config, domain) = document(
            InventoryEntity::Site,
            &[
                ("name", true),
                ("status", true),
                ("description", true),
                ("latitude", true),
            ],
        );
        let site = identity(domain, InventoryEntity::Site, "42");
        let plan = plan_mapped_update(
            &config,
            &site,
            &patch(&[("status", json!("active")), ("description", json!(""))]),
        )
        .expect("site plan");
        let MappedUpdate::Changed(update) = plan else {
            panic!("expected changed");
        };
        assert_eq!(
            update.fields().collect::<Vec<_>>(),
            ["description", "status"]
        );
        let object_status = plan_mapped_update(
            &config,
            &site,
            &patch(&[("status", json!({"value": "active"}))]),
        )
        .expect_err("Site status is string-only in the write form");
        assert!(object_status.to_string().contains("unsupported_field"));
        let latitude = plan_mapped_update(&config, &site, &patch(&[("latitude", json!("1.0"))]))
            .expect_err("latitude is outside the closed Site update shape");
        assert!(latitude.to_string().contains("unsupported_field"));
    }

    #[test]
    fn tenant_admits_only_its_description() {
        let (config, domain) = document(
            InventoryEntity::Tenant,
            &[("description", true), ("name", true), ("comments", true)],
        );
        let tenant = identity(domain, InventoryEntity::Tenant, "42");
        let plan = plan_mapped_update(&config, &tenant, &patch(&[("description", json!("new"))]))
            .expect("description is the admitted Tenant field");
        let MappedUpdate::Changed(update) = plan else {
            panic!("expected a changed update");
        };
        assert_eq!(update.fields().collect::<Vec<_>>(), ["description"]);
        assert_eq!(update.external_id(), "42");
        assert_eq!(update.body(), json!({"description": "new"}));
        // A reversible mapping alone does not admit a field: the closed shape
        // is the second, independent decision.
        for field in ["name", "comments"] {
            let error = plan_mapped_update(&config, &tenant, &patch(&[(field, json!("changed"))]))
                .expect_err("only description is admitted for Tenant");
            assert!(
                error.to_string().contains("unsupported_field"),
                "{field}: {error}"
            );
        }
    }

    #[test]
    fn a_tenant_group_is_outside_the_closed_update_shape() {
        let (config, domain) = document(InventoryEntity::Tenant, &[("group", true)]);
        let error = plan_mapped_update(
            &config,
            &identity(domain, InventoryEntity::Tenant, "42"),
            &patch(&[("group", json!("7"))]),
        )
        .expect_err("the TenantGroup relation is not a writable scalar");
        assert!(error.to_string().contains("unsupported_field"));
    }

    #[test]
    fn a_foreign_source_kind_cannot_plan_a_netbox_update() {
        for entity in [
            InventoryEntity::Site,
            InventoryEntity::Manufacturer,
            InventoryEntity::Tenant,
        ] {
            let (config, domain) = document(entity, &[("description", true)]);
            let foreign = InventoryIdentity::new(
                domain,
                SourceEntity::new("pve.qemu-vms").expect("foreign source"),
                entity,
                "42".into(),
            );
            let error = plan_mapped_update(
                &config,
                &foreign,
                &patch(&[("description", json!("renamed"))]),
            )
            .expect_err("a foreign source kind must not reach the sender");
            assert!(
                error.to_string().contains("source_kind"),
                "{entity:?}: unexpected refusal: {error}"
            );
            plan_mapped_update(
                &config,
                &identity(domain, entity, "42"),
                &patch(&[("description", json!("renamed"))]),
            )
            .expect("the NetBox source kind still plans");
        }
    }

    #[test]
    fn empty_patch_is_unchanged() {
        let (config, domain) = document(InventoryEntity::Manufacturer, &[("description", true)]);
        assert_eq!(
            plan_mapped_update(
                &config,
                &identity(domain, InventoryEntity::Manufacturer, "42"),
                &BTreeMap::new()
            )
            .expect("unchanged"),
            MappedUpdate::Unchanged
        );
    }

    #[test]
    fn a_forward_only_field_cannot_be_reversed() {
        let (config, domain) = document(
            InventoryEntity::Manufacturer,
            &[("name", true), ("tags", false)],
        );
        let error = plan_mapped_update(
            &config,
            &identity(domain, InventoryEntity::Manufacturer, "42"),
            &patch(&[("tags", json!([1]))]),
        )
        .expect_err("tags are forward-only");
        assert!(error.to_string().contains("not_reversible"));
    }

    #[test]
    fn only_the_exact_stored_remote_id_is_a_write_identity() {
        let (config, domain) = document(InventoryEntity::Manufacturer, &[("description", true)]);
        for external_id in ["", "0", "0042", "-1", "4 2", "42/../1"] {
            let error = plan_mapped_update(
                &config,
                &identity(domain, InventoryEntity::Manufacturer, external_id),
                &patch(&[("description", json!("new"))]),
            )
            .expect_err("identity must be the exact stored decimal");
            assert!(
                error.to_string().contains("remote_id"),
                "{external_id}: {error}"
            );
        }
        let plan = plan_mapped_update(
            &config,
            &identity(domain, InventoryEntity::Manufacturer, "42"),
            &patch(&[("description", json!("new"))]),
        )
        .expect("exact id");
        let MappedUpdate::Changed(update) = plan else {
            panic!("expected changed");
        };
        assert_eq!(update.external_id(), "42");
    }

    #[test]
    fn a_pull_only_or_foreign_domain_mapping_is_refused() {
        let (mut config, domain) =
            document(InventoryEntity::Manufacturer, &[("description", true)]);
        config.direction = MappingDirection::Pull;
        let error = plan_mapped_update(
            &config,
            &identity(domain, InventoryEntity::Manufacturer, "42"),
            &patch(&[("description", json!("new"))]),
        )
        .expect_err("pull mapping cannot write remote");
        assert!(error.to_string().contains("mapping_scope"));

        let (config, domain) = document(InventoryEntity::Manufacturer, &[("description", true)]);
        let error = plan_mapped_update(
            &config,
            &identity(Uuid::now_v7(), InventoryEntity::Manufacturer, "42"),
            &patch(&[("description", json!("new"))]),
        )
        .expect_err("foreign domain cannot use this mapping");
        assert!(error.to_string().contains("mapping_scope"));
    }

    #[test]
    fn a_non_scalar_value_is_refused() {
        let (config, domain) = document(InventoryEntity::Manufacturer, &[("description", true)]);
        let error = plan_mapped_update(
            &config,
            &identity(domain, InventoryEntity::Manufacturer, "42"),
            &patch(&[("description", json!({"value": "x"}))]),
        )
        .expect_err("choice objects are not a write form here");
        assert!(error.to_string().contains("unsupported_field"));
    }

    #[test]
    fn only_a_captured_validator_becomes_a_conditional_write() {
        let raw = reqwest::header::HeaderValue::from_static("W/\"manufacturer-7-v1\"");
        let validator = NetboxValidator::from_header(&raw).expect("validator");
        let precondition = conditional_precondition(Ok(&validator)).expect("conditional");
        assert!(matches!(precondition, NetboxPrecondition::IfMatch(_)));

        for refusal in [
            NetboxPreconditionRefusal::Missing,
            NetboxPreconditionRefusal::Wildcard,
            NetboxPreconditionRefusal::Malformed,
        ] {
            let error = conditional_precondition(Err(refusal)).expect_err("refused");
            assert!(
                error.to_string().contains(refusal.code()),
                "{refusal:?}: {error}"
            );
        }
    }

    #[test]
    fn another_entity_is_not_admitted() {
        let (mut config, domain) =
            document(InventoryEntity::Manufacturer, &[("description", true)]);
        config.entity_mappings[0].source_entity = InventoryEntity::DeviceType.source_key().into();
        config.entity_mappings[0].target_entity = InventoryEntity::DeviceType.target_key();
        let error = plan_mapped_update(
            &config,
            &identity(domain, InventoryEntity::DeviceType, "42"),
            &patch(&[("description", json!("new"))]),
        )
        .expect_err("this owner is Site, Manufacturer and Tenant only");
        assert!(error.to_string().contains("unsupported_entity"));
    }
}
