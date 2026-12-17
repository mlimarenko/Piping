//! Neutral read source for explicitly selected PVE QEMU guests.
//!
//! The source is read-only and neutral: one exact `read_one` uses the bounded
//! list plus at most that guest's config; `fetch_page` is one bounded list only,
//! with distinct VMIDs and no config fan-out. A page is not a census: the source
//! reports no provider census identity, so an empty or ACL-filtered response
//! cannot authorize absence.

use std::collections::BTreeSet;

use serde_json::Value;
use uuid::Uuid;

use crate::domain::absence::SourceCredentialRevision;
use crate::domain::inventory_sync::{PveSourceRevision, SourcePullMode};
use crate::domain::{
    CapabilityGrant, InventorySource, Provider, ProviderType, SourceCatalogue, SourceEntity,
    SourceIdentity, SourcePage, SourceReadOneRequest, SourceRecord,
};
use piping_inventory_domain::errors::AppError;
use piping_inventory_domain::secrets::domain::ResolvedCredential;

use super::proxmox_sample::{proxmox_qemu_page, proxmox_sample_record_by_id};
use super::proxmox_source_catalogue::{PVE_QEMU_VMS, proxmox_source_catalogue};

/// Read-only source over the configured PVE connection.
///
/// The token is held only in memory for the request lifetime. Nothing in this
/// adapter writes, imports, activates a provider or starts a worker.
pub struct ProxmoxInventorySource {
    domain_id: Uuid,
    config: crate::domain::ProxmoxProviderConfig,
    credential: ResolvedCredential,
    /// Present only for an addressed runner built from a provider row and
    /// credential. The preview constructor leaves it absent.
    bound_revision: Option<PveSourceRevision>,
}

impl ProxmoxInventorySource {
    pub fn new(
        domain_id: Uuid,
        config: crate::domain::ProxmoxProviderConfig,
        credential: ResolvedCredential,
    ) -> Self {
        Self {
            domain_id,
            config,
            credential,
            bound_revision: None,
        }
    }

    /// Addressed ExistingOnly runner. The revision and the client are built from
    /// the same provider row and resolved credential; no caller can supply a
    /// revision that does not belong to this adapter's bytes.
    pub fn new_bound_vm(
        provider: &Provider,
        credential: ResolvedCredential,
    ) -> Result<Self, AppError> {
        if provider.provider_type != ProviderType::Proxmox {
            return Err(AppError::Validation(
                "proxmox_source:wrong_provider_type".to_string(),
            ));
        }
        if !provider.is_enabled {
            return Err(AppError::Conflict(
                "sync.source_disabled: a disabled Proxmox source cannot run a pull".to_string(),
            ));
        }
        let revision = PveSourceRevision {
            provider_id: provider.id,
            domain_id: provider.domain_id,
            config: provider.config.clone(),
            credential: SourceCredentialRevision {
                secret_id: credential.secret_id(),
                revision: credential.revision().to_string(),
            },
        };
        let config = crate::domain::parse_proxmox_provider_config(&provider.config)
            .map_err(AppError::Validation)?;
        Ok(Self {
            domain_id: provider.domain_id,
            config,
            credential,
            bound_revision: Some(revision),
        })
    }

    fn ensure_entity(&self, entity: &SourceEntity) -> Result<(), AppError> {
        if entity.as_str() == PVE_QEMU_VMS {
            Ok(())
        } else {
            Err(AppError::Validation(
                "proxmox_source:unsupported_entity".to_string(),
            ))
        }
    }
}

/// One canonical VMID identity. `001` and `1` address the same guest.
fn canonical_vmid(raw: &str) -> Result<u64, AppError> {
    let vmid = raw
        .parse::<u64>()
        .map_err(|_| AppError::Validation("proxmox_source:invalid_vmid".to_string()))?;
    if vmid == 0 || raw != vmid.to_string() {
        return Err(AppError::Validation(
            "proxmox_source:invalid_vmid".to_string(),
        ));
    }
    Ok(vmid)
}

fn requested_projection(
    value: &Value,
    requested: &BTreeSet<String>,
) -> Result<serde_json::Map<String, Value>, AppError> {
    let mut fields = value
        .as_object()
        .cloned()
        .ok_or_else(|| AppError::External("proxmox_source:response_encoding".to_string()))?;
    // The opaque id is identity metadata, not a mapped data field.
    fields.remove("external_id");
    fields.retain(|key, _| requested.contains(key));
    Ok(fields)
}

impl crate::domain::inventory_sync::inventory_source_seal::Sealed for ProxmoxInventorySource {}

impl InventorySource for ProxmoxInventorySource {
    fn pull_mode(&self) -> SourcePullMode<'_> {
        match &self.bound_revision {
            Some(revision) => SourcePullMode::BoundVm(revision),
            None => SourcePullMode::PreviewOnly,
        }
    }

    fn supported_entities(&self) -> Vec<SourceEntity> {
        vec![SourceEntity::new(PVE_QEMU_VMS).expect("static PVE QEMU entity")]
    }

    fn catalogue(&self) -> Result<SourceCatalogue, AppError> {
        // The public PVE catalogue is the single owner of declared operations.
        proxmox_source_catalogue()
    }

    fn credential_grant(&self) -> CapabilityGrant {
        // The connection check observed the scoped Sys.Audit/VM.Audit grants and
        // the catalogue declares exactly the bounded QEMU read operations and
        // fields. The grant is still read-only and carries no census authority.
        let fields = proxmox_source_catalogue()
            .ok()
            .and_then(|catalogue| {
                catalogue
                    .resources
                    .into_iter()
                    .find(|resource| resource.entity.as_str() == PVE_QEMU_VMS)
                    .map(|resource| {
                        resource
                            .fields
                            .into_iter()
                            .map(|field| field.name)
                            .collect::<Vec<_>>()
                    })
            })
            .unwrap_or_default();
        CapabilityGrant::new(
            crate::domain::source_catalogue::AccessGrant::known([
                crate::domain::SourceOperation::ReadOne,
                crate::domain::SourceOperation::ReadPage,
            ]),
            crate::domain::source_catalogue::AccessGrant::known(fields),
        )
    }

    fn read_one(
        &self,
        request: &SourceReadOneRequest,
    ) -> impl Future<Output = Result<Option<SourceRecord>, AppError>> + Send {
        async move {
            self.ensure_entity(&request.entity)?;
            if request.fields.is_empty() {
                return Err(AppError::Validation(
                    "proxmox_source:fields_required".to_string(),
                ));
            }
            let vmid = canonical_vmid(request.id.as_str())?;
            let value = match proxmox_sample_record_by_id(
                &self.config,
                &self.credential.expose_value(),
                &request.entity,
                vmid,
            )
            .await
            {
                Ok(value) => value,
                Err(AppError::NotFound(_)) => return Ok(None),
                Err(error) => return Err(error),
            };
            let fields = requested_projection(&value, &request.fields)?;
            let identity =
                SourceIdentity::new(self.domain_id, request.entity.clone(), vmid.to_string())?;
            Ok(Some(SourceRecord::new(identity, fields)))
        }
    }

    fn source_provider_id(&self) -> Option<Uuid> {
        // No census identity: a bounded page or an ACL-filtered answer must
        // never seal completed coverage / absence authority.
        None
    }

    async fn fetch_page(
        &self,
        entity: &SourceEntity,
        cursor: Option<&str>,
    ) -> Result<SourcePage, AppError> {
        self.ensure_entity(entity)?;
        if cursor.is_some() {
            return Err(AppError::Validation(
                "proxmox_source:single_bounded_page".to_string(),
            ));
        }
        let values = proxmox_qemu_page(&self.config, &self.credential.expose_value()).await?;
        let mut records = Vec::with_capacity(values.len());
        for value in values {
            let fields = value.as_object().cloned().ok_or_else(|| {
                AppError::External("proxmox_source:response_encoding".to_string())
            })?;
            let mut fields = fields;
            let external_id = fields
                .get("external_id")
                .and_then(Value::as_str)
                .ok_or_else(|| {
                    AppError::External("proxmox_source:missing_external_id".to_string())
                })?
                .to_string();
            fields.remove("external_id");
            let identity = SourceIdentity::new(self.domain_id, entity.clone(), external_id)?;
            records.push(SourceRecord::new(identity, fields));
        }
        Ok(SourcePage {
            records,
            next_cursor: None,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::{
        AccessGrant, CapabilityGrant, ProxmoxProviderConfig, SourceOperation, SourceRecordId,
        piping_policy_grant,
    };
    use piping_inventory_domain::secrets::domain::ResolvedCredential;

    fn source() -> ProxmoxInventorySource {
        ProxmoxInventorySource::new(
            Uuid::from_u128(482),
            ProxmoxProviderConfig {
                base_url: "https://pve.invalid:8006".to_string(),
                token_identity: "root@pam!preview".to_string(),
                ssl_verify: None,
                preflight_node: None,
                preflight_vmid: None,
            },
            ResolvedCredential::new(
                Uuid::from_u128(482),
                "revision-1".to_string(),
                "one-time-token".to_string(),
            ),
        )
    }

    fn qemu() -> SourceEntity {
        SourceEntity::new(PVE_QEMU_VMS).expect("qemu entity")
    }

    #[test]
    fn catalogue_declares_reads_for_qemu_but_credential_stays_unknown() {
        let source = source();
        let catalogue = source.catalogue().expect("catalogue");
        let qemu = catalogue.resource(&qemu()).expect("qemu resource");
        assert!(qemu.operations.contains(&SourceOperation::ReadOne));
        assert!(qemu.operations.contains(&SourceOperation::ReadPage));
        for entity in ["pve.nodes", "pve.lxc-containers"] {
            let resource = catalogue
                .resource(&SourceEntity::new(entity).expect("entity"))
                .expect("declared resource");
            assert!(
                resource.operations.is_empty(),
                "{entity} must not gain reads"
            );
        }
        let grant = source.credential_grant();
        assert!(grant.operations.allowed().is_none());
        assert!(grant.fields.allowed().is_none());

        let rule = CapabilityGrant::new(
            AccessGrant::known(qemu.operations.clone()),
            AccessGrant::known(qemu.fields.iter().map(|field| field.name.clone())),
        );
        let policy = piping_policy_grant(&catalogue.resources);
        assert!(
            qemu.effective_capability(&grant, &rule, &policy).is_err(),
            "declared QEMU reads must not become effective without credential evidence"
        );
    }

    #[test]
    fn requested_projection_hides_id_and_unselected_fields() {
        let value = serde_json::json!({
            "external_id": "100",
            "name": "vm",
            "configured_memory_mib": 1024,
            "observed_cpu_ratio": 0.5,
            "net0": "virtio=AA:BB:CC:DD:EE:FF"
        });
        let requested = BTreeSet::from(["name".to_string(), "configured_memory_mib".to_string()]);
        let fields = requested_projection(&value, &requested).expect("projection");
        assert_eq!(fields.len(), 2);
        assert!(fields.contains_key("name"));
        assert!(fields.contains_key("configured_memory_mib"));
        assert!(!fields.contains_key("external_id"));
        assert!(!fields.contains_key("observed_cpu_ratio"));
        assert!(!fields.contains_key("net0"));
    }

    #[test]
    fn canonical_vmid_rejects_leading_zero_duplicate_identity() {
        assert_eq!(canonical_vmid("1").expect("one"), 1);
        assert!(canonical_vmid("001").is_err());
        assert!(canonical_vmid("0").is_err());
    }

    #[test]
    fn bounded_page_has_no_absence_authority() {
        let source = source();
        assert!(source.source_provider_id().is_none());
        assert!(
            !source
                .catalogue()
                .expect("catalogue")
                .absence_is_authoritative()
        );
    }

    #[tokio::test]
    async fn page_cursor_is_refused_before_any_http() {
        let error = source()
            .fetch_page(&qemu(), Some("1"))
            .await
            .expect_err("cursor must be refused");
        assert!(matches!(
            error,
            AppError::Validation(message) if message == "proxmox_source:single_bounded_page"
        ));
    }

    #[tokio::test]
    async fn read_one_rejects_other_entities_before_any_http() {
        let request = SourceReadOneRequest {
            entity: SourceEntity::new("pve.nodes").expect("node entity"),
            id: SourceRecordId::new("pve-solo").expect("id"),
            fields: BTreeSet::new(),
        };
        let error = source()
            .read_one(&request)
            .await
            .expect_err("entity must be refused");
        assert!(matches!(
            error,
            AppError::Validation(message) if message == "proxmox_source:unsupported_entity"
        ));
    }
}
