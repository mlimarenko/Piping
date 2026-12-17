//! Explicit link of one known source identity to one existing native row.
//!
//! A link is not matching: the request carries the exact external identity, the
//! exact native target and the immutable rule version that maps them. The
//! command re-reads every input, refuses a changed preview and writes the
//! binding, its receipt and its audit event in one transaction. `relink` is not
//! implemented by this slice.

use std::sync::Arc;

use chrono::Utc;
use futures_util::future::BoxFuture;
use redis::aio::ConnectionManager;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::{PgConnection, PgPool, Postgres, Row, Transaction};
use uuid::Uuid;

use super::commit_authorisation::{
    CommitPrincipal, PrincipalAuthority, PrincipalCommitAuthorisation,
};
use super::conflict_resolution::{LiveConflictService, StoredBinding};
use super::lock::DomainLease;
use crate::domain::inventory_export::digest;
use crate::domain::{
    InventoryBinding, InventoryCommitAuthorisation, InventoryEntity, InventoryIdentity,
    MappingConfigDocument, MappingConfigurationStatus, MappingRef, MappingTarget, Provider,
    ProviderType, SourceEntity, SourceRecord,
};
use crate::infrastructure::persistence::SqlxProviderRepository;
use crate::infrastructure::persistence::local_inventory_target::{
    begin_domain_transaction, bound_object_attributes, lock_binding_set, write_binding,
};
use crate::infrastructure::persistence::repositories::mapping_configuration_repository::SqlxMappingConfigurationRepository;
use piping_inventory_domain::access_control::domain::Action;
use piping_inventory_domain::audit::domain::AuditEvent;
use piping_inventory_domain::audit::infrastructure::persistence::insert_audit_event;
use piping_inventory_domain::errors::AppError;
use piping_inventory_domain::shared::request_context::RequestContext;

pub const LINK_OPERATION: &str = "link";
pub const RELINK_OPERATION: &str = "relink";
const LINK_TARGET_ENTITY: InventoryEntity = InventoryEntity::Site;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct LinkSourceIdentity {
    pub domain_id: Uuid,
    pub source_entity: String,
    pub external_id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct LinkTargetIdentity {
    pub object_type: String,
    pub object_id: Uuid,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, utoipa::ToSchema)]
pub struct LinkExpectedRevision {
    /// The immutable rule version (`mapping_configurations.version_id`).
    pub rule: i32,
    /// A link requires the absence of a binding; a present value is stale.
    pub binding: Option<i64>,
}

#[derive(Debug, Clone, Deserialize, utoipa::ToSchema)]
pub struct LinkCommandRequest {
    pub command_id: Uuid,
    pub operation: String,
    pub provider_id: Uuid,
    pub rule_ref: String,
    pub external: LinkSourceIdentity,
    pub target: LinkTargetIdentity,
    pub previous_target: Option<Value>,
    pub expected_revision: LinkExpectedRevision,
    pub expected_fingerprint: String,
    pub preview_token: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, utoipa::ToSchema)]
pub struct LinkReceipt {
    pub command_id: Uuid,
    pub operation: String,
    pub outcome: String,
    pub binding: StoredBinding,
    pub revision: LinkExpectedRevision,
    pub audit_id: Uuid,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct LinkCommandPreview {
    pub operation: String,
    pub provider_id: Uuid,
    pub rule_ref: String,
    pub external: LinkSourceIdentity,
    pub target: LinkTargetIdentity,
    pub previous_target: Option<Value>,
    pub expected_revision: LinkExpectedRevision,
    pub expected_fingerprint: String,
    pub preview_token: String,
}

/// Construct the exact read-only observation consumed by a link command.
pub fn prepare_link_preview(
    provider: &Provider,
    rule: &MappingConfigDocument,
    source: &SourceRecord,
    target: LinkTargetIdentity,
    attributes: &Value,
    native_revision: &str,
    actor_id: Option<Uuid>,
) -> Result<LinkCommandPreview, AppError> {
    let external = LinkSourceIdentity {
        domain_id: provider.domain_id,
        source_entity: source.identity.entity.as_str().to_owned(),
        external_id: source.identity.external_id.clone(),
    };
    let rule_ref = rule.reference.to_wire();
    let expected_revision = LinkExpectedRevision {
        rule: rule.reference.version_id,
        binding: None,
    };
    let mut command = LinkCommandRequest {
        command_id: Uuid::nil(),
        operation: LINK_OPERATION.into(),
        provider_id: provider.id,
        rule_ref: rule_ref.clone(),
        external: external.clone(),
        target: target.clone(),
        previous_target: None,
        expected_revision: expected_revision.clone(),
        expected_fingerprint: String::new(),
        preview_token: String::new(),
    };
    validate_command(provider, rule, source, &command)?;
    command.expected_fingerprint = link_fingerprint(
        provider.id,
        provider.domain_id,
        &external,
        &target,
        &rule_ref,
        expected_revision.rule,
        &source_record_digest(source)?,
        attributes,
        native_revision,
    )?;
    let preview_token = link_preview_token(&command.expected_fingerprint, actor_id)?;
    Ok(LinkCommandPreview {
        operation: command.operation,
        provider_id: provider.id,
        rule_ref,
        external,
        target,
        previous_target: None,
        expected_revision,
        expected_fingerprint: command.expected_fingerprint,
        preview_token,
    })
}

/// The exact typed scope a link command authorizes under its transaction.
pub struct LinkScope<'a> {
    pub provider_id: Uuid,
    pub domain_id: Uuid,
    pub source_entity: &'a str,
    pub external_id: &'a str,
    pub target_entity: &'a str,
    pub local_id: Uuid,
    pub attributes: &'a Value,
}

/// The single access boundary a link repeats under the principal lock.
///
/// The caller owns `EventObjectVisibility` and resolved policies; this crate
/// never guesses them from an id or a request field.
pub trait LinkAuthorisation: Send {
    fn ensure_link<'a>(
        &'a mut self,
        transaction: &'a mut Transaction<'_, Postgres>,
        scope: &'a LinkScope<'a>,
    ) -> BoxFuture<'a, Result<(), AppError>>;
}

pub struct LinkAuthority {
    authority: Arc<dyn PrincipalAuthority>,
    principal: CommitPrincipal,
}

impl LinkAuthority {
    #[must_use]
    pub fn from_request(authority: Arc<dyn PrincipalAuthority>, request: RequestContext) -> Self {
        Self {
            authority,
            principal: CommitPrincipal::from(request),
        }
    }

    fn into_parts(self) -> (CommitPrincipal, Arc<dyn PrincipalAuthority>) {
        (self.principal, self.authority)
    }

    /// Durable principal identity stored with the command receipt.
    pub fn principal_key(&self) -> Result<(String, Uuid), AppError> {
        match &self.principal {
            CommitPrincipal::User(request) => {
                let user_id = request.user_id.filter(|id| !id.is_nil()).ok_or_else(|| {
                    AppError::Forbidden("sync_binding:principal_unavailable".into())
                })?;
                match request.api_token_id.as_deref() {
                    Some(id) => {
                        let token_id = Uuid::parse_str(id)
                            .ok()
                            .filter(|id| !id.is_nil())
                            .ok_or_else(|| {
                                AppError::Forbidden("sync_binding:principal_unavailable".into())
                            })?;
                        Ok(("api_token".into(), token_id))
                    }
                    None => Ok(("user".into(), user_id)),
                }
            }
            CommitPrincipal::InventorySource {
                service_principal_id,
                ..
            } => Ok(("service_principal".into(), *service_principal_id)),
        }
    }
}

/// Stable digest of one source observation. The command re-reads the exact
/// identity and compares this digest, so a changed remote record is stale.
pub fn source_record_digest(record: &SourceRecord) -> Result<String, AppError> {
    let bytes = serde_json::to_vec(record)
        .map_err(|_| AppError::Validation("sync_binding:invalid_source_record".into()))?;
    Ok(digest(&bytes))
}

/// Digest of the complete native target row, not only policy attributes. Any
/// native edit between preview and command makes the preview stale.
pub async fn link_target_revision(
    transaction: &mut Transaction<'_, Postgres>,
    local_id: Uuid,
) -> Result<String, AppError> {
    let revision: Option<String> =
        sqlx::query_scalar("SELECT md5(to_jsonb(s)::text) FROM dcim_site s WHERE s.id=$1")
            .bind(local_id)
            .fetch_optional(&mut **transaction)
            .await?;
    revision.ok_or_else(|| AppError::NotFound("Sync binding target not found".into()))
}

#[derive(Serialize)]
struct LinkFingerprint<'a> {
    version: &'static str,
    operation: &'static str,
    provider_id: Uuid,
    domain_id: Uuid,
    source_entity: &'a str,
    external_id: &'a str,
    target_object_type: &'a str,
    target_entity: &'a str,
    local_id: Uuid,
    rule_ref: &'a str,
    rule_revision: i32,
    source_digest: &'a str,
    target_digest: &'a str,
    native_revision: &'a str,
}

/// One fingerprint over the exact identities, rule version and both observed
/// sides. It is computed from the same inputs by the preview and the writer.
pub fn link_fingerprint(
    provider_id: Uuid,
    domain_id: Uuid,
    source: &LinkSourceIdentity,
    target: &LinkTargetIdentity,
    rule_ref: &str,
    rule_revision: i32,
    source_digest: &str,
    target_attributes: &Value,
    native_revision: &str,
) -> Result<String, AppError> {
    let target_entity = LINK_TARGET_ENTITY.target_key();
    let target_bytes = serde_json::to_vec(target_attributes)
        .map_err(|_| AppError::Validation("sync_binding:invalid_target_attributes".into()))?;
    let target_digest = digest(&target_bytes);
    let bytes = serde_json::to_vec(&LinkFingerprint {
        version: "piping.binding-link/v1",
        operation: LINK_OPERATION,
        provider_id,
        domain_id,
        source_entity: &source.source_entity,
        external_id: &source.external_id,
        target_object_type: &target.object_type,
        target_entity: &target_entity,
        local_id: target.object_id,
        rule_ref,
        rule_revision,
        source_digest,
        target_digest: &target_digest,
        native_revision,
    })
    .map_err(|_| AppError::Validation("sync_binding:invalid_fingerprint".into()))?;
    Ok(digest(&bytes))
}

/// Bind the preview to the acting principal and the fingerprint it observed.
pub fn link_preview_token(fingerprint: &str, actor_id: Option<Uuid>) -> Result<String, AppError> {
    let bytes = serde_json::to_vec(&json!({
        "version": "piping.binding-link-token/v1",
        "fingerprint": fingerprint,
        "actor": actor_id,
    }))
    .map_err(|_| AppError::Validation("sync_binding:invalid_preview_token".into()))?;
    Ok(digest(&bytes))
}

/// Canonical request digest of a link command. A replay must carry the same
/// bytes; a changed payload under one command id is refused.
pub fn link_request_digest(request: &LinkCommandRequest) -> String {
    let bytes = serde_json::to_vec(&json!({
        "command_id": request.command_id,
        "operation": request.operation,
        "provider_id": request.provider_id,
        "rule_ref": request.rule_ref,
        "external": request.external,
        "target": request.target,
        "previous_target": request.previous_target,
        "expected_revision": request.expected_revision,
        "expected_fingerprint": request.expected_fingerprint,
        "preview_token": request.preview_token,
    }))
    .expect("link command is JSON serializable");
    digest(&bytes)
}

struct StoredCommand {
    principal_kind: String,
    principal_id: Uuid,
    request_digest: String,
    receipt: Value,
}

pub struct BindingLinkService {
    pool: PgPool,
}

impl BindingLinkService {
    #[must_use]
    pub fn new(pool: PgPool) -> Self {
        Self { pool }
    }

    /// Apply one link command.
    ///
    /// The exact replay is answered before any writer lease. A fresh command
    /// takes the durable domain lease and re-resolves every durable input, then
    /// writes the binding, receipt and audit event in one transaction.
    #[expect(
        clippy::too_many_arguments,
        reason = "the route passes the already read provider, rule and source observation so the writer never re-infers them"
    )]
    pub async fn apply(
        &self,
        redis: ConnectionManager,
        authority: LinkAuthority,
        authorizer: &mut dyn LinkAuthorisation,
        provider: &Provider,
        rule: &MappingConfigDocument,
        source: &SourceRecord,
        request: &LinkCommandRequest,
        actor_id: Option<Uuid>,
        actor_kind: &str,
    ) -> Result<LinkReceipt, AppError> {
        let (principal_kind, principal_id) = authority.principal_key()?;
        validate_command(provider, rule, source, request)?;
        let request_digest = link_request_digest(request);

        if let Some(receipt) = self
            .replay(&principal_kind, principal_id, &request_digest, request)
            .await?
        {
            return Ok(receipt);
        }

        let lease = DomainLease::acquire(
            redis,
            provider.domain_id,
            piping_inventory_domain::config::constants::SYNC_LOCK_TTL_SECONDS as usize,
        )
        .await
        .map_err(|error| match error {
            super::lock::DomainLeaseError::Busy(domain) => {
                AppError::Conflict(format!("sync_binding:busy:{domain}"))
            }
            super::lock::DomainLeaseError::Unavailable(error) => error,
        })?;
        let context = LinkContext {
            provider_id: provider.id,
            domain_id: provider.domain_id,
            provider_type: provider.provider_type.clone(),
            rule_reference: rule.reference,
            rule_digest: rule.content_digest(),
            source: LinkSourceIdentity {
                domain_id: provider.domain_id,
                source_entity: source.identity.entity.as_str().to_string(),
                external_id: source.identity.external_id.clone(),
            },
            source_digest: source_record_digest(source)?,
            target: request.target.clone(),
            expected: request.expected_revision.clone(),
            expected_fingerprint: request.expected_fingerprint.clone(),
            preview_token: request.preview_token.clone(),
            request_digest: request_digest.clone(),
            principal_kind: principal_kind.clone(),
            principal_id,
            actor_id,
            actor_kind: actor_kind.to_string(),
        };
        lease
            .run(|lease| async move {
                self.apply_locked(lease, authority, authorizer, context, request.command_id)
                    .await
            })
            .await
    }

    async fn replay(
        &self,
        principal_kind: &str,
        principal_id: Uuid,
        request_digest: &str,
        request: &LinkCommandRequest,
    ) -> Result<Option<LinkReceipt>, AppError> {
        let Some(stored) =
            load_command(&mut *self.pool.acquire().await?, request.command_id).await?
        else {
            return Ok(None);
        };
        replay_receipt(
            &stored,
            principal_kind,
            principal_id,
            request_digest,
            request.command_id,
        )
        .map(Some)
    }

    #[expect(
        clippy::too_many_arguments,
        reason = "the locked writer keeps the resolved lease, authority, authorizer and immutable command context together"
    )]
    async fn apply_locked(
        &self,
        lease: Arc<DomainLease>,
        authority: LinkAuthority,
        authorizer: &mut dyn LinkAuthorisation,
        context: LinkContext,
        command_id: Uuid,
    ) -> Result<LinkReceipt, AppError> {
        let mut transaction = begin_domain_transaction(&self.pool, context.domain_id).await?;
        if let Some(stored) = load_command_tx(&mut transaction, command_id).await? {
            let receipt = replay_receipt(
                &stored,
                &context.principal_kind,
                context.principal_id,
                &context.request_digest,
                command_id,
            )?;
            transaction.rollback().await?;
            return Ok(receipt);
        }

        let durable =
            SqlxProviderRepository::read_provider_on(&mut transaction, context.provider_id)
                .await?
                .ok_or_else(|| AppError::Conflict("sync_binding:provider_missing".into()))?;
        if durable.domain_id != context.domain_id
            || durable.provider_type != context.provider_type
            || !durable.is_enabled
        {
            return Err(AppError::Conflict("sync_binding:provider_changed".into()));
        }
        let locked_rule = SqlxMappingConfigurationRepository::lock_document(
            &mut transaction,
            context.rule_reference,
        )
        .await?
        .ok_or_else(|| AppError::Conflict("sync_binding:rule_unavailable".into()))?;
        validate_locked_rule(&durable, &locked_rule, &context)?;
        if locked_rule.content_digest() != context.rule_digest {
            return Err(AppError::Conflict("sync_binding:rule_changed".into()));
        }

        lock_external_identity(
            &mut transaction,
            context.domain_id,
            &context.source.source_entity,
            &context.source.external_id,
        )
        .await?;
        lock_binding_set(
            &mut transaction,
            LINK_TARGET_ENTITY,
            context.target.object_id,
        )
        .await?;

        let attributes = bound_object_attributes(
            &mut transaction,
            LINK_TARGET_ENTITY,
            context.target.object_id,
            context.domain_id,
        )
        .await?
        .ok_or_else(|| AppError::NotFound("Sync binding target not found".into()))?;
        let target_entity = LINK_TARGET_ENTITY.target_key();
        let scope = LinkScope {
            provider_id: context.provider_id,
            domain_id: context.domain_id,
            source_entity: &context.source.source_entity,
            external_id: &context.source.external_id,
            target_entity: &target_entity,
            local_id: context.target.object_id,
            attributes: &attributes,
        };
        authorizer.ensure_link(&mut transaction, &scope).await?;
        let native_revision =
            link_target_revision(&mut transaction, context.target.object_id).await?;

        let fingerprint = link_fingerprint(
            context.provider_id,
            context.domain_id,
            &context.source,
            &context.target,
            &context.rule_reference.to_wire(),
            context.rule_reference.version_id,
            &context.source_digest,
            &attributes,
            &native_revision,
        )?;
        if context.expected.binding.is_some()
            || context.expected.rule != context.rule_reference.version_id
            || fingerprint != context.expected_fingerprint
        {
            return Err(AppError::Conflict("sync_binding:stale_observation".into()));
        }
        if link_preview_token(&fingerprint, context.actor_id)? != context.preview_token {
            return Err(AppError::Conflict("sync_binding:stale_preview".into()));
        }
        ensure_unoccupied(
            &mut transaction,
            context.domain_id,
            &context.source.source_entity,
            &context.source.external_id,
            &target_entity,
            context.target.object_id,
        )
        .await?;

        let identity = InventoryIdentity::new(
            context.domain_id,
            SourceEntity::new(&context.source.source_entity)
                .map_err(|_| AppError::Validation("sync_binding:invalid_source_entity".into()))?,
            LINK_TARGET_ENTITY,
            context.source.external_id.clone(),
        );
        let binding = InventoryBinding {
            identity,
            local_id: context.target.object_id,
        };
        write_binding(&mut transaction, &binding, None, None).await?;
        let stored = LiveConflictService::stored_binding_on(
            &mut transaction,
            context.domain_id,
            &context.source.source_entity,
            &context.source.external_id,
            &target_entity,
            context.target.object_id,
        )
        .await?
        .ok_or_else(|| AppError::Conflict("sync_binding:binding_missing".into()))?;
        let audit_id = Uuid::now_v7();
        let receipt = LinkReceipt {
            command_id,
            operation: LINK_OPERATION.into(),
            outcome: "applied".into(),
            binding: stored,
            revision: context.expected.clone(),
            audit_id,
        };
        let audit = AuditEvent {
            id: audit_id,
            event_type: "sync.binding.linked".into(),
            actor_id: context.actor_id,
            actor_kind: context.actor_kind.clone(),
            target_type: Some(LINK_TARGET_ENTITY.target_key()),
            target_id: Some(context.target.object_id),
            metadata: json!({
                "command_id": command_id,
                "provider_id": context.provider_id,
                "domain_id": context.domain_id,
                "source_entity": context.source.source_entity,
                "external_id": context.source.external_id,
                "target_entity": LINK_TARGET_ENTITY.target_key(),
                "local_id": context.target.object_id,
                "rule_ref": context.rule_reference.to_wire(),
                "expected_fingerprint": context.expected_fingerprint,
            }),
            created_at: Utc::now(),
        };
        insert_audit_event(&mut *transaction, &audit).await?;
        let stored_receipt = serde_json::to_value(&receipt)
            .map_err(|_| AppError::Validation("sync_binding:invalid_receipt".into()))?;
        let inserted = sqlx::query(
            "INSERT INTO sync_binding_command \
             (command_id, principal_kind, principal_id, request_digest, operation, provider_id, domain_id, \
              rule_ref, source_entity, external_id, target_entity, local_id, receipt, audit_id) \
             VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)",
        )
        .bind(command_id)
        .bind(&context.principal_kind)
        .bind(context.principal_id)
        .bind(&context.request_digest)
        .bind(LINK_OPERATION)
        .bind(context.provider_id)
        .bind(context.domain_id)
        .bind(context.rule_reference.to_wire())
        .bind(&context.source.source_entity)
        .bind(&context.source.external_id)
        .bind(LINK_TARGET_ENTITY.target_key())
        .bind(context.target.object_id)
        .bind(&stored_receipt)
        .bind(audit_id)
        .execute(&mut *transaction)
        .await;
        match inserted {
            Ok(_) => {}
            Err(sqlx::Error::Database(error)) if error.code().as_deref() == Some("23505") => {
                transaction.rollback().await?;
                return Err(AppError::Conflict(
                    "sync_binding:command_id_conflict".into(),
                ));
            }
            Err(error) => return Err(error.into()),
        }

        let (principal, live) = authority.into_parts();
        let authorisation = PrincipalCommitAuthorisation::new(lease, live, principal);
        authorisation.lock_commit_inputs(&mut transaction).await?;
        authorizer.ensure_link(&mut transaction, &scope).await?;
        authorisation.ensure_owned().await?;
        authorisation
            .ensure_mutation_access(Action::Update, context.target.object_id, attributes)
            .await?;
        transaction.commit().await?;
        Ok(receipt)
    }
}

struct LinkContext {
    provider_id: Uuid,
    domain_id: Uuid,
    provider_type: ProviderType,
    rule_reference: MappingRef,
    rule_digest: String,
    source: LinkSourceIdentity,
    source_digest: String,
    target: LinkTargetIdentity,
    expected: LinkExpectedRevision,
    expected_fingerprint: String,
    preview_token: String,
    request_digest: String,
    principal_kind: String,
    principal_id: Uuid,
    actor_id: Option<Uuid>,
    actor_kind: String,
}

fn validate_command(
    provider: &Provider,
    rule: &MappingConfigDocument,
    source: &SourceRecord,
    request: &LinkCommandRequest,
) -> Result<(), AppError> {
    if request.operation != LINK_OPERATION {
        return Err(AppError::Conflict(
            "sync_binding:command_not_supported".into(),
        ));
    }
    if request.previous_target.is_some() {
        return Err(AppError::Conflict(
            "sync_binding:command_not_supported".into(),
        ));
    }
    if provider.provider_type != ProviderType::Netbox
        || !provider.is_enabled
        || request.provider_id != provider.id
        || request.external.domain_id != provider.domain_id
    {
        return Err(AppError::Conflict("sync_binding:provider_changed".into()));
    }
    if rule.status != MappingConfigurationStatus::Active
        || rule.retired_at.is_some()
        || rule.reference.to_wire() != request.rule_ref
        || rule.source_provider_id != provider.id
        || rule.source_domain_id != provider.domain_id
        || !matches!(rule.target, MappingTarget::LocalInventory)
    {
        return Err(AppError::Conflict("sync_binding:rule_unavailable".into()));
    }
    validate_rule_mapping(rule, &request.external.source_entity)?;
    let entity = InventoryEntity::from_content_type_token(&request.target.object_type)
        .ok_or_else(|| AppError::Conflict("sync_binding:unsupported_target".into()))?;
    if entity != LINK_TARGET_ENTITY {
        return Err(AppError::Conflict("sync_binding:unsupported_target".into()));
    }
    if source.identity.source_domain_id != provider.domain_id
        || source.identity.entity.as_str() != request.external.source_entity
        || source.identity.external_id != request.external.external_id
    {
        return Err(AppError::Conflict("sync_binding:stale_source".into()));
    }
    if request.expected_revision.rule != rule.reference.version_id
        || request.expected_revision.binding.is_some()
    {
        return Err(AppError::Conflict("sync_binding:stale_observation".into()));
    }
    Ok(())
}

fn validate_locked_rule(
    provider: &Provider,
    rule: &MappingConfigDocument,
    context: &LinkContext,
) -> Result<(), AppError> {
    if rule.status != MappingConfigurationStatus::Active
        || rule.retired_at.is_some()
        || rule.reference != context.rule_reference
        || rule.source_provider_id != provider.id
        || rule.source_domain_id != context.domain_id
        || !matches!(rule.target, MappingTarget::LocalInventory)
    {
        return Err(AppError::Conflict("sync_binding:rule_unavailable".into()));
    }
    validate_rule_mapping(rule, &context.source.source_entity)
}

fn validate_rule_mapping(
    rule: &MappingConfigDocument,
    source_entity: &str,
) -> Result<(), AppError> {
    let expected_source = LINK_TARGET_ENTITY.source_key();
    if source_entity != expected_source {
        return Err(AppError::Conflict(
            "sync_binding:unsupported_source_entity".into(),
        ));
    }
    let mut enabled = rule
        .entity_mappings
        .iter()
        .filter(|mapping| mapping.enabled);
    let Some(mapping) = enabled.next() else {
        return Err(AppError::Conflict("sync_binding:rule_unavailable".into()));
    };
    if enabled.next().is_some()
        || mapping.source_entity != source_entity
        || mapping.target_entity != LINK_TARGET_ENTITY.target_key()
        || mapping.mapping_config_logical_id != rule.reference.logical_id
        || mapping.mapping_config_version_id != rule.reference.version_id
    {
        return Err(AppError::Conflict("sync_binding:rule_unavailable".into()));
    }
    Ok(())
}

async fn load_command(
    connection: &mut PgConnection,
    command_id: Uuid,
) -> Result<Option<StoredCommand>, AppError> {
    let row = sqlx::query(
        "SELECT principal_kind, principal_id, request_digest, receipt \
         FROM sync_binding_command WHERE command_id=$1",
    )
    .bind(command_id)
    .fetch_optional(connection)
    .await?;
    row.map(|row| {
        Ok(StoredCommand {
            principal_kind: row.try_get("principal_kind")?,
            principal_id: row.try_get("principal_id")?,
            request_digest: row.try_get("request_digest")?,
            receipt: row.try_get("receipt")?,
        })
    })
    .transpose()
}

async fn load_command_tx(
    transaction: &mut Transaction<'_, Postgres>,
    command_id: Uuid,
) -> Result<Option<StoredCommand>, AppError> {
    let row = sqlx::query(
        "SELECT principal_kind, principal_id, request_digest, receipt \
         FROM sync_binding_command WHERE command_id=$1 FOR SHARE",
    )
    .bind(command_id)
    .fetch_optional(&mut **transaction)
    .await?;
    row.map(|row| {
        Ok(StoredCommand {
            principal_kind: row.try_get("principal_kind")?,
            principal_id: row.try_get("principal_id")?,
            request_digest: row.try_get("request_digest")?,
            receipt: row.try_get("receipt")?,
        })
    })
    .transpose()
}

fn replay_receipt(
    stored: &StoredCommand,
    principal_kind: &str,
    principal_id: Uuid,
    request_digest: &str,
    command_id: Uuid,
) -> Result<LinkReceipt, AppError> {
    if stored.principal_kind != principal_kind
        || stored.principal_id != principal_id
        || stored.request_digest != request_digest
    {
        return Err(AppError::Conflict(
            "sync_binding:command_id_conflict".into(),
        ));
    }
    let receipt: LinkReceipt = serde_json::from_value(stored.receipt.clone())
        .map_err(|_| AppError::Validation("sync_binding:invalid_receipt".into()))?;
    if receipt.command_id != command_id {
        return Err(AppError::Conflict(
            "sync_binding:command_id_conflict".into(),
        ));
    }
    Ok(receipt)
}

async fn lock_external_identity(
    transaction: &mut Transaction<'_, Postgres>,
    domain_id: Uuid,
    source_entity: &str,
    external_id: &str,
) -> Result<(), AppError> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))")
        .bind(format!(
            "sync_inventory_binding#external\u{1f}{domain_id}\u{1f}{source_entity}\u{1f}{external_id}"
        ))
        .execute(&mut **transaction)
        .await?;
    Ok(())
}

#[expect(
    clippy::too_many_arguments,
    reason = "one occupancy read names every durable place an external or native identity can already be held"
)]
pub async fn ensure_unoccupied(
    transaction: &mut Transaction<'_, Postgres>,
    domain_id: Uuid,
    source_entity: &str,
    external_id: &str,
    target_entity: &str,
    local_id: Uuid,
) -> Result<(), AppError> {
    let native_table = LINK_TARGET_ENTITY
        .table()
        .ok_or_else(|| AppError::Validation("sync_binding:unsupported_target".into()))?;
    let occupied: bool = sqlx::query_scalar(
        "SELECT \
            EXISTS (SELECT 1 FROM sync_inventory_binding \
                    WHERE domain_id=$1 AND source_entity=$2 AND external_id=$3) \
         OR EXISTS (SELECT 1 FROM sync_inventory_binding \
                    WHERE target_entity=$4 AND local_id=$5) \
         OR EXISTS (SELECT 1 FROM sync_live_state \
                    WHERE (domain_id=$1 AND source_entity=$2 AND external_id=$3) \
                       OR (target_entity=$4 AND local_id=$5)) \
         OR EXISTS (SELECT 1 FROM sync_live_conflict WHERE local_id=$5) \
         OR EXISTS (SELECT 1 FROM sync_inventory_ownership \
                    WHERE (source_entity=$2 AND external_id=$3) \
                       OR (native_table=$6 AND native_id=$5)) \
         OR EXISTS (SELECT 1 FROM sync_inventory_create_claim \
                    WHERE target_entity=$4 AND local_id=$5) \
         OR EXISTS (SELECT 1 FROM sync_outbound_event \
                    WHERE payload->>'local_id'=$5::text \
                       OR (resource_type=$2 AND payload->>'external_id'=$3))",
    )
    .bind(domain_id)
    .bind(source_entity)
    .bind(external_id)
    .bind(target_entity)
    .bind(local_id)
    .bind(native_table)
    .fetch_one(&mut **transaction)
    .await?;
    if occupied {
        return Err(AppError::Conflict("sync_binding:occupied".into()));
    }
    Ok(())
}
