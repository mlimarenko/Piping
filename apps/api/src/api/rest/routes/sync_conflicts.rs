//! Source-bound durable sync conflict read model and typed decision commands.
//!
//! Every read and command names the transport it is scoped to. The durable
//! domain is loaded from that stored source, never taken from the request, and
//! the local object is resolved through the same typed Inventory read gate as
//! inventory detail before any evidence value or count is projected.

use std::collections::HashMap;

use axum::{Extension, Json, extract::State, http::HeaderMap, response::IntoResponse};
use chrono::{DateTime, Utc};
use futures_util::future::BoxFuture;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use crate::api::event_object_visibility::EventObjectVisibility;
use crate::api::middleware::error::handle_app_error;
use crate::api::middleware::request_id::RequestId;
use crate::api::rest::envelope_extractors::{EnvelopeJson, Path, Query, RequireAuthenticated};
use crate::api::rest::request_context::{
    ObserverSnapshot, build_request_context, observer_snapshot,
};
use crate::api::rest::routes::sources::{
    ensure_access as ensure_provider_collection_access, load_addressed_source, source_policy_target,
};
use crate::app::AppState;
use piping_inventory_domain::access_control::domain::{Action, Policy, ResourceType};
use piping_inventory_domain::errors::AppError;
use piping_inventory_domain::shared::request_context::RequestContext;
use piping_sync::application::binding_link::{
    BindingLinkService, LinkAuthorisation, LinkAuthority, LinkCommandPreview, LinkCommandRequest,
    LinkReceipt, LinkScope, LinkTargetIdentity, ensure_unoccupied, link_target_revision,
    prepare_link_preview,
};
use piping_sync::application::conflict_resolution::{
    Ceilings, ConflictDetail, ConflictSummary, Decision, DecisionAuthority, DecisionReceipt,
    DecisionRequest, LiveConflictService, Preview, StoredBinding,
};
use piping_sync::domain::{InventoryEntity, MappingRef, Provider, ProviderType, SourceEntity};
use piping_sync::infrastructure::persistence::SqlxMappingConfigurationRepository;
use piping_sync::infrastructure::persistence::SqlxProviderRepository;
use piping_sync::infrastructure::persistence::local_inventory_target::{
    bound_object_attributes, read_bound_object_attributes,
};
use piping_sync::infrastructure::providers::proxmox_source_catalogue;
use sqlx::{Postgres, Transaction};

#[derive(Debug, Deserialize, utoipa::IntoParams)]
pub struct ConflictListQuery {
    /// Transport identity of the source the list is scoped to.
    pub provider_id: Uuid,
    pub resolved: Option<bool>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
}

#[derive(Debug, Deserialize, utoipa::IntoParams)]
pub struct ConflictScopeQuery {
    /// Transport identity of the source the addressed conflict belongs to.
    pub provider_id: Uuid,
}

#[derive(Debug, Deserialize, utoipa::IntoParams)]
pub struct ConflictObjectLinkQuery {
    /// Canonical native content type, for example `dcim.site`.
    pub object_type: String,
    pub object_id: Uuid,
}

/// An authorized source and its recorded discrepancy for a native card.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct ConflictObjectLink {
    pub provider_id: Uuid,
    pub conflict_id: Uuid,
    pub provider_name: String,
}

/// The current pair is a lookup key. An optional second native ID describes
/// the desired target, not evidence that either pair exists.
#[derive(Debug, Deserialize, utoipa::IntoParams)]
pub struct BindingPreparationQuery {
    /// Transport identity of the source the binding belongs to.
    pub provider_id: Uuid,
    /// Source resource kind, for example `dcim.sites`.
    pub source_entity: String,
    /// External identity in that source kind.
    pub external_id: String,
    /// Canonical native content type, for example `dcim.site`.
    pub object_type: String,
    /// Native object ID in the current binding.
    pub object_id: Uuid,
    /// Proposed replacement of the same native type, within the same source domain.
    pub proposed_object_id: Option<Uuid>,
    #[serde(default)]
    pub operation: Option<String>,
    #[serde(default)]
    pub rule_id: Option<Uuid>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum BindingPreparationStatus {
    /// Piping has a stored binding for the requested pair. Live state and its
    /// nullable revision may be absent; this does not prove remote incarnation.
    Recorded,
    /// Both targets are readable. The stored binding still points at the current object.
    ReplacementPreview,
    /// No stored evidence confirms the requested pair.
    Unverified,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum BindingPreparationReason {
    /// The stored binding exists and its live state is active.
    StoredBindingWithActiveState,
    /// The stored binding exists but has no live state to supply a revision.
    StoredBindingWithoutLiveState,
    /// No stored binding exists for the requested pair.
    StoredBindingNotFound,
    /// The stored binding exists but its live state is not active.
    StoredLiveStateNotActive,
}

/// The remote incarnation is never proved by a stored binding. Reuse, clone,
/// restore and migration remain possible and must not be collapsed into one
/// guessed cause.
#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum IncarnationAmbiguity {
    Reuse,
    Clone,
    Restore,
    Migration,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct IncarnationEvidence {
    /// Always `unverified` in this read model.
    pub status: IncarnationAmbiguityStatus,
    /// Every possible ambiguity, never a selected cause.
    pub possible: Vec<IncarnationAmbiguity>,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum IncarnationAmbiguityStatus {
    Unverified,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PreparationActionStatus {
    /// The exact stored pair already exists; no link is proposed.
    AlreadyBound,
    /// The requested state cannot produce an explicit link command.
    Unavailable,
    Available,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum PreparationUnavailableReason {
    /// The current source-kind model has no explicit match/link command.
    CommandNotSupported,
    /// The caller lacks the write+delete authority a link command would need.
    InsufficientAuthority,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct PreparationAction {
    pub status: PreparationActionStatus,
    pub reason: Option<PreparationUnavailableReason>,
}

impl PreparationAction {
    fn unavailable(ceilings: Ceilings) -> Self {
        Self {
            status: PreparationActionStatus::Unavailable,
            reason: Some(if ceilings.link {
                PreparationUnavailableReason::CommandNotSupported
            } else {
                PreparationUnavailableReason::InsufficientAuthority
            }),
        }
    }
}

/// Hypothetical destination of the recorded source identity, not a stored binding.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct ProposedBinding {
    pub domain_id: Uuid,
    pub source_entity: String,
    pub external_id: String,
    pub target_entity: String,
    pub local_id: Uuid,
}

/// The current stored binding and, for a replacement preview, the proposed pair.
/// The proposal neither reserves the destination nor attests its remote incarnation.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct BindingPreparation {
    pub status: BindingPreparationStatus,
    pub reason: BindingPreparationReason,
    pub binding: Option<StoredBinding>,
    pub proposed_binding: Option<ProposedBinding>,
    pub incarnation: Option<IncarnationEvidence>,
    pub ceilings: Option<Ceilings>,
    pub action: Option<PreparationAction>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub command_preview: Option<LinkCommandPreview>,
}

impl BindingPreparation {
    fn unverified(reason: BindingPreparationReason) -> Self {
        Self {
            status: BindingPreparationStatus::Unverified,
            reason,
            binding: None,
            proposed_binding: None,
            incarnation: None,
            ceilings: None,
            action: None,
            command_preview: None,
        }
    }

    fn incarnation_unverified() -> IncarnationEvidence {
        IncarnationEvidence {
            status: IncarnationAmbiguityStatus::Unverified,
            possible: vec![
                IncarnationAmbiguity::Reuse,
                IncarnationAmbiguity::Clone,
                IncarnationAmbiguity::Restore,
                IncarnationAmbiguity::Migration,
            ],
        }
    }
}

/// Use the persisted domain for policy evaluation without returning a source
/// or revealing its absence before the addressed Read check.
async fn load_source(
    state: &AppState,
    request_context: &RequestContext,
    provider_id: Uuid,
) -> Result<Provider, AppError> {
    load_addressed_source(state, request_context, provider_id, Action::Read).await
}

/// Validate an opaque source kind against the current provider's canonical
/// catalogue. PVE uses the static PVE declaration; NetBox uses its typed local
/// source catalogue. A custom provider has no discoverable catalogue.
fn provider_supports_source_kind(
    provider: &Provider,
    source_kind: &SourceEntity,
) -> Result<bool, AppError> {
    match provider.provider_type {
        ProviderType::Proxmox => Ok(proxmox_source_catalogue()?.resource(source_kind).is_some()),
        ProviderType::Netbox => {
            Ok(InventoryEntity::from_source_key(source_kind.as_str()).is_some())
        }
        ProviderType::Custom => Ok(false),
    }
}

/// The visibility registry names a canonical content type (`dcim.site`), while
/// a stored conflict names the opaque source kind (`dcim.sites` or
/// `pve.qemu-vms`). Native visibility uses the typed native entity, never the
/// opaque source kind.
fn visibility_object_type(entity: InventoryEntity) -> Option<String> {
    let (app_label, model) = entity.content_type()?;
    Some(format!("{app_label}.{model}"))
}

async fn object_visible(
    gate: &mut EventObjectVisibility,
    state: &AppState,
    entity: InventoryEntity,
    local_id: Uuid,
) -> Result<bool, AppError> {
    let Some(object_type) = visibility_object_type(entity) else {
        return Ok(false);
    };
    gate.allows_current_object(state, &object_type, local_id)
        .await
}

/// The caller must hold an Inventory read grant; the object-level predicate is
/// applied per candidate through [`object_visible`].
async fn read_gate(
    state: &AppState,
    request_context: &RequestContext,
) -> Result<EventObjectVisibility, AppError> {
    let gate = EventObjectVisibility::for_request(state, request_context).await?;
    if !gate.has_read_grant() {
        return Err(AppError::Forbidden(
            "sync_conflict:inventory_read_required".into(),
        ));
    }
    Ok(gate)
}

type ObjectAttributes = HashMap<String, Value>;

/// Typed attributes of the exact local object, from the canonical loader.
///
/// This transaction is rolled back after reading the attributes. A decision
/// command must recheck them in the transaction that applies the change.
async fn object_attributes(
    state: &AppState,
    domain_id: Uuid,
    entity: InventoryEntity,
    local_id: Uuid,
) -> Result<Option<ObjectAttributes>, AppError> {
    let mut transaction = state.db_pool.begin().await?;
    let attributes = bound_object_attributes(&mut transaction, entity, local_id, domain_id).await?;
    transaction.rollback().await?;
    Ok(attributes.and_then(|value| match value {
        Value::Object(map) => Some(map.into_iter().collect()),
        _ => None,
    }))
}

/// One action against the exact object with its resolved attributes.
///
/// Missing attributes are a refusal, never a fallback to the attribute-blind
/// collection check.
async fn ensure_object_action(
    state: &AppState,
    request_context: &RequestContext,
    local_id: Uuid,
    action: Action,
    attributes: Option<&ObjectAttributes>,
) -> Result<(), AppError> {
    let Some(attributes) = attributes else {
        return Err(AppError::Forbidden(
            "sync_conflict:object_attributes_unavailable".into(),
        ));
    };
    let resource = format!("inventory:{local_id}");
    state
        .services
        .policy_evaluation
        .ensure_access_with_attributes(
            request_context,
            action,
            ResourceType::Inventory,
            Some(&resource),
            Some(attributes.clone()),
        )
        .await
}

/// The one addressed READ evaluation shared by the list, link and conflict
/// responses. It uses the typed row attributes loaded for the stored domain and
/// never evaluates the full Execute/Update/Delete command set.
async fn addressed_read(
    state: &AppState,
    request_context: &RequestContext,
    local_id: Uuid,
    attributes: Option<&ObjectAttributes>,
) -> bool {
    ensure_object_action(state, request_context, local_id, Action::Read, attributes)
        .await
        .is_ok()
}

async fn object_addressed_read(
    state: &AppState,
    request_context: &RequestContext,
    domain_id: Uuid,
    entity: InventoryEntity,
    local_id: Uuid,
) -> Result<bool, AppError> {
    let attributes = object_attributes(state, domain_id, entity, local_id).await?;
    Ok(addressed_read(state, request_context, local_id, attributes.as_ref()).await)
}

/// The effective command ceilings of this request for one concrete object.
///
/// Read is proved by the addressed typed gate with the object's stored
/// attributes and durable domain, not by the native event facets alone. Update
/// and delete add the writer's Execute x Inventory admission, so a collection
/// grant or an attribute-blind check cannot open a command.
async fn object_ceilings(
    state: &AppState,
    request_context: &RequestContext,
    domain_id: Uuid,
    entity: InventoryEntity,
    local_id: Uuid,
) -> Result<(Ceilings, Option<ObjectAttributes>), AppError> {
    let attributes = object_attributes(state, domain_id, entity, local_id).await?;
    let read = addressed_read(state, request_context, local_id, attributes.as_ref()).await;
    // The writer's independent admission is Execute x Inventory; mirror it so
    // preview never offers a command the writer will refuse.
    let execute = state
        .services
        .policy_evaluation
        .ensure_access(
            request_context,
            Action::Execute,
            ResourceType::Inventory,
            None,
        )
        .await
        .is_ok();
    let write = execute
        && ensure_object_action(
            state,
            request_context,
            local_id,
            Action::Update,
            attributes.as_ref(),
        )
        .await
        .is_ok();
    let delete = execute
        && ensure_object_action(
            state,
            request_context,
            local_id,
            Action::Delete,
            attributes.as_ref(),
        )
        .await
        .is_ok();
    Ok((Ceilings::new(read, write, delete), attributes))
}

/// Admission for one typed decision against the exact object, evaluated afresh
/// on every request including a repeated command.
async fn require_object_decision(
    state: &AppState,
    request_context: &RequestContext,
    local_id: Uuid,
    decision: Decision,
    attributes: Option<&ObjectAttributes>,
) -> Result<(), AppError> {
    let (primary, secondary) = decision.actions();
    ensure_object_action(state, request_context, local_id, primary, attributes).await?;
    if let Some(secondary) = secondary {
        ensure_object_action(state, request_context, local_id, secondary, attributes).await?;
    }
    Ok(())
}

#[utoipa::path(
    post,
    path = "/api/v1/sync/bindings/commands",
    tag = "sync-conflicts",
    request_body = LinkCommandRequest,
    responses(
        (status = 200, description = "Applied binding", body = LinkReceipt),
        (status = 400, description = "Invalid request"),
        (status = 401, description = "Authentication required"),
        (status = 403, description = "Forbidden"),
        (status = 404, description = "Not found"),
        (status = 409, description = "Command refused or stale")
    )
)]
pub async fn post_binding_command(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    RequireAuthenticated(auth_context): RequireAuthenticated,
    headers: HeaderMap,
    EnvelopeJson(payload): EnvelopeJson<LinkCommandRequest>,
) -> impl IntoResponse {
    let actor_kind = if auth_context.api_token_id.is_some() {
        "api_token"
    } else {
        "user"
    };
    let request = build_request_context(&request_id, Some(auth_context), &headers);
    match apply_binding_command(&state, &request, &headers, &payload, actor_kind).await {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => handle_app_error(error),
    }
}

async fn apply_binding_command(
    state: &AppState,
    request: &RequestContext,
    headers: &HeaderMap,
    payload: &LinkCommandRequest,
    actor_kind: &str,
) -> Result<LinkReceipt, AppError> {
    let hidden = || AppError::NotFound("Sync binding target not found".into());
    let ObserverSnapshot { mut tx, actor, .. } = observer_snapshot(state, request, headers).await?;
    let provider = SqlxProviderRepository::read_provider_on(&mut tx, payload.provider_id)
        .await?
        .ok_or_else(hidden)?;
    let native =
        InventoryEntity::from_content_type_token(&payload.target.object_type).ok_or_else(hidden)?;
    let target_entity = native.target_key();
    let attributes = Value::Null;
    let scope = LinkScope {
        provider_id: provider.id,
        domain_id: provider.domain_id,
        source_entity: &payload.external.source_entity,
        external_id: &payload.external.external_id,
        target_entity: &target_entity,
        local_id: payload.target.object_id,
        attributes: &attributes,
    };
    let mut access = LinkAccess {
        state,
        actor: actor.clone(),
    };
    access.ensure_link(&mut tx, &scope).await?;
    if payload.operation != "link" || payload.previous_target.is_some() {
        return Err(AppError::Conflict(
            "sync_binding:command_not_supported".into(),
        ));
    }
    let reference = MappingRef::parse(&payload.rule_ref)
        .map_err(|_| AppError::Conflict("sync_binding:rule_unavailable".into()))?;
    let rule = SqlxMappingConfigurationRepository::read_document_on(&mut tx, reference)
        .await?
        .ok_or_else(|| AppError::Conflict("sync_binding:rule_unavailable".into()))?;
    tx.commit().await?;
    let entity = SourceEntity::new(&payload.external.source_entity)
        .map_err(|_| AppError::Conflict("sync_binding:command_not_supported".into()))?;
    let source = crate::api::sync_helpers::observe_link_source(
        state,
        &provider,
        entity,
        &payload.external.external_id,
    )
    .await?;
    let actor_id = actor.user_id;
    let authority = LinkAuthority::from_request(state.services.principal_authority.clone(), actor);
    BindingLinkService::new(state.db_pool.clone())
        .apply(
            state.redis.clone(),
            authority,
            &mut access,
            &provider,
            &rule,
            &source,
            payload,
            actor_id,
            actor_kind,
        )
        .await
}

#[utoipa::path(
    get,
    path = "/api/v1/sync/conflicts",
    tag = "sync-conflicts",
    summary = "List durable sync conflicts of one source",
    params(ConflictListQuery),
    responses(
        (status = 200, description = "Success", body = Vec<ConflictSummary>),
        (status = 400, description = "Invalid request", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 401, description = "Authentication required", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 403, description = "Forbidden", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 404, description = "Not found", body = crate::api::rest::error_mapping::ApiErrorResponse),
    )
)]
pub async fn list_conflicts(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    RequireAuthenticated(auth_context): RequireAuthenticated,
    headers: HeaderMap,
    Query(query): Query<ConflictListQuery>,
) -> impl IntoResponse {
    let request_context = build_request_context(&request_id, Some(auth_context), &headers);
    let provider = match load_source(&state, &request_context, query.provider_id).await {
        Ok(provider) => provider,
        Err(error) => return handle_app_error(error),
    };
    let mut gate = match read_gate(&state, &request_context).await {
        Ok(gate) => gate,
        Err(error) => return handle_app_error(error),
    };
    let service = LiveConflictService::new(state.db_pool.clone());
    let candidates = match service.candidates(provider.domain_id, query.resolved).await {
        Ok(candidates) => candidates,
        Err(error) => return handle_app_error(error),
    };
    // Filter before projecting a summary or applying pagination. An object the
    // request cannot prove stays out of the page and out of any count.
    let mut visible = Vec::with_capacity(candidates.len());
    for candidate in candidates {
        let Some(native) = InventoryEntity::from_target_key(&candidate.target_entity) else {
            continue;
        };
        match object_visible(&mut gate, &state, native, candidate.local_id).await {
            Ok(true) => {
                // Native facets alone do not prove the addressed READ in the
                // stored domain. This decision is made before pagination.
                match object_addressed_read(
                    &state,
                    &request_context,
                    provider.domain_id,
                    native,
                    candidate.local_id,
                )
                .await
                {
                    Ok(true) => visible.push(candidate.id),
                    Ok(false) => {}
                    Err(error) => return handle_app_error(error),
                }
            }
            Ok(false) => {}
            Err(error) => return handle_app_error(error),
        }
    }
    let offset = usize::try_from(query.offset.unwrap_or(0).max(0)).unwrap_or(0);
    let limit = usize::try_from(query.limit.unwrap_or(50).clamp(1, 200)).unwrap_or(50);
    let page: Vec<Uuid> = visible.into_iter().skip(offset).take(limit).collect();
    match service.summaries(&page).await {
        Ok(mut conflicts) => {
            // The response names the addressed transport, never a provider
            // picked from the domain by display order.
            for conflict in &mut conflicts {
                conflict.provider_name = provider.name.clone();
            }
            Json(conflicts).into_response()
        }
        Err(error) => handle_app_error(error),
    }
}

#[utoipa::path(
    get,
    path = "/api/v1/sync/conflicts/object-link",
    tag = "sync-conflicts",
    summary = "Read a reachable discrepancy link for one native object",
    params(ConflictObjectLinkQuery),
    responses(
        (status = 200, description = "Reachable recorded discrepancies", body = Vec<ConflictObjectLink>),
        (status = 400, description = "Invalid request", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 401, description = "Authentication required", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 404, description = "No link can be provided for this request", body = crate::api::rest::error_mapping::ApiErrorResponse),
    )
)]
pub async fn get_conflict_object_link(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    RequireAuthenticated(auth_context): RequireAuthenticated,
    headers: HeaderMap,
    Query(query): Query<ConflictObjectLinkQuery>,
) -> impl IntoResponse {
    let request_context = build_request_context(&request_id, Some(auth_context), &headers);
    match resolve_object_links(&state, &request_context, &query).await {
        Ok(links) => Json(links).into_response(),
        Err(error) => handle_app_error(match error {
            AppError::Forbidden(_) | AppError::NotFound(_) => object_link_unavailable(),
            other => other,
        }),
    }
}

fn object_link_unavailable() -> AppError {
    AppError::NotFound("Discrepancy link unavailable".into())
}

async fn ensure_link_object_visible(
    state: &AppState,
    request_context: &RequestContext,
    query: &ConflictObjectLinkQuery,
) -> Result<(), AppError> {
    let mut gate = read_gate(state, request_context).await?;
    if !gate
        .allows_current_object(state, &query.object_type, query.object_id)
        .await?
    {
        return Err(object_link_unavailable());
    }
    Ok(())
}

async fn resolve_object_links(
    state: &AppState,
    request_context: &RequestContext,
    query: &ConflictObjectLinkQuery,
) -> Result<Vec<ConflictObjectLink>, AppError> {
    let entity = InventoryEntity::from_content_type_token(&query.object_type)
        .ok_or_else(object_link_unavailable)?;
    ensure_link_object_visible(state, request_context, query).await?;

    let service = LiveConflictService::new(state.db_pool.clone());
    let links = service.object_links(entity, query.object_id).await?;
    if links.is_empty() {
        return Err(object_link_unavailable());
    }

    // The destination page needs the provider collection; keep that prerequisite
    // so a deep link is never offered to a principal that cannot open it.
    ensure_provider_collection_access(state, request_context, Action::Read).await?;
    // Authorize every recorded transport, not only the first row the database
    // happened to return. A transport the caller cannot read contributes no
    // link; another transport on the same native row may still be reachable.
    let mut accessible = Vec::with_capacity(links.len());
    for link in links {
        match load_source(state, request_context, link.provider_id).await {
            Ok(source) if source.is_enabled => {
                // A second allowed domain on the same native row must still open;
                // the addressed READ is evaluated independently per source.
                if object_addressed_read(
                    state,
                    request_context,
                    source.domain_id,
                    entity,
                    query.object_id,
                )
                .await?
                {
                    accessible.push((link, source.name));
                }
            }
            Ok(_) => {}
            Err(AppError::Forbidden(_) | AppError::NotFound(_)) => {}
            Err(error) => return Err(error),
        }
    }
    if accessible.is_empty() {
        return Err(object_link_unavailable());
    }
    ensure_link_object_visible(state, request_context, query).await?;
    let current = service.object_links(entity, query.object_id).await?;
    accessible.retain(|(link, _)| current.contains(link));
    if accessible.is_empty() {
        return Err(object_link_unavailable());
    }
    Ok(accessible
        .into_iter()
        .map(|(link, provider_name)| ConflictObjectLink {
            provider_id: link.provider_id,
            conflict_id: link.conflict_id,
            provider_name,
        })
        .collect())
}

struct BindingPreparationAccess<'a> {
    state: &'a AppState,
    actor: &'a RequestContext,
    policies: &'a [Policy],
    visibility: EventObjectVisibility,
    at: DateTime<Utc>,
    redact_visibility_errors: bool,
}

impl BindingPreparationAccess<'_> {
    fn allows(
        &self,
        action: Action,
        resource: Option<&str>,
        attributes: Option<&ObjectAttributes>,
    ) -> Result<bool, AppError> {
        match self
            .state
            .services
            .policy_evaluation
            .ensure_access_with_policies_at(
                self.actor,
                action,
                ResourceType::Inventory,
                resource,
                attributes,
                self.policies,
                self.at,
            ) {
            Ok(()) => Ok(true),
            Err(AppError::Forbidden(_)) => Ok(false),
            Err(error) => Err(error),
        }
    }

    async fn visible_ceilings(
        &mut self,
        tx: &mut Transaction<'_, Postgres>,
        domain_id: Uuid,
        native: InventoryEntity,
        id: Uuid,
    ) -> Result<Option<Ceilings>, AppError> {
        let Some(token) = visibility_object_type(native) else {
            return Ok(None);
        };
        match self
            .visibility
            .allows_current_object_on(tx, &token, id)
            .await
        {
            Ok(true) => {}
            Ok(false) => return Ok(None),
            Err(AppError::Forbidden(_)) if self.redact_visibility_errors => return Ok(None),
            Err(error) => return Err(error),
        }
        let Some(Value::Object(attributes)) =
            read_bound_object_attributes(tx, native, id, domain_id).await?
        else {
            return Ok(None);
        };
        let attributes = attributes.into_iter().collect();
        let resource = format!("inventory:{id}");
        let allowed = |action| self.allows(action, Some(&resource), Some(&attributes));
        if !allowed(Action::Read)? {
            return Ok(None);
        }
        let execute = self.allows(Action::Execute, None, None)?;
        Ok(Some(Ceilings::new(
            true,
            execute && allowed(Action::Update)?,
            execute && allowed(Action::Delete)?,
        )))
    }
}

struct LinkAccess<'a> {
    state: &'a AppState,
    actor: RequestContext,
}

impl LinkAuthorisation for LinkAccess<'_> {
    fn ensure_link<'a>(
        &'a mut self,
        tx: &'a mut Transaction<'_, Postgres>,
        scope: &'a LinkScope<'a>,
    ) -> BoxFuture<'a, Result<(), AppError>> {
        Box::pin(async move {
            let hidden = || AppError::NotFound("Sync binding target not found".into());
            let at = Utc::now();
            let mut actor = self.actor.clone();
            if actor.auth_method == "api_token" {
                let id = actor
                    .api_token_id
                    .as_deref()
                    .and_then(|id| Uuid::parse_str(id).ok())
                    .ok_or_else(hidden)?;
                let token = self
                    .state
                    .services
                    .user_api_tokens
                    .ensure_current_by_id_on_connection(
                        tx,
                        id,
                        actor.require_authenticated_user_id()?,
                        at,
                    )
                    .await?;
                actor.api_token_scopes = token.scopes.iter().map(Into::into).collect();
                actor.api_token_scope_resource_override = None;
            }
            let policies = self
                .state
                .services
                .access_control
                .load_current_request_policies(tx, &actor)
                .await?
                .ok_or_else(hidden)?;
            let visibility = EventObjectVisibility::for_request_policies(
                self.state,
                &actor,
                policies.clone(),
                at,
            )?;
            let mut access = BindingPreparationAccess {
                state: self.state,
                actor: &actor,
                policies: &policies,
                visibility,
                at,
                redact_visibility_errors: true,
            };
            let (resource, attributes) =
                source_policy_target(scope.provider_id, Some(scope.domain_id));
            if !access.allows(Action::Read, Some(&resource), attributes.as_ref())? {
                return Err(hidden());
            }
            let native =
                InventoryEntity::from_target_key(scope.target_entity).ok_or_else(hidden)?;
            let ceilings = access
                .visible_ceilings(tx, scope.domain_id, native, scope.local_id)
                .await?
                .ok_or_else(hidden)?;
            if !ceilings.write {
                return Err(AppError::Forbidden(
                    "sync_binding:insufficient_authority".into(),
                ));
            }
            Ok(())
        })
    }
}

#[utoipa::path(
    get,
    path = "/api/v1/sync/binding-preparation",
    tag = "sync-conflicts",
    summary = "Prepare one explicit source-to-native operator choice",
    description = "object_id names the current native target. With a distinct proposed_object_id, returns the stored and proposed pairs only if the source and both targets are readable in the same snapshot. No binding or inventory record is changed. The preview does not report whether the destination is free or authorize execution.",
    params(BindingPreparationQuery),
    responses(
        (status = 200, description = "Read-only binding preparation", body = BindingPreparation),
        (status = 400, description = "Invalid request", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 401, description = "Authentication required", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 403, description = "Forbidden", body = crate::api::rest::error_mapping::ApiErrorResponse),
    )
)]
pub async fn get_binding_preparation(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    RequireAuthenticated(auth_context): RequireAuthenticated,
    headers: HeaderMap,
    Query(query): Query<BindingPreparationQuery>,
) -> impl IntoResponse {
    let request = build_request_context(&request_id, Some(auth_context), &headers);
    match prepare_binding(&state, &request, &headers, query).await {
        Ok(preparation) => Json(preparation).into_response(),
        Err(error) => handle_app_error(error),
    }
}

async fn prepare_binding(
    state: &AppState,
    request: &RequestContext,
    headers: &HeaderMap,
    query: BindingPreparationQuery,
) -> Result<BindingPreparation, AppError> {
    if query.operation.as_deref() == Some("link") {
        return prepare_explicit_link(state, request, headers, query).await;
    }
    let hidden = || BindingPreparation::unverified(BindingPreparationReason::StoredBindingNotFound);
    let ObserverSnapshot {
        mut tx,
        actor,
        policies,
        at,
    } = observer_snapshot(state, request, headers).await?;
    let visibility =
        EventObjectVisibility::for_request_policies(state, &actor, policies.clone(), at)?;
    if !visibility.has_read_grant() {
        return Err(AppError::Forbidden(
            "sync_conflict:inventory_read_required".into(),
        ));
    }
    let replacement = query.proposed_object_id.filter(|id| *id != query.object_id);
    let mut access = BindingPreparationAccess {
        state,
        actor: &actor,
        policies: &policies,
        visibility,
        at,
        redact_visibility_errors: replacement.is_some(),
    };
    let source_kind = SourceEntity::new(&query.source_entity)
        .map_err(|_| AppError::Validation("binding_preparation:unsupported_source_kind".into()))?;
    let Some(provider) =
        SqlxProviderRepository::read_provider_on(&mut tx, query.provider_id).await?
    else {
        return Ok(hidden());
    };
    let (source, attributes) = source_policy_target(provider.id, Some(provider.domain_id));
    if !access.allows(Action::Read, Some(&source), attributes.as_ref())? {
        return Ok(hidden());
    }
    if !provider_supports_source_kind(&provider, &source_kind)? {
        return Err(AppError::Validation(
            "binding_preparation:unsupported_source_kind".into(),
        ));
    }
    let Some(native) = InventoryEntity::from_content_type_token(&query.object_type) else {
        return Err(AppError::Validation(
            "binding_preparation:unsupported_object_type".into(),
        ));
    };
    let Some(mut ceilings) = access
        .visible_ceilings(&mut tx, provider.domain_id, native, query.object_id)
        .await?
    else {
        return Ok(hidden());
    };
    if let Some(id) = replacement {
        let Some(other) = access
            .visible_ceilings(&mut tx, provider.domain_id, native, id)
            .await?
        else {
            return Ok(hidden());
        };
        ceilings = Ceilings::new(
            true,
            ceilings.write && other.write,
            ceilings.delete && other.delete,
        );
    }
    let Some(binding) = LiveConflictService::stored_binding_on(
        &mut tx,
        provider.domain_id,
        source_kind.as_str(),
        &query.external_id,
        &native.target_key(),
        query.object_id,
    )
    .await?
    else {
        if query.proposed_object_id.is_some() {
            return Ok(hidden());
        }
        return Ok(BindingPreparation {
            status: BindingPreparationStatus::Unverified,
            reason: BindingPreparationReason::StoredBindingNotFound,
            binding: None,
            proposed_binding: None,
            incarnation: Some(BindingPreparation::incarnation_unverified()),
            ceilings: Some(ceilings),
            action: Some(PreparationAction::unavailable(ceilings)),
            command_preview: None,
        });
    };
    let reason = match binding.lifecycle.as_deref() {
        Some("active") => BindingPreparationReason::StoredBindingWithActiveState,
        None => BindingPreparationReason::StoredBindingWithoutLiveState,
        Some(_) if replacement.is_some() => return Ok(hidden()),
        Some(_) => {
            return Ok(BindingPreparation::unverified(
                BindingPreparationReason::StoredLiveStateNotActive,
            ));
        }
    };
    let proposed_binding = replacement.map(|local_id| ProposedBinding {
        domain_id: binding.domain_id,
        source_entity: binding.source_entity.clone(),
        external_id: binding.external_id.clone(),
        target_entity: binding.target_entity.clone(),
        local_id,
    });
    let (status, action) = if proposed_binding.is_some() {
        (
            BindingPreparationStatus::ReplacementPreview,
            PreparationAction::unavailable(ceilings),
        )
    } else {
        (
            BindingPreparationStatus::Recorded,
            PreparationAction {
                status: PreparationActionStatus::AlreadyBound,
                reason: None,
            },
        )
    };
    Ok(BindingPreparation {
        status,
        reason,
        binding: Some(binding),
        proposed_binding,
        incarnation: Some(BindingPreparation::incarnation_unverified()),
        ceilings: Some(ceilings),
        action: Some(action),
        command_preview: None,
    })
}

async fn prepare_explicit_link(
    state: &AppState,
    request: &RequestContext,
    headers: &HeaderMap,
    query: BindingPreparationQuery,
) -> Result<BindingPreparation, AppError> {
    let rule_id = query
        .rule_id
        .ok_or_else(|| AppError::Validation("binding_preparation:rule_id_required".into()))?;
    let ObserverSnapshot {
        mut tx,
        actor,
        policies,
        at,
    } = observer_snapshot(state, request, headers).await?;
    let visibility =
        EventObjectVisibility::for_request_policies(state, &actor, policies.clone(), at)?;
    if !visibility.has_read_grant() {
        return Err(AppError::Forbidden(
            "sync_conflict:inventory_read_required".into(),
        ));
    }
    let mut access = BindingPreparationAccess {
        state,
        actor: &actor,
        policies: &policies,
        visibility,
        at,
        redact_visibility_errors: true,
    };
    let hidden = || AppError::NotFound("Sync binding target not found".into());
    let provider = SqlxProviderRepository::read_provider_on(&mut tx, query.provider_id)
        .await?
        .ok_or_else(hidden)?;
    let (resource, attributes) = source_policy_target(provider.id, Some(provider.domain_id));
    if !access.allows(Action::Read, Some(&resource), attributes.as_ref())? {
        return Err(hidden());
    }
    let native = InventoryEntity::from_content_type_token(&query.object_type).ok_or_else(hidden)?;
    let ceilings = access
        .visible_ceilings(&mut tx, provider.domain_id, native, query.object_id)
        .await?
        .ok_or_else(hidden)?;
    if !ceilings.write {
        return Err(AppError::Forbidden(
            "sync_binding:insufficient_authority".into(),
        ));
    }
    if provider.provider_type != ProviderType::Netbox
        || !provider.is_enabled
        || query.source_entity != "dcim.sites"
        || native != InventoryEntity::Site
        || query.proposed_object_id.is_some()
    {
        return Ok(BindingPreparation {
            status: BindingPreparationStatus::Unverified,
            reason: BindingPreparationReason::StoredBindingNotFound,
            binding: None,
            proposed_binding: None,
            incarnation: Some(BindingPreparation::incarnation_unverified()),
            ceilings: Some(ceilings),
            action: Some(PreparationAction {
                status: PreparationActionStatus::Unavailable,
                reason: Some(PreparationUnavailableReason::CommandNotSupported),
            }),
            command_preview: None,
        });
    }
    let version: Option<i32> = sqlx::query_scalar(
        "SELECT version_id FROM mapping_configurations WHERE logical_id=$1 AND status='active' AND retired_at IS NULL AND source_provider_id=$2",
    )
    .bind(rule_id).bind(provider.id)
    .fetch_optional(&mut *tx).await?;
    let version =
        version.ok_or_else(|| AppError::Conflict("sync_binding:rule_unavailable".into()))?;
    let rule = SqlxMappingConfigurationRepository::read_document_on(
        &mut tx,
        MappingRef::new(rule_id, version),
    )
    .await?
    .ok_or_else(|| AppError::Conflict("sync_binding:rule_unavailable".into()))?;
    let attributes =
        read_bound_object_attributes(&mut tx, native, query.object_id, provider.domain_id)
            .await?
            .ok_or_else(hidden)?;
    ensure_unoccupied(
        &mut tx,
        provider.domain_id,
        &query.source_entity,
        &query.external_id,
        &native.target_key(),
        query.object_id,
    )
    .await?;
    let entity = SourceEntity::new(&query.source_entity)
        .map_err(|_| AppError::Conflict("sync_binding:command_not_supported".into()))?;
    let native_revision = link_target_revision(&mut tx, query.object_id).await?;
    let source =
        crate::api::sync_helpers::observe_link_source(state, &provider, entity, &query.external_id)
            .await?;
    let preview = prepare_link_preview(
        &provider,
        &rule,
        &source,
        LinkTargetIdentity {
            object_type: query.object_type,
            object_id: query.object_id,
        },
        &attributes,
        &native_revision,
        actor.user_id,
    )?;
    Ok(BindingPreparation {
        status: BindingPreparationStatus::Unverified,
        reason: BindingPreparationReason::StoredBindingNotFound,
        binding: None,
        proposed_binding: None,
        incarnation: Some(BindingPreparation::incarnation_unverified()),
        ceilings: Some(ceilings),
        action: Some(PreparationAction {
            status: PreparationActionStatus::Available,
            reason: None,
        }),
        command_preview: Some(preview),
    })
}

#[utoipa::path(
    get,
    path = "/api/v1/sync/conflicts/{id}",
    tag = "sync-conflicts",
    summary = "Read one durable sync conflict of one source",
    params(ConflictScopeQuery, ("id" = String, Path)),
    responses(
        (status = 200, description = "Success", body = ConflictDetail),
        (status = 400, description = "Invalid request", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 401, description = "Authentication required", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 403, description = "Forbidden", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 404, description = "Not found", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 409, description = "Decision refused or stale", body = crate::api::rest::error_mapping::ApiErrorResponse),
    )
)]
pub async fn get_conflict(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    RequireAuthenticated(auth_context): RequireAuthenticated,
    headers: HeaderMap,
    Query(query): Query<ConflictScopeQuery>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let request_context = build_request_context(&request_id, Some(auth_context), &headers);
    let provider = match load_source(&state, &request_context, query.provider_id).await {
        Ok(provider) => provider,
        Err(error) => return handle_app_error(error),
    };
    let Ok(id) = Uuid::parse_str(&id) else {
        return handle_app_error(AppError::Validation("invalid conflict id".into()));
    };
    let mut gate = match read_gate(&state, &request_context).await {
        Ok(gate) => gate,
        Err(error) => return handle_app_error(error),
    };
    let service = LiveConflictService::new(state.db_pool.clone());
    let scope = match service.conflict_scope(id, provider.domain_id).await {
        Ok(Some(scope)) => scope,
        Ok(None) => return handle_app_error(AppError::NotFound("Sync conflict not found".into())),
        Err(error) => return handle_app_error(error),
    };
    let Some(native) = InventoryEntity::from_target_key(&scope.target_entity) else {
        return handle_app_error(AppError::NotFound("Sync conflict not found".into()));
    };
    match object_visible(&mut gate, &state, native, scope.local_id).await {
        Ok(true) => {}
        Ok(false) => return handle_app_error(AppError::NotFound("Sync conflict not found".into())),
        Err(error) => return handle_app_error(error),
    }
    let (ceilings, _) = match object_ceilings(
        &state,
        &request_context,
        scope.domain_id,
        native,
        scope.local_id,
    )
    .await
    {
        Ok(value) => value,
        Err(error) => return handle_app_error(error),
    };
    if !ceilings.read {
        return handle_app_error(AppError::NotFound("Sync conflict not found".into()));
    }
    let actor_id = request_context.user_id;
    match service.detail(id, ceilings, actor_id).await {
        Ok(mut detail) => {
            detail.conflict.provider_name = provider.name.clone();
            Json(detail).into_response()
        }
        Err(error) => handle_app_error(error),
    }
}

#[utoipa::path(
    post,
    path = "/api/v1/sync/conflicts/{id}/preview",
    tag = "sync-conflicts",
    summary = "Preview allowed conflict decisions for one source",
    params(ConflictScopeQuery, ("id" = String, Path)),
    responses(
        (status = 200, description = "Success", body = Preview),
        (status = 400, description = "Invalid request", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 401, description = "Authentication required", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 403, description = "Forbidden", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 404, description = "Not found", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 409, description = "Decision refused or stale", body = crate::api::rest::error_mapping::ApiErrorResponse),
    )
)]
pub async fn preview_conflict(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    RequireAuthenticated(auth_context): RequireAuthenticated,
    headers: HeaderMap,
    Query(query): Query<ConflictScopeQuery>,
    Path(id): Path<String>,
) -> impl IntoResponse {
    let request_context = build_request_context(&request_id, Some(auth_context), &headers);
    let provider = match load_source(&state, &request_context, query.provider_id).await {
        Ok(provider) => provider,
        Err(error) => return handle_app_error(error),
    };
    let Ok(id) = Uuid::parse_str(&id) else {
        return handle_app_error(AppError::Validation("invalid conflict id".into()));
    };
    let mut gate = match read_gate(&state, &request_context).await {
        Ok(gate) => gate,
        Err(error) => return handle_app_error(error),
    };
    let service = LiveConflictService::new(state.db_pool.clone());
    let scope = match service.conflict_scope(id, provider.domain_id).await {
        Ok(Some(scope)) => scope,
        Ok(None) => return handle_app_error(AppError::NotFound("Sync conflict not found".into())),
        Err(error) => return handle_app_error(error),
    };
    let Some(native) = InventoryEntity::from_target_key(&scope.target_entity) else {
        return handle_app_error(AppError::NotFound("Sync conflict not found".into()));
    };
    match object_visible(&mut gate, &state, native, scope.local_id).await {
        Ok(true) => {}
        Ok(false) => return handle_app_error(AppError::NotFound("Sync conflict not found".into())),
        Err(error) => return handle_app_error(error),
    }
    let (ceilings, _) = match object_ceilings(
        &state,
        &request_context,
        scope.domain_id,
        native,
        scope.local_id,
    )
    .await
    {
        Ok(value) => value,
        Err(error) => return handle_app_error(error),
    };
    if !ceilings.read {
        return handle_app_error(AppError::NotFound("Sync conflict not found".into()));
    }
    let actor_id = request_context.user_id;
    match service.preview(id, ceilings, actor_id).await {
        Ok(preview) => Json(preview).into_response(),
        Err(error) => handle_app_error(error),
    }
}

#[utoipa::path(
    post,
    path = "/api/v1/sync/conflicts/{id}/decisions",
    tag = "sync-conflicts",
    summary = "Apply a typed conflict decision for one source",
    request_body = DecisionRequest,
    params(ConflictScopeQuery, ("id" = String, Path)),
    responses(
        (status = 200, description = "Success", body = DecisionReceipt),
        (status = 400, description = "Invalid request", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 401, description = "Authentication required", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 403, description = "Forbidden", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 404, description = "Not found", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 409, description = "Decision refused or stale", body = crate::api::rest::error_mapping::ApiErrorResponse),
    )
)]
pub async fn decide_conflict(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    RequireAuthenticated(auth_context): RequireAuthenticated,
    headers: HeaderMap,
    Query(query): Query<ConflictScopeQuery>,
    Path(id): Path<String>,
    EnvelopeJson(payload): EnvelopeJson<DecisionRequest>,
) -> impl IntoResponse {
    let actor_kind = if auth_context.api_token_id.is_some() {
        "api_token"
    } else if auth_context.user_id.is_some() {
        "user"
    } else {
        "system"
    }
    .to_string();
    let request_context = build_request_context(&request_id, Some(auth_context), &headers);
    let provider = match load_source(&state, &request_context, query.provider_id).await {
        Ok(provider) => provider,
        Err(error) => return handle_app_error(error),
    };
    let Ok(id) = Uuid::parse_str(&id) else {
        return handle_app_error(AppError::Validation("invalid conflict id".into()));
    };
    let mut gate = match read_gate(&state, &request_context).await {
        Ok(gate) => gate,
        Err(error) => return handle_app_error(error),
    };
    let service = LiveConflictService::new(state.db_pool.clone());
    let decision_scope = match service
        .decision_scope(id, provider.domain_id, &payload)
        .await
    {
        Ok(Some(value)) => value,
        Ok(None) => return handle_app_error(AppError::NotFound("Sync conflict not found".into())),
        Err(error) => return handle_app_error(error),
    };
    let scope = decision_scope.object;
    let Some(native) = InventoryEntity::from_target_key(&scope.target_entity) else {
        return handle_app_error(AppError::NotFound("Sync conflict not found".into()));
    };
    match object_visible(&mut gate, &state, native, scope.local_id).await {
        Ok(true) => {}
        Ok(false) => return handle_app_error(AppError::NotFound("Sync conflict not found".into())),
        Err(error) => return handle_app_error(error),
    }
    // Every command, including a replay of a stored receipt, names the exact
    // object and evaluates the request's live action rights against it with the
    // resolved typed attributes. Missing attributes stay a refusal.
    let (ceilings, attributes) = match object_ceilings(
        &state,
        &request_context,
        scope.domain_id,
        native,
        scope.local_id,
    )
    .await
    {
        Ok(value) => value,
        Err(error) => return handle_app_error(error),
    };
    if !ceilings.read {
        return handle_app_error(AppError::NotFound("Sync conflict not found".into()));
    }
    if let Err(error) = state
        .services
        .policy_evaluation
        .ensure_access(
            &request_context,
            Action::Execute,
            ResourceType::Inventory,
            None,
        )
        .await
    {
        return handle_app_error(error);
    }
    if let Err(error) = require_object_decision(
        &state,
        &request_context,
        scope.local_id,
        payload.decision,
        attributes.as_ref(),
    )
    .await
    {
        return handle_app_error(error);
    }
    if let Some(receipt) = decision_scope.retired_unlink_receipt {
        return Json(receipt).into_response();
    }
    let actor_id = request_context.user_id;
    // The route's request snapshot only admits the call; the writer re-resolves
    // this principal against durable state at its own boundaries.
    let authority = DecisionAuthority::from_request(
        state.services.principal_authority.clone(),
        request_context,
    );
    match service
        .decide(
            state.redis.clone(),
            authority,
            id,
            &payload,
            ceilings,
            actor_id,
            &actor_kind,
        )
        .await
    {
        Ok(receipt) => Json(receipt).into_response(),
        Err(error) => handle_app_error(error),
    }
}
