use axum::{
    Extension, Json,
    extract::State,
    http::HeaderMap,
    response::{IntoResponse, Response},
};
use serde::Serialize;
use uuid::Uuid;

use crate::api::access_control_helpers::build_policy_evaluation_service;
use crate::api::middleware::auth::AuthContext;
use crate::api::middleware::error::handle_app_error;
use crate::api::middleware::request_id::RequestId;
use crate::api::rest::envelope_extractors::Path;
use crate::api::rest::request_context::build_request_context;
use crate::api::rest::routes::sources::ensure_source_resource;
use crate::api::sync_helpers::build_source_service;
use crate::app::AppState;
use piping_inventory_domain::access_control::domain::{Action, ResourceType};
use piping_inventory_domain::errors::AppError;
use piping_sync::domain::{ProviderType, ProxmoxPreflight, SourceConnectionValidation};

#[derive(Serialize, utoipa::ToSchema)]
pub struct ProviderValidationResponse {
    id: Uuid,
    provider_type: ProviderType,
    valid: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    preflight: Option<ProxmoxPreflight>,
    #[serde(skip_serializing_if = "Option::is_none")]
    access_coverage_note: Option<&'static str>,
}

/// Validate provider connection settings.
#[utoipa::path(
    post,
    path = "/api/v1/providers/{id}/validate",
    tag = "providers",
    params(
        ("id" = String, Path, description = "Provider id"),
    ),
    responses(
        (status = 200, description = "Provider connection is valid", body = ProviderValidationResponse),
        (status = "4XX", description = "Provider validation request was rejected", body = crate::api::rest::error_mapping::ApiErrorResponse),
        (status = "5XX", description = "Provider validation failed", body = crate::api::rest::error_mapping::ApiErrorResponse),
    ),
)]
pub async fn validate_provider(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    auth_context: Option<Extension<AuthContext>>,
    headers: HeaderMap,
    Path(provider_id): Path<String>,
) -> Response {
    let request_context = build_request_context(&request_id, auth_context, &headers);
    let policy_service = build_policy_evaluation_service(&state);
    if let Err(error) = policy_service
        .ensure_access(
            &request_context,
            Action::Execute,
            ResourceType::Inventory,
            None,
        )
        .await
    {
        return handle_app_error(error).into_response();
    }
    let provider_id = match Uuid::parse_str(&provider_id) {
        Ok(value) => value,
        Err(error) => {
            return handle_app_error(AppError::Validation(format!(
                "Invalid provider id: {error}"
            )))
            .into_response();
        }
    };

    let source_service = build_source_service(&state);
    let provider = match source_service.get_source(provider_id).await {
        Ok(Some(provider)) => provider,
        Ok(None) => {
            return handle_app_error(AppError::NotFound("Provider not found".to_string()))
                .into_response();
        }
        Err(error) => return handle_app_error(error).into_response(),
    };
    // The check resolves the stored token and dials the configured source, so it
    // authorizes the canonical source target — the persisted provider and its
    // durable domain — for both the read and the execute action first. This
    // handler owns that gate: the MCP `providers.validate_provider` endpoint
    // re-dispatches here, and no other caller reaches the service check.
    for action in [Action::Read, Action::Execute] {
        if let Err(error) = ensure_source_resource(
            &state,
            &request_context,
            provider.id,
            action,
            Some(provider.domain_id),
        )
        .await
        {
            return handle_app_error(error).into_response();
        }
    }
    let validation = match source_service.validate_source_connection(provider_id).await {
        Ok(value) => value,
        Err(error) => return handle_app_error(error).into_response(),
    };
    let response = match validation {
        SourceConnectionValidation::Connected(source) => ProviderValidationResponse {
            id: source.id,
            provider_type: source.provider_type,
            valid: true,
            preflight: None,
            access_coverage_note: None,
        },
        SourceConnectionValidation::Proxmox {
            provider,
            preflight,
        } => ProviderValidationResponse {
            id: provider.id,
            provider_type: provider.provider_type,
            valid: true,
            preflight: Some(preflight),
            access_coverage_note: Some(
                "The selected node Sys.Audit and VM VM.Audit are observed for exactly the node and VM named in verified_scope. This does not prove VM existence, type, node ownership, pool/tag/cluster-wide coverage, full census, or write rights.",
            ),
        },
    };
    Json(response).into_response()
}
