//! Unified object responsibility (owner / owner-group + contact assignments) API
//! (`PIP-371`, `PIP-372`).
//!
//! Ownership is strictly organizational metadata separate from tenancy and ACL:
//! `owner_id` never grants read/write permissions on its own.

use axum::{
    Extension, Json,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::IntoResponse,
};
use serde::{Deserialize, Serialize};
use sqlx::Row;
use uuid::Uuid;

use crate::api::middleware::auth::AuthContext;
use crate::api::middleware::error::handle_app_error;
use crate::api::middleware::request_id::RequestId;
use crate::api::permission_helpers::ensure_access;
use crate::api::rest::envelope_extractors::{EnvelopeJson, Path, Query, RequireAuthenticated};
use crate::api::rest::request_context::build_request_context;
use crate::api::rest::routes::inventory::mutation_access::MutationAccess;
use crate::app::AppState;
use piping_inventory_domain::access_control::domain::{Action, ResourceType};
use piping_inventory_domain::errors::{AppError, classify_sqlx_error_owned};
use piping_inventory_domain::inventory::application::{
    InventoryMutationAuthorizer, mutation_authorization::closed_reference_projection,
};
use piping_inventory_domain::inventory::infrastructure::persistence::repositories::dcim::hardware_graph::lock_hardware_graph;
use piping_inventory_domain::inventory::infrastructure::persistence::repositories::write_transaction;
use piping_inventory_domain::inventory::infrastructure::persistence::{
    ContactAssignmentRepository, NewContactAssignment, SqlxContactAssignmentRepository,
};

const CONTACT_PRIORITIES: &[&str] = &["", "primary", "secondary", "tertiary", "inactive"];

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow, utoipa::ToSchema)]
pub struct OwnerSummary {
    pub id: Uuid,
    pub name: String,
    pub description: String,
    pub group_id: Option<Uuid>,
    pub group_name: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize, sqlx::FromRow, utoipa::ToSchema)]
pub struct ContactAssignmentSummary {
    pub id: Uuid,
    pub contact_id: Uuid,
    pub contact_name: String,
    pub contact_email: String,
    pub role_id: Uuid,
    pub role_name: String,
    pub priority: String,
}

#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
pub struct ObjectResponsibilityResponse {
    pub object_type: String,
    pub object_id: Uuid,
    pub supports_owner: bool,
    pub owner: Option<OwnerSummary>,
    pub contacts: Vec<ContactAssignmentSummary>,
}

#[derive(Debug, Deserialize, utoipa::IntoParams)]
#[into_params(parameter_in = Query)]
pub struct ObjectResponsibilityQuery {
    pub object_type: String,
    pub object_id: Uuid,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct SetObjectOwnerPayload {
    pub object_type: String,
    pub object_id: Uuid,
    pub owner_id: Option<Uuid>,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
pub struct AddObjectContactPayload {
    pub object_type: String,
    pub object_id: Uuid,
    pub contact_id: Uuid,
    pub role_id: Uuid,
    #[serde(default)]
    pub priority: Option<String>,
}

struct ResolvedSubjectTable {
    content_type_id: Uuid,
    table_name: String,
    has_owner_id: bool,
}

async fn resolve_subject_table(
    pool: &sqlx::PgPool,
    object_type: &str,
) -> Result<ResolvedSubjectTable, AppError> {
    let trimmed = object_type.trim();
    let Some((app_label, model)) = trimmed.split_once('.') else {
        return Err(AppError::Validation(format!(
            "invalid object_type `{trimmed}`; expected `app_label.model`"
        )));
    };
    let row = sqlx::query(
        "SELECT c.id AS content_type_id, \
                r.relname::text AS table_name, \
                EXISTS ( \
                    SELECT 1 FROM pg_attribute a \
                     WHERE a.attrelid = r.oid \
                       AND a.attname = 'owner_id' \
                       AND a.atttypid = 'uuid'::regtype \
                       AND NOT a.attisdropped \
                ) AS has_owner_id \
           FROM inventory_content_type c \
           JOIN pg_class r \
             ON r.relname = inventory_content_type_table(c.app_label, c.model) \
           JOIN pg_namespace n \
             ON n.oid = r.relnamespace \
          WHERE c.app_label = $1 \
            AND c.model = $2 \
            AND n.nspname = 'public' \
            AND r.relkind IN ('r', 'p')",
    )
    .bind(app_label)
    .bind(model)
    .fetch_optional(pool)
    .await
    .map_err(classify_sqlx_error_owned)?
    .ok_or_else(|| {
        AppError::Validation(format!("unsupported inventory object_type `{trimmed}`"))
    })?;

    Ok(ResolvedSubjectTable {
        content_type_id: row.try_get("content_type_id")?,
        table_name: row.try_get("table_name")?,
        has_owner_id: row.try_get("has_owner_id")?,
    })
}

/// Lock one supplied owner `FOR SHARE` and decide `Read` on its persisted
/// identity before the reference reaches the target row or the response.
async fn lock_readable_owner(
    transaction: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    access: &mut MutationAccess<'_>,
    owner_id: Uuid,
) -> Result<OwnerSummary, AppError> {
    let row: Option<serde_json::Value> = sqlx::query_scalar(
        "SELECT to_jsonb(o) || jsonb_build_object('group_name', g.name) \
           FROM users_owner o \
           LEFT JOIN users_ownergroup g ON g.id = o.group_id \
          WHERE o.id = $1 \
          FOR SHARE OF o",
    )
    .bind(owner_id)
    .fetch_optional(&mut **transaction)
    .await
    .map_err(classify_sqlx_error_owned)?;
    let row =
        row.ok_or_else(|| AppError::Validation(format!("owner_id {owner_id} does not exist")))?;
    let projection = closed_reference_projection("users.owner", &row)?;
    access
        .authorize(transaction.as_mut(), Action::Read, owner_id, projection)
        .await?;
    serde_json::from_value(row).map_err(|error| AppError::Internal(error.to_string()))
}

/// Get owner/owner-group and contact assignments for one inventory object.
#[utoipa::path(
    get,
    path = "/api/v1/inventory/responsibility",
    tag = "inventory",
    params(ObjectResponsibilityQuery),
    responses(
        (status = 200, description = "Object responsibility summary", body = ObjectResponsibilityResponse),
    ),
)]
pub async fn get_object_responsibility(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    auth_context: Option<Extension<AuthContext>>,
    headers: HeaderMap,
    Query(query): Query<ObjectResponsibilityQuery>,
) -> impl IntoResponse {
    let request_context = build_request_context(&request_id, auth_context, &headers);
    if let Err(error) = ensure_access(
        &state,
        &request_context,
        Action::Read,
        ResourceType::Inventory,
    )
    .await
    {
        return handle_app_error(error);
    }

    let subject = match resolve_subject_table(&state.db_pool, &query.object_type).await {
        Ok(s) => s,
        Err(error) => return handle_app_error(error),
    };

    let owner = if subject.has_owner_id {
        let quoted = format!("\"{}\"", subject.table_name.replace('"', "\"\""));
        let sql = format!(
            "SELECT o.id, o.name, o.description, o.group_id, g.name AS group_name \
               FROM {quoted} t \
               JOIN users_owner o ON o.id = t.owner_id \
               LEFT JOIN users_ownergroup g ON g.id = o.group_id \
              WHERE t.id = $1"
        );
        match sqlx::query_as::<_, OwnerSummary>(sqlx::AssertSqlSafe(sql))
            .bind(query.object_id)
            .fetch_optional(&state.db_pool)
            .await
            .map_err(classify_sqlx_error_owned)
        {
            Ok(owner) => owner,
            Err(error) => return handle_app_error(error),
        }
    } else {
        None
    };

    let contacts = match sqlx::query_as::<_, ContactAssignmentSummary>(
        "SELECT a.id, a.contact_id, c.name AS contact_name, c.email AS contact_email, \
                a.role_id, r.name AS role_name, COALESCE(a.priority, '') AS priority \
           FROM tenancy_contactassignment a \
           JOIN tenancy_contact c ON c.id = a.contact_id \
           JOIN tenancy_contactrole r ON r.id = a.role_id \
          WHERE a.object_type_id = $1 AND a.object_id = $2 \
          ORDER BY a.priority ASC, c.name ASC, a.id ASC",
    )
    .bind(subject.content_type_id)
    .bind(query.object_id)
    .fetch_all(&state.db_pool)
    .await
    .map_err(classify_sqlx_error_owned)
    {
        Ok(rows) => rows,
        Err(error) => return handle_app_error(error),
    };

    (
        StatusCode::OK,
        Json(ObjectResponsibilityResponse {
            object_type: query.object_type,
            object_id: query.object_id,
            supports_owner: subject.has_owner_id,
            owner,
            contacts,
        }),
    )
        .into_response()
}

/// Set or clear `owner_id` on any inventory object whose table supports ownership.
#[utoipa::path(
    patch,
    path = "/api/v1/inventory/responsibility/owner",
    tag = "inventory",
    request_body = SetObjectOwnerPayload,
    responses(
        (status = 200, description = "Owner updated", body = ObjectResponsibilityResponse),
    ),
)]
pub async fn set_object_owner(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    RequireAuthenticated(auth_context): RequireAuthenticated,
    headers: HeaderMap,
    EnvelopeJson(payload): EnvelopeJson<SetObjectOwnerPayload>,
) -> impl IntoResponse {
    let request_context = build_request_context(&request_id, Some(auth_context), &headers);
    if let Err(error) = ensure_access(
        &state,
        &request_context,
        Action::Update,
        ResourceType::Inventory,
    )
    .await
    {
        return handle_app_error(error);
    }

    let subject = match resolve_subject_table(&state.db_pool, &payload.object_type).await {
        Ok(s) => s,
        Err(error) => return handle_app_error(error),
    };
    if !subject.has_owner_id {
        return handle_app_error(AppError::Validation(format!(
            "object_type `{}` does not support owner assignment",
            payload.object_type
        )));
    }

    let mut transaction = match write_transaction::begin(&state.db_pool).await {
        Ok(transaction) => transaction,
        Err(error) => return handle_app_error(error),
    };
    if let Err(error) = lock_hardware_graph(&mut transaction).await {
        return handle_app_error(error);
    }
    let mut access = MutationAccess::new(&state, &request_context);
    let owner = match payload.owner_id {
        Some(owner_id) => {
            match lock_readable_owner(&mut transaction, &mut access, owner_id).await {
                Ok(owner) => Some(owner),
                Err(error) => return handle_app_error(error),
            }
        }
        None => None,
    };

    let quoted = format!("\"{}\"", subject.table_name.replace('"', "\"\""));
    let update_sql = format!("UPDATE {quoted} SET owner_id = $2 WHERE id = $1");
    let res = match sqlx::query(sqlx::AssertSqlSafe(update_sql))
        .bind(payload.object_id)
        .bind(payload.owner_id)
        .execute(&mut *transaction)
        .await
        .map_err(classify_sqlx_error_owned)
    {
        Ok(r) => r,
        Err(error) => return handle_app_error(error),
    };
    if res.rows_affected() == 0 {
        return handle_app_error(AppError::NotFound(
            "Target inventory object not found".to_string(),
        ));
    }
    if let Err(error) = transaction.commit().await {
        return handle_app_error(classify_sqlx_error_owned(error));
    }

    (
        StatusCode::OK,
        Json(ObjectResponsibilityResponse {
            object_type: payload.object_type,
            object_id: payload.object_id,
            supports_owner: true,
            owner,
            contacts: Vec::new(),
        }),
    )
        .into_response()
}

/// Assign a contact (with role & priority) to any supported inventory object,
/// preventing duplicate `(object_type_id, object_id, contact_id, role_id)`.
#[utoipa::path(
    post,
    path = "/api/v1/inventory/responsibility/contacts",
    tag = "inventory",
    request_body = AddObjectContactPayload,
    responses(
        (status = 201, description = "Contact assigned", body = ContactAssignmentSummary),
    ),
)]
pub async fn add_object_contact(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    RequireAuthenticated(auth_context): RequireAuthenticated,
    headers: HeaderMap,
    EnvelopeJson(payload): EnvelopeJson<AddObjectContactPayload>,
) -> impl IntoResponse {
    let request_context = build_request_context(&request_id, Some(auth_context), &headers);
    if let Err(error) = ensure_access(
        &state,
        &request_context,
        Action::Update,
        ResourceType::Inventory,
    )
    .await
    {
        return handle_app_error(error);
    }

    let subject = match resolve_subject_table(&state.db_pool, &payload.object_type).await {
        Ok(s) => s,
        Err(error) => return handle_app_error(error),
    };
    let priority = payload
        .priority
        .as_deref()
        .map(str::trim)
        .unwrap_or("primary")
        .to_ascii_lowercase();
    if !CONTACT_PRIORITIES.contains(&priority.as_str()) {
        return handle_app_error(AppError::Validation(format!(
            "invalid contact priority `{priority}`; expected primary, secondary, tertiary, or inactive"
        )));
    }

    let new_assignment = NewContactAssignment {
        id: Uuid::now_v7(),
        content_type: subject.content_type_id,
        object_id: payload.object_id,
        contact_id: payload.contact_id,
        role_id: payload.role_id,
        priority: Some(priority.clone()),
    };
    let mut transaction = match state
        .repositories
        .contact_assignments
        .begin_mutation()
        .await
    {
        Ok(transaction) => transaction,
        Err(error) => return handle_app_error(error),
    };
    if let Err(error) = SqlxContactAssignmentRepository::create_in_transaction(
        &mut transaction,
        &new_assignment,
        &mut MutationAccess::new(&state, &request_context),
    )
    .await
    {
        return handle_app_error(error);
    }

    // The writer holds the authorized contact and role until this response is materialized.
    let (contact_name, contact_email, role_name): (String, String, String) = match sqlx::query_as(
        "SELECT c.name, c.email, r.name FROM tenancy_contact c \
         JOIN tenancy_contactrole r ON r.id = $2 WHERE c.id = $1",
    )
    .bind(payload.contact_id)
    .bind(payload.role_id)
    .fetch_one(&mut *transaction)
    .await
    {
        Ok(labels) => labels,
        Err(error) => return handle_app_error(classify_sqlx_error_owned(error)),
    };
    if let Err(error) = transaction.commit().await {
        return handle_app_error(classify_sqlx_error_owned(error));
    }

    (
        StatusCode::CREATED,
        Json(ContactAssignmentSummary {
            id: new_assignment.id,
            contact_id: new_assignment.contact_id,
            contact_name,
            contact_email,
            role_id: new_assignment.role_id,
            role_name,
            priority,
        }),
    )
        .into_response()
}

/// Remove a contact assignment.
#[utoipa::path(
    delete,
    path = "/api/v1/inventory/responsibility/contacts/{id}",
    tag = "inventory",
    params(("id" = Uuid, Path, description = "Contact assignment id")),
    responses(
        (status = 204, description = "Contact assignment deleted"),
    ),
)]
pub async fn delete_object_contact(
    State(state): State<AppState>,
    Extension(request_id): Extension<RequestId>,
    RequireAuthenticated(auth_context): RequireAuthenticated,
    headers: HeaderMap,
    Path(id): Path<Uuid>,
) -> impl IntoResponse {
    let request_context = build_request_context(&request_id, Some(auth_context), &headers);
    if let Err(error) = ensure_access(
        &state,
        &request_context,
        Action::Update,
        ResourceType::Inventory,
    )
    .await
    {
        return handle_app_error(error);
    }
    let mut access = MutationAccess::new(&state, &request_context);
    match state
        .repositories
        .contact_assignments
        .delete(id, &mut access)
        .await
    {
        Ok(true) => StatusCode::NO_CONTENT.into_response(),
        Ok(false) => handle_app_error(AppError::NotFound("Contact assignment not found".into())),
        Err(error) => handle_app_error(error),
    }
}
