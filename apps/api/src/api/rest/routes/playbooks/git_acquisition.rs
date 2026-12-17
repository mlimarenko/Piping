use std::time::Duration;

use axum::{
    Json,
    http::StatusCode,
    response::{IntoResponse, Response},
};
use chrono::Utc;
use piping_contracts::execution_image::{ResolveImageRequest, ResolveImageResponse};
use piping_contracts::outbound_runner::{
    ACQUISITION_LEASE_SECONDS, AcquisitionResult, AcquisitionWork,
};
use piping_contracts::playbook_runner::{
    AcquireAuth, AcquireAuthKind, AcquireFailureCode, AcquireProjectRequest,
    AcquireProjectResponse, RUNNER_CONTRACT_VERSION, SnapshotContent, SnapshotEntry,
};
use piping_inventory_domain::access_control::{
    application::{PolicyEvaluationServiceType, lock_policy_inputs_on_connection},
    domain::{Action, Policy, Principal, ResourceType},
};
use piping_inventory_domain::errors::AppError;
use piping_inventory_domain::secrets::application::SecretStore;
use piping_inventory_domain::secrets::domain::SECRET_KIND_NAMED;
use piping_inventory_domain::secrets::infrastructure::{
    DbSecretStore, SecretRepository, crypto::purpose_hmac_sha256,
};
use piping_inventory_domain::shared::request_context::{RequestAuth, RequestContext};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{
    SyncProjectRequest, build_policy_evaluation_service, ensure_execution_environment_access,
    ensure_project_access, playbook_audit_event,
};
use crate::api::middleware::error::handle_app_error;
use crate::api::rest::error_mapping::build_error_response;
use crate::app::{AppState, playbook_secret_gate::RecordSshDelegation};
use crate::contexts::connections::application::connection_service::{
    DELEGATED_SSH_HOST_PIN_REQUIRED, LockedRecordSsh, PreparedRecordSsh, SshRecordPurpose,
};
use crate::contexts::playbooks::application::playbook_service::image_resolution_request;
use crate::contexts::playbooks::domain::{
    OutboundRecipient, Project, ProjectAuth, ProjectEntry, ProjectEntryContent, ProjectRevision,
    ProjectSource,
};
use crate::contexts::playbooks::infrastructure::{
    AnsibleRunnerClient,
    ansible_runner_client::{ProjectAcquisitionError, validate_acquire_receipt},
    persistence::{
        AcquisitionLease, AcquisitionOutcome, AcquisitionPhase, FencedAcquisition,
        FencedAcquisitionInputs, NewAcquisition, PlaybookRepository, RunLeaseQueue,
        SqlxPlaybookRepository,
    },
};

enum SyncError {
    Application(AppError),
    RunnerUnavailable,
    ImageUnavailable,
    AcquisitionFailed(AcquireFailureCode),
    RevisionRejected,
}

impl From<AppError> for SyncError {
    fn from(error: AppError) -> Self {
        if host_pin_required(&error) {
            Self::AcquisitionFailed(AcquireFailureCode::HostKeyRejected)
        } else {
            Self::Application(error)
        }
    }
}

fn host_pin_required(error: &AppError) -> bool {
    matches!(error, AppError::Validation(message) if message == DELEGATED_SSH_HOST_PIN_REQUIRED)
}

impl SyncError {
    fn into_response(self) -> Response {
        let (message, detail) = match self {
            Self::Application(error) => return handle_app_error(error),
            Self::RunnerUnavailable => {
                ("The runner did not respond", "endpoint_runner_unavailable")
            }
            Self::ImageUnavailable => (
                "The configured image is unavailable on the selected runner",
                "acquisition_image_unavailable",
            ),
            Self::AcquisitionFailed(code) => ("Project acquisition failed", code.as_str()),
            Self::RevisionRejected => {
                return build_error_response(
                    StatusCode::CONFLICT,
                    "CONFLICT",
                    "The acquired revision is incompatible with a linked job",
                    "acquisition_revision_rejected",
                );
            }
        };
        build_error_response(StatusCode::BAD_GATEWAY, "EXTERNAL_ERROR", message, detail)
    }
}

pub(super) async fn sync(
    state: &AppState,
    context: &RequestContext,
    project_id: Uuid,
    input: SyncProjectRequest,
) -> Response {
    match sync_revision(state, context, project_id, input).await {
        Ok(revision) => (StatusCode::CREATED, Json(revision)).into_response(),
        Err(error) => error.into_response(),
    }
}

async fn sync_revision(
    state: &AppState,
    context: &RequestContext,
    project_id: Uuid,
    input: SyncProjectRequest,
) -> Result<ProjectRevision, SyncError> {
    let user_id = context.require_authenticated_user_id()?;
    check_sync_access(state, context, project_id, input.execution_environment_id).await?;
    let project = get_project(state, project_id).await?;
    if input.base_revision_id != project.current_revision_id {
        return Err(AppError::Conflict("The project revision changed".into()).into());
    }
    let source = GitSource::of(&project)?;
    let environment = state
        .services
        .playbooks
        .get_execution_environment(input.execution_environment_id)
        .await?
        .ok_or_else(|| AppError::NotFound("Execution environment not found".into()))?;
    if !environment.enabled {
        return Err(AppError::Validation("Execution environment is disabled".into()).into());
    }
    let image_request = image_resolution_request(&environment)?;
    let acquisition_id = Uuid::now_v7();
    let revision = if let Some(selected) = input.outbound_runner {
        if state.settings.ansible_runner.outbound_origin.is_none() {
            return Err(SyncError::RunnerUnavailable);
        }
        let principal = state
            .services
            .playbooks
            .resolve_live_principal(Some(user_id), None)
            .await?;
        let live = match state
            .services
            .playbooks
            .authorize_site_runner(&principal, context, selected.runner_id)
            .await
        {
            Ok(live) => live,
            Err(AppError::Conflict(_) | AppError::NotFound(_)) => {
                return Err(SyncError::RunnerUnavailable);
            }
            Err(error) => return Err(error.into()),
        };
        if live.generation != selected.generation {
            return Err(AppError::Conflict("The selected site runner changed".into()).into());
        }
        source.authorize_credential(state, context).await?;
        let api_token_id = match (context.auth_method.as_str(), &context.api_token_id) {
            ("api_token", Some(id)) => {
                Some(Uuid::parse_str(id).map_err(|_| AppError::Auth("TOKEN_INVALID".into()))?)
            }
            ("session" | "oidc", None) => None,
            _ => {
                return Err(AppError::Auth(
                    "Authentication cannot delegate Git acquisition".into(),
                )
                .into());
            }
        };
        let recipient = OutboundRecipient {
            runner_id: live.runner_id,
            site_id: live.site_id,
            generation: live.generation,
        };
        addressed_revision(
            state,
            NewAcquisition {
                id: acquisition_id,
                recipient,
                project: &project,
                environment: &environment,
                context,
                user_id,
                api_token_id,
                image_request,
            },
        )
        .await?
    } else {
        let receipt =
            bundled_acquisition(state, context, source, acquisition_id, image_request).await?;
        let revision = state
            .services
            .playbooks
            .import_project_revision(
                project_id,
                input.base_revision_id,
                project.updated_at,
                receipt.source_commit_oid,
                project_entries(receipt.entries),
                Some(user_id),
            )
            .await;
        match revision {
            Ok(revision) => revision,
            Err(AppError::Validation(_)) => return Err(SyncError::RevisionRejected),
            Err(error) => return Err(error.into()),
        }
    };
    if input.outbound_runner.is_none() {
        state
            .services
            .audit
            .record_event(sync_audit(
                context,
                project_id,
                acquisition_id,
                revision.revision_id,
                None,
            )?)
            .await?;
    }
    Ok(revision)
}

async fn bundled_acquisition(
    state: &AppState,
    context: &RequestContext,
    source: GitSource<'_>,
    id: Uuid,
    image_request: ResolveImageRequest,
) -> Result<AcquireProjectResponse, SyncError> {
    let client = AnsibleRunnerClient::from_settings(&state.settings)
        .map_err(|_| SyncError::RunnerUnavailable)?;
    let image = match client.resolve_image(&image_request).await {
        Ok(image) => image,
        Err(error @ AppError::Validation(_)) => return Err(error.into()),
        Err(AppError::ExternalSource(error)) if error.is_connect() || error.is_timeout() => {
            return Err(SyncError::RunnerUnavailable);
        }
        Err(_) => return Err(SyncError::ImageUnavailable),
    };
    let request = source.request(state, context, id, image).await?;
    match client.acquire_project(&request).await {
        Ok(receipt) => Ok(receipt),
        Err(ProjectAcquisitionError::Failure(code)) => Err(SyncError::AcquisitionFailed(code)),
        Err(ProjectAcquisitionError::Other(AppError::ExternalSource(error)))
            if error.is_connect() || error.is_timeout() =>
        {
            Err(SyncError::RunnerUnavailable)
        }
        Err(_) => Err(AppError::External("Project acquisition failed".into()).into()),
    }
}

async fn addressed_revision(
    state: &AppState,
    input: NewAcquisition<'_>,
) -> Result<ProjectRevision, SyncError> {
    let repo = &state.repositories.playbooks;
    let id = input.id;
    let project_id = input.project.id;
    let mut cancellation = CancelOnDrop {
        repo,
        runner_id: input.recipient.runner_id,
        id: Some(id),
    };
    repo.enqueue_acquisition(input).await?;
    let outcome = tokio::time::timeout(
        Duration::from_secs(u64::from(ACQUISITION_LEASE_SECONDS)),
        async {
            let mut tick = tokio::time::interval(Duration::from_secs(1));
            tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                tick.tick().await;
                if let Some(outcome) = repo.take_acquisition_outcome(id).await? {
                    return Ok::<_, AppError>(outcome);
                }
            }
        },
    )
    .await
    .map_err(|_| SyncError::RunnerUnavailable)??;
    cancellation.id = None;
    match outcome {
        AcquisitionOutcome::Revision(revision) => state
            .services
            .playbooks
            .get_project_revision(project_id, revision)
            .await?
            .ok_or_else(|| {
                AppError::Conflict("The acquired revision is no longer available".into()).into()
            }),
        AcquisitionOutcome::Failed(code) => Err(SyncError::AcquisitionFailed(code)),
        AcquisitionOutcome::ImageUnavailable => Err(SyncError::ImageUnavailable),
        AcquisitionOutcome::AccessDenied => {
            Err(AppError::Forbidden("Git acquisition delegation was denied".into()).into())
        }
        AcquisitionOutcome::InputsChanged => Err(AppError::Conflict(
            "The Git acquisition inputs could not be confirmed".into(),
        )
        .into()),
        AcquisitionOutcome::RevisionRejected => Err(SyncError::RevisionRejected),
        AcquisitionOutcome::InvalidReceipt => {
            Err(AppError::External("Invalid Git acquisition result".into()).into())
        }
    }
}

struct CancelOnDrop<'a> {
    repo: &'a SqlxPlaybookRepository,
    runner_id: Uuid,
    id: Option<Uuid>,
}

impl Drop for CancelOnDrop<'_> {
    fn drop(&mut self) {
        let Some(id) = self.id else { return };
        let repo = self.repo.clone();
        let runner_id = self.runner_id;
        tokio::spawn(async move {
            if repo.cancel_acquisition(runner_id, id).await.is_err() {
                tracing::warn!(acquisition_id = %id, "could not cancel abandoned Git acquisition; lease expiry remains enforced");
            }
        });
    }
}

pub(in crate::api::rest::routes) async fn redeem(
    state: &AppState,
    queue: RunLeaseQueue<'_>,
    id: Uuid,
    image: Option<ResolveImageResponse>,
) -> Result<Option<AcquisitionWork>, AppError> {
    let repo = &state.repositories.playbooks;
    let fence = repo
        .lock_acquisition(queue, id, AcquisitionPhase::Offered)
        .await?;
    let Some(image) = image else {
        fence.finish(AcquisitionOutcome::ImageUnavailable).await?;
        return Ok(None);
    };
    if let Err(message) = image.validate_for(&fence.lease.image_request) {
        fence.finish(AcquisitionOutcome::InvalidReceipt).await?;
        return Err(AppError::Validation(message.into()));
    }
    let lease = fence.release().await?;
    let authority = authorize_lease(state, &lease).await;
    let mut fence = repo
        .lock_acquisition(queue, id, AcquisitionPhase::Offered)
        .await?;
    let authority = match authority {
        Ok(authority) => authority,
        Err(error) => return refuse(fence, error).await.map(|()| None),
    };
    let source = GitSource::of(&authority.project)?;
    let mut inputs = fence.begin_inputs_check().await?;
    let resolved = async {
        let current =
            require_locked_runner_authority(state, &mut inputs, &authority.context).await?;
        inputs.lock_inputs().await?;
        source
            .authorize_named_credential_locked(inputs.connection(), &current)
            .await?;
        source
            .addressed_auth(&mut inputs, &current, authority.ssh)
            .await
    }
    .await;
    let (auth, credential_version) = match inputs.finish(resolved).await {
        Ok(resolved) => resolved,
        Err(error) => return refuse(fence, error).await.map(|()| None),
    };
    let request = source.build_request(id, image, auth);
    let timeout_seconds = fence.redeem(credential_version).await?;
    Ok(Some(AcquisitionWork {
        request,
        timeout_seconds,
    }))
}

pub(in crate::api::rest::routes) async fn report(
    state: &AppState,
    queue: RunLeaseQueue<'_>,
    id: Uuid,
    result: AcquisitionResult,
) -> Result<(), AppError> {
    let repo = &state.repositories.playbooks;
    let fence = repo
        .lock_acquisition(queue, id, AcquisitionPhase::Redeemed)
        .await?;
    let receipt = match result {
        AcquisitionResult::Failed(code) => {
            return fence.finish(AcquisitionOutcome::Failed(code)).await;
        }
        AcquisitionResult::Acquired(receipt) => receipt,
    };
    let lease = fence.release().await?;
    let authority = authorize_lease(state, &lease).await;
    let mut fence = repo
        .lock_acquisition(queue, id, AcquisitionPhase::Redeemed)
        .await?;
    let LeaseAuthority {
        context,
        project,
        ssh,
    } = match authority {
        Ok(authority) => authority,
        Err(error) => return refuse(fence, error).await,
    };
    let source = GitSource::of(&project)?;
    let mut inputs = fence.begin_inputs_check().await?;
    let version = async {
        let current = require_locked_runner_authority(state, &mut inputs, &context).await?;
        inputs.lock_inputs().await?;
        source
            .authorize_named_credential_locked(inputs.connection(), &current)
            .await?;
        source.credential_version(&mut inputs, &current, ssh).await
    }
    .await;
    match inputs.finish(version).await {
        Ok(version) if fence.lease.credential_version == version => {}
        Ok(_) => return fence.finish(AcquisitionOutcome::AccessDenied).await,
        Err(error) => return refuse(fence, error).await,
    }
    if let Err(error) = validate_acquire_receipt(
        id,
        source.url,
        source.reference,
        source.auth_kind(),
        &receipt,
    ) {
        fence.finish(AcquisitionOutcome::InvalidReceipt).await?;
        return Err(error);
    }
    let runner_id = fence.lease.recipient.runner_id;
    let audit = fence
        .import(
            receipt.source_commit_oid,
            project_entries(receipt.entries),
            |revision| sync_audit(&context, project.id, id, revision, Some(runner_id)),
        )
        .await?;
    if let Some(audit) = audit {
        state.services.audit.fanout_recorded_event(audit);
    }
    Ok(())
}

fn sync_audit(
    context: &RequestContext,
    project_id: Uuid,
    acquisition_id: Uuid,
    revision_id: Uuid,
    site_runner_id: Option<Uuid>,
) -> Result<piping_inventory_domain::audit::domain::AuditEvent, AppError> {
    let mut metadata = json!({"acquisition_id": acquisition_id, "revision_id": revision_id});
    if let Some(id) = site_runner_id {
        metadata["site_runner_id"] = json!(id);
    }
    playbook_audit_event(
        context,
        "playbook.project.synced",
        "playbook_project",
        Some(project_id),
        metadata,
    )
}

async fn refuse(fence: FencedAcquisition, error: AppError) -> Result<(), AppError> {
    let outcome = match error {
        error if host_pin_required(&error) => {
            AcquisitionOutcome::Failed(AcquireFailureCode::HostKeyRejected)
        }
        AppError::Auth(_) | AppError::Forbidden(_) => AcquisitionOutcome::AccessDenied,
        AppError::Validation(_)
        | AppError::Conflict(_)
        | AppError::NotFound(_)
        | AppError::DatabaseUnavailable(_) => AcquisitionOutcome::InputsChanged,
        error => return Err(error),
    };
    fence.finish(outcome).await
}

struct LeaseAuthority {
    context: RequestContext,
    project: Project,
    ssh: Option<PreparedRecordSsh>,
}

// No fenced connection or row lock survives these ordinary repository reads.
// The caller locks the exact lease again before accessing a value or importing.
async fn authorize_lease(
    state: &AppState,
    lease: &AcquisitionLease,
) -> Result<LeaseAuthority, AppError> {
    let scopes = if let Some(id) = lease.api_token_id {
        if !state.settings.auth.api_tokens.enabled {
            return Err(AppError::Auth("TOKEN_INVALID".into()));
        }
        state
            .services
            .user_api_tokens
            .ensure_current_by_id(id, lease.user_id, Utc::now())
            .await?
            .scopes
            .iter()
            .map(Into::into)
            .collect()
    } else {
        Vec::new()
    };
    let mut context = RequestContext::new(
        Some(lease.user_id),
        if lease.api_token_id.is_some() {
            "api_token"
        } else {
            "session"
        }
        .to_owned(),
        lease.request_ip.clone(),
        lease.request_id.clone(),
        RequestAuth {
            api_token_scopes: scopes,
            ..RequestAuth::default()
        },
    );
    context.api_token_id = lease.api_token_id.map(|id| id.to_string());
    let principal = state
        .services
        .playbooks
        .resolve_live_principal(Some(lease.user_id), None)
        .await?;
    check_sync_access(state, &context, lease.project_id, lease.environment_id).await?;
    let runner = state
        .services
        .playbooks
        .authorize_site_runner(&principal, &context, lease.recipient.runner_id)
        .await?;
    if runner.site_id != lease.recipient.site_id || runner.generation != lease.recipient.generation
    {
        return Err(AppError::Conflict(
            "The selected site runner changed".into(),
        ));
    }
    let project = get_project(state, lease.project_id).await?;
    let source = GitSource::of(&project)?;
    let ssh = match source.auth {
        ProjectAuth::SshRecord { ssh_record_id } => Some(
            state
                .services
                .connection
                .prepare_delegated_ssh_record(*ssh_record_id, Some(lease.user_id))
                .await?,
        ),
        _ => None,
    };
    Ok(LeaseAuthority {
        context,
        project,
        ssh,
    })
}

struct LockedAcquisitionAuthority {
    context: RequestContext,
    policies: Vec<Policy>,
}

impl LockedAcquisitionAuthority {
    fn ensure(&self, action: Action, resource: ResourceType, id: &str) -> Result<(), AppError> {
        PolicyEvaluationServiceType::ensure_access_with_resolved_policies(
            &self.policies,
            &self.context,
            action,
            resource,
            Some(id),
            None,
        )
    }
}

async fn require_locked_runner_authority(
    state: &AppState,
    inputs: &mut FencedAcquisitionInputs<'_>,
    context: &RequestContext,
) -> Result<LockedAcquisitionAuthority, AppError> {
    let lease = inputs.lease;
    let user_id = lease.user_id;
    let token_id = lease.api_token_id;
    let resources = [
        (
            Action::Update,
            ResourceType::PlaybookProject,
            lease.project_id,
        ),
        (
            Action::ExecuteNative,
            ResourceType::PlaybookProject,
            lease.project_id,
        ),
        (
            Action::Read,
            ResourceType::PlaybookExecutionEnvironment,
            lease.environment_id,
        ),
        (
            Action::ExecuteNative,
            ResourceType::SiteRunner,
            lease.recipient.runner_id,
        ),
    ];
    let conn = inputs.connection();
    lock_policy_inputs_on_connection(conn).await?;
    let active: Option<Uuid> =
        sqlx::query_scalar("SELECT id FROM identity_user WHERE id = $1 FOR SHARE NOWAIT")
            .bind(user_id)
            .fetch_optional(&mut *conn)
            .await
            .map_err(piping_inventory_domain::errors::classify_sqlx_nowait_error)?;
    if active.is_none() {
        return Err(AppError::Auth("AUTH_REQUIRED".into()));
    }
    let mut context = context.clone();
    if let Some(id) = token_id {
        let token: Option<Uuid> =
            sqlx::query_scalar("SELECT id FROM auth_user_api_token WHERE id = $1 FOR SHARE NOWAIT")
                .bind(id)
                .fetch_optional(&mut *conn)
                .await
                .map_err(piping_inventory_domain::errors::classify_sqlx_nowait_error)?;
        if token.is_none() {
            return Err(AppError::Auth("TOKEN_INVALID".into()));
        }
        let token = state
            .services
            .user_api_tokens
            .ensure_current_by_id_on_connection(conn, id, user_id, Utc::now())
            .await?;
        context.api_token_scopes = token.scopes.iter().map(Into::into).collect();
    }
    let policies = state
        .services
        .access_control
        .load_current_request_policies(conn, &context)
        .await?
        .ok_or_else(|| AppError::Auth("AUTH_REQUIRED".into()))?;
    let current = LockedAcquisitionAuthority { context, policies };
    for (action, resource, id) in resources {
        current.ensure(action, resource, &id.to_string())?;
    }
    Ok(current)
}

async fn check_sync_access(
    state: &AppState,
    context: &RequestContext,
    project: Uuid,
    environment: Uuid,
) -> Result<(), AppError> {
    let project = project.to_string();
    for action in [Action::Update, Action::ExecuteNative] {
        ensure_project_access(state, context, action, Some(&project)).await?;
    }
    ensure_execution_environment_access(
        state,
        context,
        Action::Read,
        Some(&environment.to_string()),
    )
    .await
}

async fn get_project(state: &AppState, id: Uuid) -> Result<Project, AppError> {
    state
        .services
        .playbooks
        .get_project(id)
        .await?
        .ok_or_else(|| AppError::NotFound("Project not found".into()))
}

#[derive(Clone, Copy)]
struct GitSource<'a> {
    project_id: Uuid,
    url: &'a str,
    reference: &'a str,
    auth: &'a ProjectAuth,
}

impl<'a> GitSource<'a> {
    fn of(project: &'a Project) -> Result<Self, AppError> {
        match &project.source {
            ProjectSource::Git {
                url,
                reference,
                auth,
            } => Ok(Self {
                project_id: project.id,
                url,
                reference,
                auth,
            }),
            _ => Err(AppError::Validation(
                "Only Git projects can be synced".into(),
            )),
        }
    }

    fn auth_kind(self) -> AcquireAuthKind {
        match self.auth {
            ProjectAuth::Anonymous => AcquireAuthKind::Anonymous,
            ProjectAuth::HttpsBasic { .. } => AcquireAuthKind::HttpsBasic,
            ProjectAuth::HttpsBearer { .. } => AcquireAuthKind::HttpsBearer,
            ProjectAuth::SshRecord { .. } => AcquireAuthKind::SshKey,
        }
    }

    async fn authorize_credential(
        self,
        state: &AppState,
        context: &RequestContext,
    ) -> Result<(), AppError> {
        match self.auth {
            ProjectAuth::Anonymous => Ok(()),
            ProjectAuth::HttpsBasic { secret_id, .. } | ProjectAuth::HttpsBearer { secret_id } => {
                authorize_project_git_credential(state, context, self.project_id, *secret_id).await
            }
            ProjectAuth::SshRecord { ssh_record_id } => {
                let user = context.require_authenticated_user_id()?;
                let principal = Principal::user(user);
                state
                    .services
                    .connection
                    .authorize_ssh_record_delegation(
                        *ssh_record_id,
                        Some(user),
                        &RecordSshDelegation::for_launch(
                            &state.services.access_control,
                            &principal,
                            Some(context),
                        ),
                    )
                    .await
                    .map(|_| ())
            }
        }
    }

    async fn authorize_named_credential_locked(
        self,
        connection: &mut sqlx::PgConnection,
        current: &LockedAcquisitionAuthority,
    ) -> Result<(), AppError> {
        let secret_id = match self.auth {
            ProjectAuth::HttpsBasic { secret_id, .. } | ProjectAuth::HttpsBearer { secret_id } => {
                *secret_id
            }
            _ => return Ok(()),
        };
        if !SqlxPlaybookRepository::project_credential_is_provisioned_on(
            connection,
            self.project_id,
            secret_id,
        )
        .await?
        {
            let resource = format!("secret_variable:{secret_id}");
            for action in [Action::Execute, Action::DelegateCredentials] {
                current.ensure(action, ResourceType::SecretVariable, &resource)?;
            }
        }
        Ok(())
    }

    async fn request(
        self,
        state: &AppState,
        context: &RequestContext,
        acquisition_id: Uuid,
        image: ResolveImageResponse,
    ) -> Result<AcquireProjectRequest, AppError> {
        let auth = match self.auth {
            ProjectAuth::Anonymous => AcquireAuth::Anonymous,
            ProjectAuth::HttpsBasic {
                username,
                secret_id,
            } => {
                authorize_project_git_credential(state, context, self.project_id, *secret_id)
                    .await?;
                AcquireAuth::HttpsBasic {
                    username: username.clone(),
                    password: state.services.secret_store.get_secret(*secret_id).await?,
                }
            }
            ProjectAuth::HttpsBearer { secret_id } => {
                authorize_project_git_credential(state, context, self.project_id, *secret_id)
                    .await?;
                AcquireAuth::HttpsBearer {
                    token: state.services.secret_store.get_secret(*secret_id).await?,
                }
            }
            ProjectAuth::SshRecord { ssh_record_id } => AcquireAuth::SshKey {
                connection: resolve_ssh_credential(state, context, *ssh_record_id).await?,
            },
        };
        Ok(self.build_request(acquisition_id, image, auth))
    }

    fn build_request(
        self,
        acquisition_id: Uuid,
        image: ResolveImageResponse,
        auth: AcquireAuth,
    ) -> AcquireProjectRequest {
        AcquireProjectRequest {
            protocol_version: RUNNER_CONTRACT_VERSION,
            acquisition_id,
            url: self.url.to_owned(),
            reference: self.reference.to_owned(),
            auth,
            image: image.image,
            image_digest: image.image_digest,
        }
    }

    async fn addressed_auth(
        self,
        inputs: &mut FencedAcquisitionInputs<'_>,
        current: &LockedAcquisitionAuthority,
        ssh: Option<PreparedRecordSsh>,
    ) -> Result<(AcquireAuth, Option<String>), AppError> {
        let pair = match self.auth {
            ProjectAuth::Anonymous => (AcquireAuth::Anonymous, None),
            ProjectAuth::HttpsBasic {
                username,
                secret_id,
            } => {
                let resolved =
                    DbSecretStore::resolve_named_value_locked(inputs.connection(), *secret_id)
                        .await?;
                (
                    AcquireAuth::HttpsBasic {
                        username: username.clone(),
                        password: resolved.expose_value().to_owned(),
                    },
                    Some(resolved.revision().to_owned()),
                )
            }
            ProjectAuth::HttpsBearer { secret_id } => {
                let resolved =
                    DbSecretStore::resolve_named_value_locked(inputs.connection(), *secret_id)
                        .await?;
                (
                    AcquireAuth::HttpsBearer {
                        token: resolved.expose_value().to_owned(),
                    },
                    Some(resolved.revision().to_owned()),
                )
            }
            ProjectAuth::SshRecord { .. } => {
                let route = resolve_ssh_locked(inputs.connection(), current, ssh).await?;
                let version = ssh_version(inputs.lease.acquisition_id, &route)?;
                (
                    AcquireAuth::SshKey {
                        connection: route.connection,
                    },
                    Some(version),
                )
            }
        };
        Ok(pair)
    }

    async fn credential_version(
        self,
        inputs: &mut FencedAcquisitionInputs<'_>,
        current: &LockedAcquisitionAuthority,
        ssh: Option<PreparedRecordSsh>,
    ) -> Result<Option<String>, AppError> {
        match self.auth {
            ProjectAuth::Anonymous => Ok(None),
            ProjectAuth::HttpsBasic { secret_id, .. } | ProjectAuth::HttpsBearer { secret_id } => {
                let resolved =
                    DbSecretStore::resolve_named_revision_locked(inputs.connection(), *secret_id)
                        .await?;
                Ok(Some(resolved.revision().to_owned()))
            }
            ProjectAuth::SshRecord { .. } => {
                let route = resolve_ssh_locked(inputs.connection(), current, ssh).await?;
                Ok(Some(ssh_version(inputs.lease.acquisition_id, &route)?))
            }
        }
    }
}

async fn resolve_ssh_locked(
    connection: &mut sqlx::PgConnection,
    current: &LockedAcquisitionAuthority,
    prepared: Option<PreparedRecordSsh>,
) -> Result<LockedRecordSsh, AppError> {
    prepared
        .ok_or_else(invalid_credential)?
        .resolve_endpoint_locked(connection, |id| {
            current.ensure(
                Action::DelegateCredentials,
                ResourceType::ConfigContext,
                &id.to_string(),
            )
        })
        .await
}

// Bind a delegated route (including ordered jumps, key revisions and host pins)
// without saving a plaintext-derived verifier that can be guessed offline.
fn ssh_version(id: Uuid, route: &LockedRecordSsh) -> Result<String, AppError> {
    let mut scoped = id.as_bytes().to_vec();
    serde_json::to_writer(&mut scoped, &(&route.connection, &route.key_revisions))
        .map_err(|_| invalid_credential())?;
    Ok(hex::encode(purpose_hmac_sha256(
        "playbook-git-ssh-acquisition",
        &scoped,
    )?))
}

fn invalid_credential() -> AppError {
    AppError::Forbidden("The delegated Git credential is unavailable".into())
}

async fn resolve_ssh_credential(
    state: &AppState,
    context: &RequestContext,
    record: Uuid,
) -> Result<Value, AppError> {
    let user = context.require_authenticated_user_id()?;
    let principal = Principal::user(user);
    state
        .services
        .connection
        .resolve_delegated_ssh_record(
            record,
            Some(user),
            SshRecordPurpose::EndpointBound,
            &RecordSshDelegation::for_launch(
                &state.services.access_control,
                &principal,
                Some(context),
            ),
        )
        .await
}

async fn authorize_project_git_credential(
    state: &AppState,
    context: &RequestContext,
    project_id: Uuid,
    secret_id: Uuid,
) -> Result<(), AppError> {
    // The project may delegate only the credential bound to its own Git
    // destination. Other named references keep their per-secret rights.
    if state
        .repositories
        .playbooks
        .project_credential_is_provisioned(project_id, secret_id)
        .await?
    {
        build_policy_evaluation_service(state)
            .ensure_access(
                context,
                Action::ExecuteNative,
                ResourceType::PlaybookProject,
                Some(&project_id.to_string()),
            )
            .await?;
    } else {
        let resource_id = format!("secret_variable:{secret_id}");
        for action in [Action::Execute, Action::DelegateCredentials] {
            build_policy_evaluation_service(state)
                .ensure_access(
                    context,
                    action,
                    ResourceType::SecretVariable,
                    Some(&resource_id),
                )
                .await?;
        }
    }
    let secret = state
        .repositories
        .secrets
        .get_variable_by_id(secret_id)
        .await?
        .ok_or_else(|| {
            AppError::Validation("Project credential is not an existing named secret".into())
        })?;
    if secret.kind != SECRET_KIND_NAMED || secret.is_protected {
        return Err(AppError::Forbidden(
            "Project credential cannot be used for acquisition".into(),
        ));
    }
    Ok(())
}

fn project_entries(entries: Vec<SnapshotEntry>) -> Vec<ProjectEntry> {
    entries
        .into_iter()
        .map(|entry| ProjectEntry {
            path: entry.path,
            content: match entry.content {
                SnapshotContent::File { bytes, executable } => {
                    ProjectEntryContent::File { bytes, executable }
                }
                SnapshotContent::Symlink { target } => ProjectEntryContent::Symlink { target },
            },
        })
        .collect()
}
