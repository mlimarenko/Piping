//! Static Proxmox source catalogue (PIP-477).
//!
//! This is a declaration only. Building the catalogue does not read `/nodes` or
//! `/cluster/resources`, does not resolve the provider token and does not
//! materialize rows. Observed access belongs to the PIP-478 connection check;
//! the live row list is a separate bounded read that must mark an ACL-filtered
//! or empty 200 as partial/unknown, never complete.
//!
//! The fields are the source contract consumed by the author transform preview,
//! not the normalized observation fixture. `external_id` is the opaque source
//! identity and the source kind is the resource entity, so the two never share
//! one spelling. Configured and observed values have distinct fields: a missing
//! optional field is absent, never an explicit null and never a clear.
//!
//! `pve.qemu-vms` and `pve.lxc-containers` are the existing selector fixture
//! keys (`inventory_selection/tests.rs`). `pve.nodes` is the plural PVE
//! `/nodes` collection; no singular or provider alias is declared.

use std::collections::BTreeSet;

use crate::domain::SourceEntity;
use crate::domain::source_catalogue::{
    RelationCardinality, ScalarType, SourceCatalogue, SourceCoverage, SourceFieldConstraints,
    SourceFieldSchema, SourceOperation, SourceResourceSchema, SourceValueSchema,
};
use piping_inventory_domain::errors::AppError;

/// QEMU guests exposed by `/cluster/resources?type=vm`.
pub(crate) const PVE_QEMU_VMS: &str = "pve.qemu-vms";
/// LXC containers exposed by `/cluster/resources?type=vm`.
pub(crate) const PVE_LXC_CONTAINERS: &str = "pve.lxc-containers";
/// Cluster nodes exposed by `/nodes`.
pub(crate) const PVE_NODES: &str = "pve.nodes";

/// Supported operator sample models. The catalogue owns this list; the
/// `sample-record` route and the reader both consult it instead of keeping a
/// second spelling of the same models.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ProxmoxSampleKind {
    Nodes,
    Qemu,
    Lxc,
}

pub fn proxmox_sample_kind(model: &SourceEntity) -> Option<ProxmoxSampleKind> {
    match model.as_str() {
        PVE_NODES => Some(ProxmoxSampleKind::Nodes),
        PVE_QEMU_VMS => Some(ProxmoxSampleKind::Qemu),
        PVE_LXC_CONTAINERS => Some(ProxmoxSampleKind::Lxc),
        _ => None,
    }
}

/// Declare the verified standalone PVE 9.1.1 resource kinds.
///
/// Coverage stays `Unknown`: this call has not observed a collection. Only a
/// live, scoped read may narrow it, and an ACL-filtered page stays partial.
pub fn proxmox_source_catalogue() -> Result<SourceCatalogue, AppError> {
    let node = SourceEntity::new(PVE_NODES)?;
    Ok(SourceCatalogue {
        resources: vec![
            resource(PVE_NODES, node_fields())?,
            resource(PVE_QEMU_VMS, vm_fields(&node, true))?,
            resource(PVE_LXC_CONTAINERS, vm_fields(&node, false))?,
        ],
        coverage: SourceCoverage::Unknown,
    })
}

fn resource(
    entity: &str,
    fields: Vec<SourceFieldSchema>,
) -> Result<SourceResourceSchema, AppError> {
    let operations = if entity == PVE_QEMU_VMS {
        // One declaration owner: the neutral QEMU adapter implements exact
        // read-one and one bounded list page. Nodes/LXC remain undeclared.
        BTreeSet::from([SourceOperation::ReadOne, SourceOperation::ReadPage])
    } else {
        BTreeSet::new()
    };
    Ok(SourceResourceSchema {
        entity: SourceEntity::new(entity)?,
        operations,
        unmapped_operations: BTreeSet::new(),
        fields,
        event_model: None,
    })
}

fn node_fields() -> Vec<SourceFieldSchema> {
    vec![
        scalar(
            "external_id",
            ScalarType::Text,
            true,
            None,
            "Opaque node name used as the source record id; the source kind is the resource entity.",
        ),
        scalar(
            "status",
            ScalarType::Text,
            true,
            None,
            "Node status; present even when the token cannot read node statistics.",
        ),
        optional(
            "capacity_cpu_cores",
            ScalarType::Integer,
            Some("cores"),
            "Node CPU capacity; absent when the token lacks Sys.Audit, never zero.",
        ),
        optional(
            "capacity_memory_bytes",
            ScalarType::Integer,
            Some("bytes"),
            "Node memory capacity; absent when the token lacks Sys.Audit, never zero.",
        ),
        optional(
            "capacity_disk_bytes",
            ScalarType::Integer,
            Some("bytes"),
            "Node disk capacity; absent when the token lacks Sys.Audit, never zero.",
        ),
        optional(
            "observed_cpu_ratio",
            ScalarType::Number,
            Some("ratio"),
            "Observed CPU load as a fraction; absent when not observed, never zero.",
        ),
        optional(
            "observed_mem_bytes",
            ScalarType::Integer,
            Some("bytes"),
            "Observed memory use; absent when not observed, never zero.",
        ),
        optional(
            "observed_disk_bytes",
            ScalarType::Integer,
            Some("bytes"),
            "Observed disk use; absent when not observed, never zero.",
        ),
        optional(
            "observed_uptime_s",
            ScalarType::Integer,
            Some("s"),
            "Observed uptime in seconds; absent when not observed, never zero.",
        ),
    ]
}

fn vm_fields(node: &SourceEntity, qemu: bool) -> Vec<SourceFieldSchema> {
    let mut fields = vec![
        scalar(
            "external_id",
            ScalarType::Text,
            true,
            None,
            "Opaque PVE guest id (the vmid value as text); the source kind is the resource entity, never a prefix.",
        ),
        scalar(
            "name",
            ScalarType::Text,
            true,
            None,
            "Configured guest name; an LXC detail read maps hostname here.",
        ),
        SourceFieldSchema {
            name: "node".to_owned(),
            value: SourceValueSchema::Relation {
                target: node.clone(),
                cardinality: RelationCardinality::One,
            },
            required: true,
            nullable: false,
            read_only: true,
            constraints: SourceFieldConstraints::default(),
            unit: None,
            description: "Placement node; a typed reference, never a Device match by name."
                .to_owned(),
        },
        optional(
            "status",
            ScalarType::Text,
            None,
            "Observed runtime status; absent when the read did not provide it, never a null clear.",
        ),
        optional(
            "pool",
            ScalarType::Text,
            None,
            "Pool name from /cluster/resources for this guest; absent when the guest has no pool or the token lacks Pool.Audit, never an invented empty pool.",
        ),
        SourceFieldSchema {
            name: "tags".to_owned(),
            value: SourceValueSchema::Array {
                items: Some(Box::new(SourceValueSchema::Scalar {
                    scalar: ScalarType::Text,
                })),
            },
            required: false,
            nullable: false,
            read_only: true,
            constraints: SourceFieldConstraints::default(),
            unit: None,
            description: "Guest tags from the guest config, normalized from the server's semicolon/comma/whitespace-separated string; a known empty string is an empty membership, while an absent key is unknown, never an empty list.".to_owned(),
        },
        optional(
            "configured_memory_mib",
            ScalarType::Integer,
            Some("MiB"),
            "Configured memory from the detail config memory; absent when the detail read did not provide it, never zero.",
        ),
        optional(
            "configured_vcpus",
            ScalarType::Integer,
            Some("cores"),
            "Configured vCPU only when the full config confirms it (LXC cores; QEMU sockets*cores with no vcpus hotplug override). Never taken from the list maxcpu; absent when unconfirmed, never zero.",
        ),
        optional(
            "observed_mem_bytes",
            ScalarType::Integer,
            Some("bytes"),
            "Observed memory use; absent when the read did not provide it, never zero.",
        ),
        optional(
            "observed_cpu_ratio",
            ScalarType::Number,
            Some("ratio"),
            "Observed CPU load as a fraction; absent when the read did not provide it, never zero.",
        ),
        optional(
            "observed_uptime_s",
            ScalarType::Integer,
            Some("s"),
            "Observed uptime in seconds; absent when the read did not provide it, never zero.",
        ),
        optional(
            "template",
            ScalarType::Boolean,
            None,
            "Template flag; absent when the read did not provide it, never a null clear.",
        ),
        optional(
            "configured_cores",
            ScalarType::Integer,
            Some("cores"),
            "Detail config cores; absent when the detail read did not provide it, never a null clear.",
        ),
        optional(
            "configured_ostype",
            ScalarType::Text,
            None,
            "Detail config ostype; absent when the detail read did not provide it, never a null clear.",
        ),
    ];
    if qemu {
        fields.push(optional(
            "configured_sockets",
            ScalarType::Integer,
            Some("sockets"),
            "QEMU detail config sockets; absent when the detail read did not provide it, never a null clear.",
        ));
        fields.push(optional(
            "observed_qmp_status",
            ScalarType::Text,
            None,
            "QEMU observed QMP status; absent when the status read did not provide it, never a null clear.",
        ));
    } else {
        fields.push(optional(
            "configured_swap_mib",
            ScalarType::Integer,
            Some("MiB"),
            "LXC detail config swap; absent when the detail read did not provide it, never a null clear.",
        ));
        fields.push(optional(
            "configured_arch",
            ScalarType::Text,
            None,
            "LXC detail config architecture; absent when the detail read did not provide it, never a null clear.",
        ));
        fields.push(optional(
            "configured_hostname",
            ScalarType::Text,
            None,
            "LXC detail config hostname; absent when the detail read did not provide it, never a null clear.",
        ));
        fields.push(optional(
            "configured_unprivileged",
            ScalarType::Boolean,
            None,
            "LXC detail config unprivileged flag; absent when the detail read did not provide it, never a null clear.",
        ));
    }
    fields
}

fn scalar(
    name: &str,
    value_type: ScalarType,
    required: bool,
    unit: Option<&str>,
    description: &str,
) -> SourceFieldSchema {
    SourceFieldSchema {
        name: name.to_owned(),
        value: SourceValueSchema::Scalar { scalar: value_type },
        required,
        // Optional fields are absent, not explicit null: a null would be a
        // clear signal the source did not observe.
        nullable: false,
        read_only: true,
        constraints: SourceFieldConstraints::default(),
        unit: unit.map(str::to_owned),
        description: description.to_owned(),
    }
}

fn optional(
    name: &str,
    value_type: ScalarType,
    unit: Option<&str>,
    description: &str,
) -> SourceFieldSchema {
    scalar(name, value_type, false, unit, description)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{AccessGrant, CapabilityGrant, piping_policy_grant};

    #[test]
    fn declares_only_the_canonical_pve_kinds_without_effective_read() {
        let catalogue = proxmox_source_catalogue().expect("catalogue");
        let keys: Vec<&str> = catalogue
            .resources
            .iter()
            .map(|resource| resource.entity.as_str())
            .collect();
        assert_eq!(keys, vec![PVE_NODES, PVE_QEMU_VMS, PVE_LXC_CONTAINERS]);
        assert_eq!(catalogue.coverage, SourceCoverage::Unknown);
        assert!(!catalogue.absence_is_authoritative());
        for resource in &catalogue.resources {
            if resource.entity.as_str() == PVE_QEMU_VMS {
                assert_eq!(
                    resource.operations,
                    BTreeSet::from([SourceOperation::ReadOne, SourceOperation::ReadPage])
                );
            } else {
                assert!(
                    resource.operations.is_empty(),
                    "{} must not declare a reader that does not exist",
                    resource.entity
                );
            }
            assert!(resource.unmapped_operations.is_empty());
            assert!(resource.event_model.is_none());
        }
    }

    #[test]
    fn vm_declares_verified_pool_and_tags_contract() {
        let catalogue = proxmox_source_catalogue().expect("catalogue");
        for key in [PVE_QEMU_VMS, PVE_LXC_CONTAINERS] {
            let resource = catalogue
                .resources
                .iter()
                .find(|resource| resource.entity.as_str() == key)
                .expect("vm resource");
            let pool = resource.field("pool").expect("pool field");
            assert!(!pool.required, "{key}.pool optional");
            assert!(!pool.nullable, "{key}.pool rejects null");
            assert!(pool.read_only, "{key}.pool read-only");
            assert!(
                matches!(
                    pool.value,
                    SourceValueSchema::Scalar {
                        scalar: ScalarType::Text
                    }
                ),
                "{key}.pool must stay a typed string, not a relation"
            );
            let tags = resource.field("tags").expect("tags field");
            assert!(!tags.required, "{key}.tags optional");
            assert!(!tags.nullable, "{key}.tags rejects null");
            assert!(tags.read_only, "{key}.tags read-only");
            match &tags.value {
                SourceValueSchema::Array { items: Some(items) } => assert!(
                    matches!(
                        items.as_ref(),
                        SourceValueSchema::Scalar {
                            scalar: ScalarType::Text
                        }
                    ),
                    "{key}.tags items must be text"
                ),
                _ => panic!("{key}.tags must be a membership array"),
            }
        }
    }

    #[test]
    fn declares_the_author_contract_with_configured_and_observed_split() {
        let catalogue = proxmox_source_catalogue().expect("catalogue");
        for key in [PVE_QEMU_VMS, PVE_LXC_CONTAINERS] {
            let resource = catalogue
                .resources
                .iter()
                .find(|resource| resource.entity.as_str() == key)
                .expect("vm resource");
            for name in ["external_id", "name"] {
                let field = resource.field(name).expect("required field");
                assert!(field.required, "{key}.{name} required");
                assert!(!field.nullable, "{key}.{name} rejects null");
                assert!(field.read_only, "{key}.{name} read-only");
            }
            for (name, unit) in [
                ("configured_memory_mib", "MiB"),
                ("configured_vcpus", "cores"),
                ("observed_mem_bytes", "bytes"),
                ("observed_cpu_ratio", "ratio"),
                ("observed_uptime_s", "s"),
            ] {
                let field = resource.field(name).expect("declared field");
                assert_eq!(field.unit.as_deref(), Some(unit), "{key}.{name} unit");
                assert!(!field.required, "{key}.{name} optional");
                assert!(!field.nullable, "{key}.{name} rejects null");
                assert!(field.read_only, "{key}.{name} read-only");
            }
            assert_eq!(
                resource.field("node").expect("node").value,
                SourceValueSchema::Relation {
                    target: SourceEntity::new(PVE_NODES).expect("node entity"),
                    cardinality: RelationCardinality::One,
                }
            );
        }
        let node = catalogue
            .resources
            .iter()
            .find(|resource| resource.entity.as_str() == PVE_NODES)
            .expect("node resource");
        for name in ["external_id", "status"] {
            assert!(node.field(name).expect("required node field").required);
        }
        for (name, unit) in [
            ("capacity_cpu_cores", Some("cores")),
            ("capacity_memory_bytes", Some("bytes")),
            ("capacity_disk_bytes", Some("bytes")),
            ("observed_cpu_ratio", Some("ratio")),
            ("observed_mem_bytes", Some("bytes")),
            ("observed_disk_bytes", Some("bytes")),
            ("observed_uptime_s", Some("s")),
        ] {
            let field = node.field(name).expect("node statistic");
            assert_eq!(field.unit.as_deref(), unit, "pve.nodes.{name} unit");
            assert!(!field.required, "pve.nodes.{name} optional");
        }
    }

    #[test]
    fn optional_fields_are_absent_not_null_and_agent_is_not_declared() {
        let catalogue = proxmox_source_catalogue().expect("catalogue");
        for resource in &catalogue.resources {
            for forbidden in [
                "agent",
                "guest_agent",
                "ip",
                "ip_addresses",
                "rootfs",
                "net0",
                "vmgenid",
                "smbios1",
                "digest",
                "sshkeys",
                "cipassword",
            ] {
                assert!(
                    resource.field(forbidden).is_none(),
                    "{} must not declare {forbidden}",
                    resource.entity
                );
            }
        }
        let qemu = catalogue
            .resources
            .iter()
            .find(|resource| resource.entity.as_str() == PVE_QEMU_VMS)
            .expect("qemu");
        for optional in [
            "status",
            "configured_memory_mib",
            "configured_vcpus",
            "observed_mem_bytes",
            "observed_cpu_ratio",
            "observed_uptime_s",
            "template",
            "configured_cores",
            "configured_sockets",
            "configured_ostype",
        ] {
            let field = qemu.field(optional).expect("optional field");
            assert!(!field.required, "{optional} must be optional");
            assert!(!field.nullable, "{optional} must reject explicit null");
        }
        let node = catalogue
            .resources
            .iter()
            .find(|resource| resource.entity.as_str() == PVE_NODES)
            .expect("node");
        for optional in [
            "capacity_cpu_cores",
            "capacity_memory_bytes",
            "capacity_disk_bytes",
            "observed_cpu_ratio",
            "observed_mem_bytes",
            "observed_disk_bytes",
            "observed_uptime_s",
        ] {
            let field = node.field(optional).expect("optional node statistic");
            assert!(!field.required, "{optional} must be optional");
            assert!(!field.nullable, "{optional} must reject explicit null");
        }
    }

    #[test]
    fn declared_reads_without_credential_evidence_are_not_effective() {
        let catalogue = proxmox_source_catalogue().expect("catalogue");
        // The catalogue declares the adapter's QEMU operations, but a token
        // string or declaration is not credential evidence.
        let credential = CapabilityGrant::unknown();
        let policy = piping_policy_grant(&catalogue.resources);
        for resource in &catalogue.resources {
            let rule = CapabilityGrant::new(
                AccessGrant::known(resource.operations.clone()),
                AccessGrant::known(resource.fields.iter().map(|field| field.name.clone())),
            );
            let result = resource.effective_capability(&credential, &rule, &policy);
            assert!(
                result.is_err(),
                "{} must not resolve effective read without credential evidence",
                resource.entity
            );
        }
    }

    #[test]
    fn sample_models_are_owned_by_the_catalogue() {
        for (key, kind) in [
            (PVE_NODES, ProxmoxSampleKind::Nodes),
            (PVE_QEMU_VMS, ProxmoxSampleKind::Qemu),
            (PVE_LXC_CONTAINERS, ProxmoxSampleKind::Lxc),
        ] {
            let entity = SourceEntity::new(key).expect("entity");
            assert_eq!(proxmox_sample_kind(&entity), Some(kind));
        }
        let unsupported = SourceEntity::new("pve.clusters").expect("entity");
        assert_eq!(proxmox_sample_kind(&unsupported), None);
    }
}
