use super::{
    InventoryCommitAuthorisation, InventoryEntity, LocalInventoryCatalog, MappingConfigDocument,
    PlannedRow, bound_preview, template_validation, with_sync_binding_scope,
};
use crate::domain::inventory_sync::{BoundVmReadPin, PveSourceRevision, SourceIdentity};
use crate::domain::{SYNC_PROVIDER_CONSUMER_TYPE, SYNC_PROVIDER_FIELD_KEY_API_TOKEN};
use crate::infrastructure::persistence::SqlxMappingConfigurationRepository;
use piping_inventory_domain::access_control::domain::Action;
use piping_inventory_domain::errors::AppError;
use piping_inventory_domain::secrets::infrastructure::{
    SecretRepository, persistence::SqlxSecretRepository,
};
use serde_json::Value;
use sqlx::{Postgres, Transaction};
use uuid::Uuid;

impl LocalInventoryCatalog {
    pub(super) async fn lock_pve_revision(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        revision: &PveSourceRevision,
    ) -> Result<(), AppError> {
        let transport = sqlx::query_scalar::<_, Uuid>(
            "SELECT id FROM sync_provider WHERE id=$1 AND domain_id=$2 AND provider_type='proxmox' \
             AND is_enabled AND config=$3 FOR SHARE",
        )
        .bind(revision.provider_id)
        .bind(revision.domain_id)
        .bind(&revision.config)
        .fetch_optional(&mut **tx)
        .await?;
        if transport.is_none() {
            return Err(AppError::Conflict("sync.bound_read:source_changed".into()));
        }
        SqlxSecretRepository::new(self.pool.clone())
            .revalidate_consumer_credential(
                tx,
                SYNC_PROVIDER_CONSUMER_TYPE,
                revision.provider_id,
                SYNC_PROVIDER_FIELD_KEY_API_TOKEN,
                revision.credential.secret_id,
                &revision.credential.revision,
            )
            .await
            .map_err(|error| match error {
                AppError::Validation(_) => {
                    AppError::Conflict("sync.bound_read:credential_changed".into())
                }
                other => other,
            })
    }

    pub(super) async fn capture_bound_vm(
        &self,
        revision: &PveSourceRevision,
        document: &MappingConfigDocument,
        external_id: &str,
        authorisation: &dyn InventoryCommitAuthorisation,
    ) -> Result<BoundVmReadPin, AppError> {
        let mut tx = self.pool.begin().await?;
        authorisation
            .ensure_bound_source(revision.provider_id, revision.domain_id)
            .await?;
        self.lock_pve_revision(&mut tx, revision).await?;
        let mapping =
            SqlxMappingConfigurationRepository::lock_document(&mut tx, document.reference)
                .await?
                .ok_or_else(|| AppError::Conflict("sync.selection_mapping_missing".into()))?;
        let rule = bound_preview::validate_rule(&mapping)?;
        let mapping_digest = mapping.content_digest();
        if mapping.source_provider_id != revision.provider_id
            || mapping.source_domain_id != revision.domain_id
            || mapping_digest != document.content_digest()
            || rule.flavor != bound_preview::BoundPreviewSource::Proxmox
            || rule.selected_id.as_deref() != Some(external_id)
        {
            return Err(AppError::Conflict("sync.bound_read:mapping_changed".into()));
        }
        let identity = SourceIdentity::new(revision.domain_id, rule.source, external_id)?;
        let (local_id, binding_xmin, native_xmin) = locked_vm(&mut tx, &identity, authorisation)
            .await?
            .ok_or_else(|| AppError::Forbidden("Bound VM access not authorised".into()))?;
        // No local row or policy lock crosses the remote GET.
        tx.rollback().await?;
        Ok(BoundVmReadPin {
            revision: revision.clone(),
            mapping: mapping.reference,
            mapping_digest,
            identity,
            local_id,
            binding_xmin,
            native_xmin,
        })
    }
}

async fn locked_vm(
    tx: &mut Transaction<'_, Postgres>,
    identity: &SourceIdentity,
    authorisation: &dyn InventoryCommitAuthorisation,
) -> Result<Option<(Uuid, String, String)>, AppError> {
    let vm = InventoryEntity::VirtualMachine;
    let row: Option<(Uuid, String, String, Value)> = sqlx::query_as(
        "SELECT v.id, b.xmin::text, v.xmin::text, to_jsonb(v) FROM sync_inventory_binding b \
         JOIN virtualization_virtualmachine v ON v.id=b.local_id \
         WHERE b.domain_id=$1 AND b.source_entity=$2 AND b.external_id=$3 AND b.target_entity=$4 \
         FOR UPDATE OF v, b",
    )
    .bind(identity.source_domain_id)
    .bind(identity.entity.as_str())
    .bind(&identity.external_id)
    .bind(vm.target_key())
    .fetch_optional(&mut **tx)
    .await?;
    let Some((id, binding_xmin, native_xmin, record)) = row else {
        return Ok(None);
    };
    let attributes = with_sync_binding_scope(
        tx,
        vm,
        id,
        identity.source_domain_id,
        template_validation::mutation_policy_attributes(vm, &record)?,
    )
    .await?;
    authorisation
        .ensure_mutation_access(Action::Update, id, attributes)
        .await?;
    Ok(Some((id, binding_xmin, native_xmin)))
}

impl BoundVmReadPin {
    pub(super) async fn check_target(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        planned: &[PlannedRow],
        included: u64,
        authorisation: &dyn InventoryCommitAuthorisation,
    ) -> Result<(), AppError> {
        let expected = match planned {
            [] => included == 0,
            [row] => {
                included == 1
                    && row.local_id == self.local_id
                    && row.entity == InventoryEntity::VirtualMachine
                    && row.source_entity == self.identity.entity.as_str()
                    && row.external_id == self.identity.external_id
            }
            _ => false,
        };
        if !expected
            || !locked_vm(tx, &self.identity, authorisation)
                .await?
                .is_some_and(|(id, binding, native)| {
                    id == self.local_id
                        && binding == self.binding_xmin
                        && native == self.native_xmin
                })
        {
            return Err(AppError::Conflict("sync.bound_read:target_changed".into()));
        }
        Ok(())
    }
}
