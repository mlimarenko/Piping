use axum::{
    Extension, Json,
    extract::State,
    http::{HeaderMap, header},
    response::{IntoResponse, Response},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use uuid::Uuid;

use super::super::sources::source_policy_target;
use crate::api::connection_target_visibility::{
    InventoryReadPolicyContext, connection_target_visibility_for_request_policies,
};
use crate::api::middleware::error::handle_app_error;
use crate::api::middleware::request_id::RequestId;
use crate::api::rest::envelope_extractors::{Path, Query, RequireAuthenticated};
use crate::api::rest::request_context::{ObserverSnapshot, build_request_context, observer_snapshot};
use crate::api::rest::routes::custom_fields::CONTENT_TYPE_VIRTUAL_MACHINE;
use crate::api::rest::routes::inventory::association_access::{
    HostVisibility, resolve_inventory_type_read_predicate,
};
use crate::api::rest::routes::inventory::custom_field_instance_context;
use crate::api::sync_helpers::observe_bound_selection_source;
use crate::app::AppState;
use piping_sync::application::commit_authorisation::CommitPrincipal;
use piping_sync::application::netbox_provider_config::SourceCredentialRevision;
use piping_sync::domain::{
    InventoryEntity, MappingConfigDocument, MappingConfigurationStatus, MappingRef, Provider,
    ProviderType, SYNC_PROVIDER_CONSUMER_TYPE, SYNC_PROVIDER_FIELD_KEY_API_TOKEN, SourceEntity,
    SyncScope,
};
use piping_sync::infrastructure::persistence::local_inventory_target::{
    LocalInventoryCatalog, ProspectiveBlocker,
};
use piping_sync::infrastructure::persistence::local_inventory_target::bound_preview::{
    BoundPreviewRead, BoundPreviewRow, BoundPreviewSource, project, validate_rule,
    visible_bound_identities,
};
use piping_sync::infrastructure::persistence::repositories::mapping_configuration_repository::{
    MappingConfigurationScope, SqlxMappingConfigurationRepository,
};
use piping_sync::infrastructure::persistence::{
    MappingConfigurationRepository, SqlxProviderRepository,
};
use piping_inventory_domain::access_control::domain::{Action, Policy, ResourceType, VisibilityPredicate};
use piping_inventory_domain::custom_fields::application::CustomFieldWriteContext;
use piping_inventory_domain::errors::AppError;
use piping_inventory_domain::secrets::infrastructure::persistence::repositories::secret_repository::SqlxSecretRepository;
use piping_inventory_domain::shared::request_context::RequestContext;
use sqlx::{PgConnection, Postgres, Transaction};

#[derive(Deserialize)]
pub(crate) struct BoundPreviewQuery {
    limit: Option<usize>,
    offset: Option<usize>,
}

#[derive(Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum PreviewScope {
    VisibleBoundVirtualMachines,
}

#[derive(Serialize, utoipa::ToSchema)]
pub(crate) struct BoundPreviewResponse {
    scope: PreviewScope,
    mapping_version: String,
    items: Vec<BoundPreviewRow>,
    /// Number of visible bound VM decisions, not the source record count.
    total: usize,
    limit: usize,
    offset: usize,
}

/// Observe selection for bound and readable virtual machines in one saved rule.
/// This response never authorizes an apply or attests a source census.
#[utoipa::path(
    post,
    path = "/api/v1/sync/mapping-configurations/{id}/selection-preview",
    tag = "mapping-specs",
    params(
        ("id" = String, Path, description = "Exact '<logical_id>:<version_id>' mapping version"),
        ("limit" = Option<usize>, Query, description = "Maximum visible VM decisions to return"),
        ("offset" = Option<usize>, Query, description = "Visible VM decisions to skip"),
    ),
    responses(
        (status = 200, description = "Selection observation for visible bound VMs", body = BoundPreviewResponse),
        (status = "4XX", description = "Preview refused or stale", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = "5XX", description = "Preview observation unavailable", body = crate::api::rest::error_mapping::ApiErrorResponse),
    ),
)]
pub(crate) async fn preview_bound_selection(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    RequireAuthenticated(auth_context): RequireAuthenticated,
    headers: HeaderMap,
    Path(id): Path<String>,
    Query(query): Query<BoundPreviewQuery>,
) -> Response {
    let request = build_request_context(&request_id, Some(auth_context), &headers);
    match preview(&state, &request, &headers, &id, query).await {
        Ok(page) => ([(header::CACHE_CONTROL, "no-store")], Json(page)).into_response(),
        Err(error) => handle_app_error(error),
    }
}

async fn preview_access(
    state: &AppState,
    actor: &RequestContext,
    policies: Vec<Policy>,
    wants_cluster: bool,
) -> Result<
    (
        InventoryReadPolicyContext,
        VisibilityPredicate,
        VisibilityPredicate,
    ),
    AppError,
> {
    let at = chrono::Utc::now();
    let mut host = HostVisibility::from_decision(
        connection_target_visibility_for_request_policies(state, actor, &policies, at)?,
    );
    let policy = InventoryReadPolicyContext::for_request_policies(state, actor, policies, at)?;
    let vm = resolve_inventory_type_read_predicate(
        state,
        actor,
        &policy,
        &mut host,
        "virtualization.virtualmachine",
    )
    .await?;
    let cluster = if wants_cluster {
        resolve_inventory_type_read_predicate(
            state,
            actor,
            &policy,
            &mut host,
            "virtualization.cluster",
        )
        .await?
    } else {
        VisibilityPredicate::Never
    };
    Ok((policy, vm, cluster))
}

async fn preview(
    state: &AppState,
    request: &RequestContext,
    headers: &HeaderMap,
    id: &str,
    query: BoundPreviewQuery,
) -> Result<BoundPreviewResponse, AppError> {
    let reference = MappingRef::parse(id)?;
    let (mut tx, actor, policies) = authorization_snapshot(state, request, headers).await?;
    let (document, provider) = admit_version(state, &mut tx, &actor, &policies, reference).await?;
    let rule = validate_rule(&document)?;

    // Missing and unreadable bindings give the same answer before any credential
    // is decrypted. Keep the identities, not just their count, across provider I/O.
    let pre_identities = if rule.flavor == BoundPreviewSource::Proxmox {
        let (_pre_policy, pre_vm, pre_cluster) =
            preview_access(state, &actor, policies.clone(), rule.cluster.is_some()).await?;
        let pre_access = BoundPreviewRead {
            vm: &pre_vm,
            cluster: &pre_cluster,
            actor: &actor,
            policy: &state.services.policy_evaluation,
            policies: &policies,
        };
        let identities =
            visible_bound_identities(&mut tx, &rule, &pre_access, provider.domain_id).await?;
        Some(identities)
    } else {
        None
    };
    tx.rollback().await?;
    if pre_identities.as_ref().is_some_and(|ids| ids.is_empty()) {
        return Err(AppError::NotFound("sync.bound_preview:not_found".into()));
    }

    // Even a failed observation must not answer under the pre-I/O permissions.
    let observation = observe_bound_selection_source(
        state,
        &provider,
        &document,
        rule.source.clone(),
        rule.selected_id.as_deref(),
    )
    .await;
    let (mut tx, actor, policies) = revalidate_preview_version_and_provider(
        state, request, headers, reference, &document, &provider,
    )
    .await?;
    let (_read_policy, vm, cluster) =
        preview_access(state, &actor, policies.clone(), rule.cluster.is_some()).await?;
    let access = BoundPreviewRead {
        vm: &vm,
        cluster: &cluster,
        actor: &actor,
        policy: &state.services.policy_evaluation,
        policies: &policies,
    };
    // The fresh authorization snapshot must still see the same local binding
    // before an upstream observation error or a credential revision can be
    // disclosed. Missing/hidden and a rebound row are generic stale/not-found.
    if let Some(pre_identities) = pre_identities {
        let post_identities =
            visible_bound_identities(&mut tx, &rule, &access, provider.domain_id).await?;
        if post_identities != pre_identities {
            return Err(stale());
        }
    }
    let (observed, credential) = observation.map_err(safe_observation_error)?;
    ensure_current_credential_revision(&mut tx, provider.id, &credential).await?;
    let mut rows = project(&mut tx, &rule, &observed, &access).await?;
    tx.rollback().await?;
    ensure_current_document(
        state
            .repositories
            .sync_mapping_configurations
            .get_document(reference.logical_id, reference.version_id)
            .await?
            .as_ref(),
        &document,
    )?;

    rows.sort_unstable_by_key(|row| row.local_id);
    let total = rows.len();
    let limit = query.limit.unwrap_or(50).clamp(1, 100);
    let offset = query.offset.unwrap_or(0);
    Ok(BoundPreviewResponse {
        scope: PreviewScope::VisibleBoundVirtualMachines,
        mapping_version: reference.to_wire(),
        items: rows.into_iter().skip(offset).take(limit).collect(),
        total,
        limit,
        offset,
    })
}

async fn authorization_snapshot<'a>(
    state: &'a AppState,
    request: &RequestContext,
    headers: &HeaderMap,
) -> Result<(Transaction<'a, Postgres>, RequestContext, Vec<Policy>), AppError> {
    let ObserverSnapshot {
        tx,
        actor,
        policies,
        ..
    } = observer_snapshot(state, request, headers).await?;
    state
        .services
        .policy_evaluation
        .ensure_inventory_collection_access_with_policies(&actor, Action::Execute, &policies)?;
    Ok((tx, actor, policies))
}

async fn admit_version(
    state: &AppState,
    connection: &mut PgConnection,
    actor: &RequestContext,
    policies: &[Policy],
    reference: MappingRef,
) -> Result<(MappingConfigDocument, Provider), AppError> {
    let addresses = SqlxMappingConfigurationRepository::source_addresses_on(
        connection,
        MappingConfigurationScope {
            logical_id: Some(reference.logical_id),
            version_id: Some(reference.version_id),
            ..Default::default()
        },
    )
    .await?;
    let [(provider_id, domain_id)] = addresses.as_slice() else {
        return Err(version_not_found());
    };
    let (resource, attributes) = source_policy_target(*provider_id, Some(*domain_id));
    let policy = &state.services.policy_evaluation;
    policy
        .ensure_access_with_policies(
            actor,
            Action::Read,
            ResourceType::Inventory,
            Some(&resource),
            attributes.as_ref(),
            policies,
        )
        .map_err(|error| match error {
            AppError::Forbidden(_) => version_not_found(),
            other => other,
        })?;
    policy.ensure_access_with_policies(
        actor,
        Action::Execute,
        ResourceType::Inventory,
        Some(&resource),
        attributes.as_ref(),
        policies,
    )?;
    let document = SqlxMappingConfigurationRepository::read_document_on(connection, reference)
        .await?
        .filter(|doc| {
            doc.status == MappingConfigurationStatus::Active
                && doc.retired_at.is_none()
                && doc.source_provider_id == *provider_id
                && doc.source_domain_id == *domain_id
        })
        .ok_or_else(stale)?;
    // Read-preview is a separate capability from import activation. A Proxmox
    // provider is intentionally created disabled until discovery exists; this
    // route may observe its exact bound VM read-only, while scheduled apply
    // keeps its own activation guard. NetBox still needs an enabled provider.
    let provider = SqlxProviderRepository::read_provider_on(connection, *provider_id)
        .await?
        .filter(|source| {
            source.domain_id == *domain_id
                && (source.is_enabled || source.provider_type == ProviderType::Proxmox)
        })
        .ok_or_else(stale)?;
    Ok((document, provider))
}

fn version_not_found() -> AppError {
    AppError::NotFound("Mapping configuration version not found".into())
}

fn ensure_current_document(
    current: Option<&MappingConfigDocument>,
    pinned: &MappingConfigDocument,
) -> Result<(), AppError> {
    if current.is_some_and(|current| {
        current.status == MappingConfigurationStatus::Active
            && current.retired_at.is_none()
            && current.reference == pinned.reference
            && current.source_provider_id == pinned.source_provider_id
            && current.source_domain_id == pinned.source_domain_id
            && current.content_digest() == pinned.content_digest()
    }) {
        Ok(())
    } else {
        Err(stale())
    }
}

fn stale() -> AppError {
    AppError::Conflict("sync.bound_preview:stale".into())
}

fn safe_observation_error(error: AppError) -> AppError {
    match error {
        AppError::Validation(_) | AppError::NotFound(_) | AppError::MissingSecret(_) => {
            AppError::Validation("sync.bound_preview:unsupported_observation".into())
        }
        _ => AppError::External("sync.bound_preview:observation_unavailable".into()),
    }
}

/// Re-admit the immutable version, its provider and the actor after I/O.
///
/// Both preview intents use the same canonical owner, so a version or provider
/// change between the observation and the response is a single stale refusal.
async fn revalidate_preview_version_and_provider<'a>(
    state: &'a AppState,
    request: &RequestContext,
    headers: &HeaderMap,
    reference: MappingRef,
    document: &MappingConfigDocument,
    provider: &Provider,
) -> Result<(Transaction<'a, Postgres>, RequestContext, Vec<Policy>), AppError> {
    let (mut tx, actor, policies) = authorization_snapshot(state, request, headers).await?;
    let (checked, current_provider) =
        admit_version(state, &mut tx, &actor, &policies, reference).await?;
    ensure_current_document(Some(&checked), document)?;
    if current_provider.provider_type != provider.provider_type
        || current_provider.config != provider.config
    {
        return Err(stale());
    }
    Ok((tx, actor, policies))
}

/// Confirm the sealed credential revision still matches the observation.
async fn ensure_current_credential_revision(
    transaction: &mut Transaction<'_, Postgres>,
    provider_id: Uuid,
    credential: &SourceCredentialRevision,
) -> Result<(), AppError> {
    let current_revision = SqlxSecretRepository::read_consumer_credential_revision_on(
        transaction,
        SYNC_PROVIDER_CONSUMER_TYPE,
        provider_id,
        SYNC_PROVIDER_FIELD_KEY_API_TOKEN,
    )
    .await
    .map_err(safe_observation_error)?;
    if !current_revision.is_some_and(|current| {
        current.secret_id() == credential.secret_id
            && current.revision() == credential.revision.as_str()
    }) {
        return Err(stale());
    }
    Ok(())
}

/// The strict address-level native authority check used before and after I/O.
///
/// `ensure_inventory_collection_access_with_policies` is the same owner the
/// request snapshot uses for EXECUTE. It requires a global inventory grant, so a
/// restricted PAT/ABAC grant that is only decidable from the postimage attributes
/// does not pass here; the exact postimage gate runs later. No new access is
/// introduced.
fn ensure_native_address_authority(
    state: &AppState,
    actor: &RequestContext,
    policies: &[Policy],
) -> Result<(), AppError> {
    let denied = || AppError::Forbidden("sync.prospective_preview:authority_unconfirmed".into());
    state
        .services
        .policy_evaluation
        .ensure_inventory_collection_access_with_policies(actor, Action::Read, policies)
        .map_err(|_| denied())?;
    state
        .services
        .policy_evaluation
        .ensure_inventory_collection_access_with_policies(actor, Action::Create, policies)
        .map_err(|_| denied())?;
    Ok(())
}

/// The explicit source identity of one prospective create.
#[derive(Serialize, utoipa::ToSchema)]
pub(crate) struct ProspectiveSourceIdentity {
    domain_id: Uuid,
    source_entity: String,
    external_id: String,
}

/// A read-only preview of creating exactly one new native VM from one explicit
/// QEMU VMID.
///
/// `action = "create"` states only that the shared planner found no blocker and
/// the caller currently holds native CREATE. It is not an import, a binding, an
/// activation or a promise that a later write will succeed unchanged.
#[derive(Serialize, utoipa::ToSchema)]
pub(crate) struct ProspectiveCreatePreviewResponse {
    intent: String,
    mapping_version: String,
    source: ProspectiveSourceIdentity,
    target_entity: String,
    target_id: Option<Uuid>,
    action: String,
    plan_digest: Option<String>,
    fields: Value,
    blockers: Vec<ProspectiveBlocker>,
}

#[derive(Debug)]
struct ProspectiveRule {
    source: SourceEntity,
    selected_id: String,
}

fn prospective_unsupported() -> AppError {
    AppError::Validation("sync.prospective_preview:unsupported_rule".into())
}

/// The prospective intent is narrower than a general pull: one enabled PVE QEMU
/// mapping to the native VM target, one exact `include_ids` VMID, no predicates
/// and no other entity mapping. Field mappings are left to the shared planner,
/// which owns their native validators and blockers.
fn validate_prospective_rule(config: &MappingConfigDocument) -> Result<ProspectiveRule, AppError> {
    config
        .target_sync_request()
        .ensure_supported_for(SyncScope::Snapshot)
        .map_err(|_| prospective_unsupported())?;
    if config.selection.is_none()
        || config.status != MappingConfigurationStatus::Active
        || config.retired_at.is_some()
        || config.absence_policy.removes_source_owned_units()
    {
        return Err(prospective_unsupported());
    }
    let mut enabled = config
        .entity_mappings
        .iter()
        .filter(|mapping| mapping.enabled);
    let Some(mapping) = enabled.next() else {
        return Err(prospective_unsupported());
    };
    if enabled.next().is_some()
        || InventoryEntity::from_target_key(&mapping.target_entity)
            != Some(InventoryEntity::VirtualMachine)
        || mapping.target_entity != InventoryEntity::VirtualMachine.target_key()
        || mapping.source_entity != "pve.qemu-vms"
        || mapping.mapping_config_logical_id != config.reference.logical_id
        || mapping.mapping_config_version_id != config.reference.version_id
    {
        return Err(prospective_unsupported());
    }
    if config
        .field_mappings
        .iter()
        .any(|field| field.entity_mapping_id != mapping.id)
    {
        return Err(prospective_unsupported());
    }
    let source = SourceEntity::new("pve.qemu-vms").map_err(|_| prospective_unsupported())?;
    let selection = config
        .selection
        .as_ref()
        .ok_or_else(prospective_unsupported)?;
    if selection.filters.len() != 1 {
        return Err(prospective_unsupported());
    }
    let Some(object_selection) = selection.filters.get(&source) else {
        return Err(prospective_unsupported());
    };
    if !object_selection.exclude_ids.is_empty()
        || !object_selection.include.is_empty()
        || !object_selection.exclude.is_empty()
    {
        return Err(prospective_unsupported());
    }
    let mut ids = object_selection.include_ids.iter();
    let Some(id) = ids.next() else {
        return Err(prospective_unsupported());
    };
    let Ok(vmid) = id.parse::<u64>() else {
        return Err(prospective_unsupported());
    };
    if ids.next().is_some() || vmid == 0 || id != &vmid.to_string() {
        return Err(prospective_unsupported());
    }
    Ok(ProspectiveRule {
        source,
        selected_id: vmid.to_string(),
    })
}

/// Read-only first-projection preview. It performs no write, creates no sync
/// job, binds nothing and does not change provider enablement or schedules.
#[utoipa::path(
    post,
    path = "/api/v1/sync/mapping-configurations/{id}/prospective-create-preview",
    tag = "mapping-specs",
    params(
        ("id" = String, Path, description = "Exact '<logical_id>:<version_id>' mapping version"),
    ),
    responses(
        (status = 200, description = "Read-only prospective create plan or blockers", body = ProspectiveCreatePreviewResponse),
        (status = 403, description = "Source read or native CREATE denied", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 404, description = "Mapping version not found", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = 409, description = "Stale version, credential or occupied identity", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = "4XX", description = "Preview refused", body = crate::api::rest::error_mapping::ApiErrorResponse),
    ),
)]
pub(crate) async fn preview_prospective_create(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    RequireAuthenticated(auth_context): RequireAuthenticated,
    headers: HeaderMap,
    Path(id): Path<String>,
) -> Response {
    let request = build_request_context(&request_id, Some(auth_context), &headers);
    match prospective_preview(&state, &request, &headers, &id).await {
        Ok(page) => ([(header::CACHE_CONTROL, "no-store")], Json(page)).into_response(),
        Err(error) => handle_app_error(error),
    }
}

async fn prospective_preview(
    state: &AppState,
    request: &RequestContext,
    headers: &HeaderMap,
    id: &str,
) -> Result<ProspectiveCreatePreviewResponse, AppError> {
    let reference = MappingRef::parse(id)?;
    let catalog = LocalInventoryCatalog::new(state.db_pool.clone());

    // Pre-I/O admission. Version/source/actor and the unconditional native
    // READ/CREATE gates run before any provider call; a conditional object grant
    // that cannot be confirmed from the address alone is refused, not guessed.
    let (mut tx, actor, policies) = authorization_snapshot(state, request, headers).await?;
    let (document, provider) = admit_version(state, &mut tx, &actor, &policies, reference).await?;
    if provider.provider_type != ProviderType::Proxmox {
        return Err(AppError::Validation(
            "sync.prospective_preview:unsupported_provider".into(),
        ));
    }
    let rule = validate_prospective_rule(&document)?;
    // Strict address-level native READ/CREATE before any provider call.
    ensure_native_address_authority(state, &actor, &policies)?;
    // Occupancy and history are confirmed by their owners from only the durable
    // domain, kind and opaque id. No provider call happens for a taken or
    // denied identity.
    catalog
        .ensure_prospective_identity_available(
            &mut tx,
            document.source_domain_id,
            rule.source.as_str(),
            &rule.selected_id,
        )
        .await?;
    tx.rollback().await?;

    // The single addressed read is the bounded PVE GET reader already used by
    // the bound preview. It is not a traversal and creates no census claim.
    let observation = observe_bound_selection_source(
        state,
        &provider,
        &document,
        rule.source.clone(),
        Some(rule.selected_id.as_str()),
    )
    .await;

    // Re-admit the same immutable version, provider and actor after I/O.
    let (mut tx, actor, policies) = revalidate_preview_version_and_provider(
        state, request, headers, reference, &document, &provider,
    )
    .await?;
    // Current address-level native authority before any result or observation
    // error code. A revocation during I/O must not surface as a blocked plan,
    // a stale/credential code or an upstream-observation code.
    ensure_native_address_authority(state, &actor, &policies)?;
    let (observed, credential) = observation.map_err(safe_observation_error)?;
    ensure_current_credential_revision(&mut tx, provider.id, &credential).await?;
    let mut preview = catalog
        .preview_prospective_create(&mut tx, &document, &observed)
        .await?;
    tx.rollback().await?;
    ensure_current_document(
        state
            .repositories
            .sync_mapping_configurations
            .get_document(reference.logical_id, reference.version_id)
            .await?
            .as_ref(),
        &document,
    )?;

    // The native required-custom-field owner is authoritative. Its applicability
    // context and authored values come from the unprojected native CREATE
    // postimage; the per-type authority projection deliberately omits
    // custom_field_data. Only a validation refusal is a product blocker; any
    // storage or backend failure is an operational error, never a promised
    // blocker. A blocked plan loses every field that could seed a confirmation.
    if preview.creatable && preview.target_id.is_some() {
        let custom_fields = preview
            .native_attributes
            .get("custom_field_data")
            .and_then(Value::as_object)
            .cloned()
            .unwrap_or_default();
        let site_id = preview
            .native_attributes
            .get("site_id")
            .and_then(Value::as_str)
            .and_then(|value| Uuid::parse_str(value).ok());
        let role_id = preview
            .native_attributes
            .get("role_id")
            .and_then(Value::as_str)
            .and_then(|value| Uuid::parse_str(value).ok());
        let applicability = custom_field_instance_context(state, site_id, role_id, None).await?;
        match state
            .services
            .custom_field_values
            .write_for_entity_token(
                CONTENT_TYPE_VIRTUAL_MACHINE,
                &custom_fields,
                CustomFieldWriteContext {
                    applicability,
                    require_complete: true,
                    ..Default::default()
                },
            )
            .await
        {
            Ok(_) => {}
            Err(AppError::Validation(_) | AppError::ValidationFields(_)) => {
                preview.creatable = false;
                preview.target_id = None;
                preview.plan_digest = None;
                preview.fields = serde_json::Map::new();
                preview.blockers = vec![ProspectiveBlocker {
                    code: "custom_field_blocked".into(),
                    field: None,
                }];
            }
            Err(_) => {
                return Err(AppError::Internal(
                    "sync.prospective_preview:custom_field_unavailable".into(),
                ));
            }
        }
    }

    // The exact planned postimage is checked independently for CREATE and for
    // read access. A blocked plan has no postimage and returns no id, fields or
    // authority attributes.
    if preview.creatable
        && let Some(target_id) = preview.target_id
    {
        let principal = CommitPrincipal::from(actor);
        state
            .services
            .principal_authority
            .ensure_mutation_allowed(
                &principal,
                Action::Create,
                target_id,
                &preview.create_attributes,
            )
            .await?;
        state
            .services
            .principal_authority
            .ensure_reference_read(&principal, target_id, &preview.create_attributes)
            .await?;
    }

    let target_id = preview.target_id;
    let action = if preview.creatable {
        "create"
    } else {
        "blocked"
    };
    Ok(ProspectiveCreatePreviewResponse {
        intent: "prospective_create".into(),
        mapping_version: reference.to_wire(),
        source: ProspectiveSourceIdentity {
            domain_id: document.source_domain_id,
            source_entity: rule.source.as_str().to_owned(),
            external_id: rule.selected_id,
        },
        target_entity: InventoryEntity::VirtualMachine.target_key().to_owned(),
        target_id,
        action: action.into(),
        plan_digest: preview.plan_digest,
        fields: Value::Object(preview.fields),
        blockers: preview.blockers,
    })
}
