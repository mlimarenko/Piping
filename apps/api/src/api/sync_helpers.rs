use std::sync::Arc;

use tokio::sync::Mutex;

use crate::app::AppState;
use piping_inventory_domain::config::NetboxConfig;
use piping_inventory_domain::config::constants::SYNC_LOCK_TTL_SECONDS;
use piping_inventory_domain::errors::AppError;
use piping_sync::application::{
    InventoryPullRunner, InventoryPullService, SourceService,
    inventory_pull::{
        collect_selected_snapshot, read_bound_record, select_bound_page, select_bound_record,
    },
    netbox_provider_config::{ProviderGenerationBinding, SourceCredentialRevision},
};
use piping_sync::domain::{
    InventorySource, LocalInventoryCatalogView, MappingConfigDocument, Provider, ProviderType,
    SYNC_PROVIDER_FIELD_KEY_API_TOKEN, SourceEntity, SourceReadOneRequest, SourceRecordId,
    inventory_sync::SelectedPullSnapshot, parse_custom_provider_config,
    parse_proxmox_provider_config,
};
use piping_sync::infrastructure::netbox::{
    NetboxClient, NetboxRepository, NetboxResourceRegistry, NetboxSchemaProvider,
};
use piping_sync::infrastructure::persistence::local_inventory_target::LocalInventoryCatalog;
use piping_sync::infrastructure::persistence::{
    ProviderRepository, SqlxMappingConfigurationRepository, SqlxOutboundEventRepository,
    SqlxProviderRepository, SqlxSourceRuntimeRepository,
};
use piping_sync::infrastructure::providers::{NetboxInventorySource, ProxmoxInventorySource};

pub fn build_source_service(
    state: &AppState,
) -> Arc<
    SourceService<
        SqlxProviderRepository,
        SqlxSourceRuntimeRepository,
        SqlxOutboundEventRepository,
        SqlxMappingConfigurationRepository,
        piping_inventory_domain::secrets::infrastructure::persistence::SqlxSecretRepository,
    >,
> {
    state.services.source_service.clone()
}

pub async fn build_netbox_registry_for_provider(
    state: &AppState,
    provider: &Provider,
) -> Result<Arc<NetboxResourceRegistry>, AppError> {
    let config = state
        .services
        .source_service
        .resolve_netbox_config_for_provider(provider)
        .await?;
    build_netbox_registry(state, config).await
}

/// Dispatch to the correct registry builder based on provider type.
///
/// - NetBox: fetches and parses the live OpenAPI schema from the NetBox instance.
/// - Custom: returns an empty registry; resource discovery is not yet supported.
/// - Proxmox: returns an empty registry; discovery is owned separately and this
///   read-only transport does not advertise a catalogue.
pub async fn build_registry_for_provider(
    state: &AppState,
    provider: &Provider,
) -> Result<Arc<NetboxResourceRegistry>, AppError> {
    match provider.provider_type {
        ProviderType::Netbox => build_netbox_registry_for_provider(state, provider).await,
        ProviderType::Custom => {
            let _ = parse_custom_provider_config(&provider.config).map_err(AppError::Validation)?;
            Ok(Arc::new(NetboxResourceRegistry::empty()))
        }
        ProviderType::Proxmox => {
            let _ = piping_sync::domain::parse_proxmox_provider_config(&provider.config)
                .map_err(AppError::Validation)?;
            Ok(Arc::new(NetboxResourceRegistry::empty()))
        }
    }
}

pub async fn refresh_netbox_registry_for_provider(
    state: &AppState,
    provider: &Provider,
) -> Result<Arc<NetboxResourceRegistry>, AppError> {
    let config = state
        .services
        .source_service
        .resolve_netbox_config_for_provider(provider)
        .await?;
    let cache = Arc::new(Mutex::new(state.redis.clone()));
    let schema_provider = NetboxSchemaProvider::new_with_cache(config, cache);
    let schema = schema_provider.refresh_schema().await?;
    Ok(Arc::new(NetboxResourceRegistry::from_schema(schema)?))
}

pub async fn invalidate_netbox_registry_cache_for_provider(
    state: &AppState,
    provider: &Provider,
) -> Result<(), AppError> {
    let config = state
        .services
        .source_service
        .resolve_netbox_config_for_provider(provider)
        .await?;
    let cache = Arc::new(Mutex::new(state.redis.clone()));
    let schema_provider = NetboxSchemaProvider::new_with_cache(config, cache);
    schema_provider.invalidate_cache().await
}

pub(crate) async fn build_netbox_registry(
    state: &AppState,
    netbox_config: NetboxConfig,
) -> Result<Arc<NetboxResourceRegistry>, AppError> {
    let cache = Arc::new(Mutex::new(state.redis.clone()));
    let schema_provider = NetboxSchemaProvider::new_with_cache(netbox_config, cache);
    let schema = schema_provider.get_schema().await?;
    Ok(Arc::new(NetboxResourceRegistry::from_schema(schema)?))
}

pub(crate) async fn build_netbox_sample_source(
    state: &AppState,
    provider: &Provider,
) -> Result<(NetboxClient, Arc<NetboxResourceRegistry>), AppError> {
    let config = state
        .services
        .source_service
        .resolve_netbox_config_for_provider(provider)
        .await?;
    let client = NetboxClient::from_config(&config)?;
    // Discovery cache entries describe a base URL, not this connection's authority.
    let schema = client.get_sample_schema().await?;
    let registry = Arc::new(NetboxResourceRegistry::from_schema(schema)?);
    Ok((client, registry))
}

fn netbox_inventory_source(
    config: &NetboxConfig,
    registry: &Arc<NetboxResourceRegistry>,
    domain_id: uuid::Uuid,
    approved: Vec<SourceEntity>,
) -> Result<NetboxInventorySource, AppError> {
    let repository = NetboxRepository::new(NetboxClient::from_config(config)?, registry.clone());
    NetboxInventorySource::new(repository, registry, domain_id, approved, config.page_size)
}

pub(crate) async fn observe_link_source(
    state: &AppState,
    provider: &Provider,
    entity: SourceEntity,
    external_id: &str,
) -> Result<piping_sync::domain::SourceRecord, AppError> {
    let resolved = state
        .services
        .source_service
        .resolve_netbox_source_for_provider(provider)
        .await?;
    let config = resolved.config;
    let schema = NetboxSchemaProvider::new(config.clone())
        .get_schema()
        .await?;
    let registry = Arc::new(NetboxResourceRegistry::from_schema(schema)?);
    let source =
        netbox_inventory_source(&config, &registry, provider.domain_id, vec![entity.clone()])?;
    source
        .read_one(&SourceReadOneRequest {
            entity,
            id: SourceRecordId::new(external_id.to_owned())?,
            fields: Default::default(),
        })
        .await?
        .ok_or_else(|| AppError::NotFound("Sync source record not found".into()))
}

/// Observe only the resource admitted by the native preview. This is not an
/// inventory traversal receipt and never resolves the apply/worker services.
pub(crate) async fn observe_bound_selection_source(
    state: &AppState,
    provider: &Provider,
    document: &MappingConfigDocument,
    entity: SourceEntity,
    selected_id: Option<&str>,
) -> Result<(SelectedPullSnapshot, SourceCredentialRevision), AppError> {
    match provider.provider_type {
        ProviderType::Netbox => {
            if entity.as_str() != "virtualization.virtual-machines" {
                return Err(AppError::Validation(
                    "sync.bound_preview:unsupported_source".into(),
                ));
            }
            let resolved = state
                .services
                .source_service
                .resolve_netbox_source_for_provider(provider)
                .await?;
            let credential = resolved.sealed_credential()?.clone();
            let config = resolved.config;
            let schema = NetboxSchemaProvider::new(config.clone())
                .get_schema()
                .await?;
            let registry = Arc::new(NetboxResourceRegistry::from_schema(schema)?);
            let source =
                netbox_inventory_source(&config, &registry, provider.domain_id, vec![entity])?;
            Ok((
                collect_selected_snapshot(&source, document).await?,
                credential,
            ))
        }
        ProviderType::Proxmox => {
            if entity.as_str() != "pve.qemu-vms" {
                return Err(AppError::Validation(
                    "sync.bound_preview:unsupported_source".into(),
                ));
            }
            // A disabled Proxmox provider is admitted only by this read-preview
            // path. The token must still be the current sealed credential; the
            // caller re-checks its revision after this observation.
            let (source, credential) = state
                .repositories
                .sync_providers
                .read_provider_with_credential(provider.id, SYNC_PROVIDER_FIELD_KEY_API_TOKEN)
                .await?
                .ok_or_else(|| AppError::NotFound("Provider not found".into()))?;
            if source.provider_type != ProviderType::Proxmox
                || source.domain_id != provider.domain_id
                || source.config != provider.config
            {
                return Err(AppError::Conflict(
                    "Provider changed during the read-preview observation".into(),
                ));
            }
            let credential = credential.ok_or_else(|| {
                AppError::Validation("Proxmox token secret is not configured".into())
            })?;
            let revision = SourceCredentialRevision {
                secret_id: credential.secret_id(),
                revision: credential.revision().to_string(),
            };
            let config =
                parse_proxmox_provider_config(&source.config).map_err(AppError::Validation)?;
            let source = ProxmoxInventorySource::new(provider.domain_id, config, credential);
            let snapshot = match selected_id {
                Some(selected_id) => {
                    let record = read_bound_record(&source, document, &entity, selected_id).await?;
                    select_bound_record(document, record)?
                }
                None => {
                    // The page is one bounded list GET; each returned row is
                    // evaluated by the common selection and then filtered by the
                    // caller's per-row binding visibility. No config fan-out.
                    let page = source.fetch_page(&entity, None).await?;
                    select_bound_page(document, entity, page.records)?
                }
            };
            Ok((snapshot, revision))
        }
        ProviderType::Custom => Err(AppError::Validation(
            "sync.bound_preview:unsupported_source".into(),
        )),
    }
}

/// Build the object-safe pull runner for one provider.
pub async fn build_inventory_pull_runner(
    state: &AppState,
    provider: &Provider,
) -> Result<Arc<dyn InventoryPullRunner>, AppError> {
    match provider.provider_type {
        ProviderType::Netbox => build_netbox_inventory_pull_runner(state, provider).await,
        ProviderType::Proxmox => build_proxmox_inventory_pull_runner(state, provider).await,
        ProviderType::Custom => Err(AppError::Validation(
            "Local inventory pull requires a NetBox or Proxmox source".into(),
        )),
    }
}

async fn build_netbox_inventory_pull_runner(
    state: &AppState,
    provider: &Provider,
) -> Result<Arc<dyn InventoryPullRunner>, AppError> {
    let resolved = state
        .services
        .source_service
        .resolve_netbox_source_for_provider(provider)
        .await?;
    let binding = if provider.is_enabled && resolved.credential.is_some() {
        Some(ProviderGenerationBinding::capture(provider, &resolved)?)
    } else {
        None
    };
    let config = resolved.config;
    let registry = build_netbox_registry(state, config.clone()).await?;
    // Optional plugin capability, resolved from the same canonical registry the
    // core manifest is validated against. An absent plugin contributes no
    // namespace; a declared plugin with an unsupported shape fails here with
    // the exact field instead of silently shrinking the pull.
    let dataflow =
        piping_sync::infrastructure::providers::netbox_dataflow_source::resolve_capability(
            &registry,
        )?;
    let target = LocalInventoryCatalog::new(state.db_pool.clone())
        .with_generation_authority(state.services.source_service.clone());
    let approved = target
        .resources()
        .into_iter()
        .map(|resource| resource.source_entity)
        .collect();
    let source = netbox_inventory_source(&config, &registry, provider.domain_id, approved)?
        .with_dataflow_capability(&registry, dataflow)?;
    let source = match binding {
        Some(binding) => source.bind_generation(binding)?,
        None => source,
    };
    Ok(Arc::new(InventoryPullService::new(
        state.repositories.sync_mapping_configurations.clone(),
        state.repositories.sync_jobs.clone(),
        source,
        target,
        state.redis.clone(),
        SYNC_LOCK_TTL_SECONDS as usize,
        state.services.principal_authority.clone(),
    )))
}

/// Build the addressed Proxmox ExistingOnly runner from one atomic read of the
/// current provider row and credential. The adapter itself builds the bound
/// revision from those same bytes; no caller can attach a revision to another
/// adapter. The secret value is never formatted or logged.
async fn build_proxmox_inventory_pull_runner(
    state: &AppState,
    provider: &Provider,
) -> Result<Arc<dyn InventoryPullRunner>, AppError> {
    if !provider.is_enabled {
        return Err(AppError::Conflict(
            "sync.source_disabled: a disabled Proxmox source cannot run a pull".into(),
        ));
    }
    let (current, credential) = state
        .repositories
        .sync_providers
        .read_provider_with_credential(provider.id, SYNC_PROVIDER_FIELD_KEY_API_TOKEN)
        .await?
        .ok_or_else(|| AppError::NotFound("Provider not found".into()))?;
    if current.provider_type != ProviderType::Proxmox
        || current.domain_id != provider.domain_id
        || current.config != provider.config
    {
        return Err(AppError::Conflict(
            "Provider changed during the pull admission".into(),
        ));
    }
    if !current.is_enabled {
        return Err(AppError::Conflict(
            "sync.source_disabled: a disabled Proxmox source cannot run a pull".into(),
        ));
    }
    let credential = credential
        .ok_or_else(|| AppError::Validation("Proxmox token secret is not configured".into()))?;
    let source = ProxmoxInventorySource::new_bound_vm(&current, credential)?;
    // No traversal generation authority: the commit revalidates the addressed
    // observation pin, not a fake source generation binding.
    let target = LocalInventoryCatalog::new(state.db_pool.clone());
    Ok(Arc::new(InventoryPullService::new(
        state.repositories.sync_mapping_configurations.clone(),
        state.repositories.sync_jobs.clone(),
        source,
        target,
        state.redis.clone(),
        SYNC_LOCK_TTL_SECONDS as usize,
        state.services.principal_authority.clone(),
    )))
}

pub fn build_pull_schedule_service(
    state: &AppState,
) -> piping_sync::application::pull_schedule::PullScheduleService {
    use piping_sync::application::pull_schedule::PullScheduleService;
    use piping_sync::infrastructure::persistence::SqlxPullScheduleRepository;
    PullScheduleService::new(
        SqlxPullScheduleRepository::new(state.db_pool.clone()),
        state.repositories.sync_providers.clone(),
        state.repositories.sync_mapping_configurations.clone(),
        state.services.principal_authority.clone(),
    )
}

/// The local inventory catalogue served by the target-resource routes.
///
pub fn local_inventory_catalog(
    state: &AppState,
) -> Result<Arc<dyn LocalInventoryCatalogView>, AppError> {
    Ok(Arc::new(LocalInventoryCatalog::new(state.db_pool.clone())))
}

/// The source generation the currently configured area would seal for the last
/// applied traversal of one mapping.
///
/// A census receipt carries the generation its worker applied. It describes the
/// currently configured source only while that generation still equals the one
/// sealed from the provider, the credential revision the secret owner resolves
/// now, the immutable mapping version and the newest applied manifest and
/// optional-namespace capability. Every input is owner data the application
/// already holds: no provider request is made, and no external access scope is
/// guessed or hashed.
///
/// `None` means the current bounds cannot be proven — a missing or retired
/// mapping, a disabled or unsealed source, a non-`pull_only` mode, no completed
/// traversal, or statistics this build cannot read. It never means "unchanged".
pub(crate) async fn current_source_generation(
    state: &AppState,
    provider_id: uuid::Uuid,
    mapping_version: &str,
) -> Result<Option<piping_sync::domain::SourceGeneration>, AppError> {
    use piping_sync::domain::{
        CommitOrigin, InventoryCommitStats, MappingConfigurationStatus, MappingRef,
        seal_observed_source_generation,
    };
    use piping_sync::infrastructure::persistence::{
        MappingConfigurationRepository, SyncJobRepository,
    };

    let Ok(reference) = MappingRef::parse(mapping_version) else {
        return Ok(None);
    };
    if reference.to_wire() != mapping_version {
        return Ok(None);
    }
    let Some(provider) = state
        .services
        .source_service
        .get_source(provider_id)
        .await?
    else {
        return Ok(None);
    };
    // Only a NetBox pull has a sealed source generation. A Proxmox or custom
    // transport keeps its own metadata and must not be resolved through the
    // NetBox config or token field.
    if provider.provider_type != ProviderType::Netbox {
        return Ok(None);
    }
    let Some(document) = state
        .repositories
        .sync_mapping_configurations
        .get_document(reference.logical_id, reference.version_id)
        .await?
    else {
        return Ok(None);
    };
    if document.status != MappingConfigurationStatus::Active
        || document.reference != reference
        || document.source_provider_id != provider.id
        || document.source_domain_id != provider.domain_id
    {
        return Ok(None);
    }
    let resolved = match state
        .services
        .source_service
        .resolve_provider_credential_revision(provider.id, SYNC_PROVIDER_FIELD_KEY_API_TOKEN)
        .await
    {
        Ok(Some(revision)) => revision,
        Ok(None) => return Ok(None),
        Err(error) => return Err(error),
    };
    let binding = match ProviderGenerationBinding::from_revision(&provider, resolved) {
        Ok(binding) => binding,
        Err(AppError::Validation(_) | AppError::Conflict(_)) => return Ok(None),
        Err(error) => return Err(error),
    };
    let Some(job) = state
        .repositories
        .sync_jobs
        .latest_applied_traversal(provider_id, mapping_version)
        .await?
    else {
        return Ok(None);
    };
    let Ok(stats) = serde_json::from_value::<InventoryCommitStats>(job.stats) else {
        return Ok(None);
    };
    let Some(CommitOrigin::LiveTraversal { receipt }) = stats.origin else {
        return Ok(None);
    };
    match seal_observed_source_generation(
        &binding,
        &document,
        receipt.traversed(),
        receipt.withheld(),
        stats.source_capability.as_deref(),
    ) {
        Ok(generation) => Ok(Some(generation)),
        Err(AppError::Validation(_)) => Ok(None),
        Err(error) => Err(error),
    }
}
