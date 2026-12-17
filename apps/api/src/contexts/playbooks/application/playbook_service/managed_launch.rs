use std::collections::HashMap;

use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use uuid::Uuid;

use super::{
    AppError, AuthorizedSiteRunner, LaunchAuthorizationSnapshot, LaunchInventory, LaunchOptions,
    LaunchSpec, ManagedLaunchSelection, OutboundRecipient, PLAYBOOK_RUN_DEFAULT_TIMEOUT_SECONDS,
    ParameterOverrides, PlaybookRepository, PlaybookRunGroupCreated, PlaybookService, Principal,
    ProjectEntryContent, ProjectSource, RequestContext, ResolvedTarget, TemplateLaunchChecks,
    VarsSchemaSource, launch_principal_ids, resolve_launch_options, runner_authorization_context,
    validate_explicit_target_ids, validate_workspace_job_template,
};
use super::{canonical_json, purpose_hmac_sha256};
use crate::contexts::playbooks::domain::{
    InventorySelection, PlaybookRunStatus, repeat_parameter_values, resolve_vars_schema,
    schema_declares_secrets,
};
use piping_inventory_domain::access_control::domain::ResourceType;

const DIGEST_PREFIX: &str = "v1.";
const DIGEST_KEY_PURPOSE: &str = "piping.playbook.managed-launch.launch-spec.v1";

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(untagged)]
pub enum ManagedLaunchSource {
    Template(ManagedTemplateLaunchSource),
    Project(ManagedProjectLaunchSource),
}

impl ManagedLaunchSource {
    pub(crate) fn template_id(&self) -> Option<Uuid> {
        match self {
            Self::Template(source) => Some(source.template_id),
            Self::Project(_) => None,
        }
    }
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum TemplateLaunchKind {
    Template,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ManagedTemplateLaunchSource {
    #[serde(rename = "kind")]
    _kind: TemplateLaunchKind,
    template_id: Uuid,
    /// Revision shown before opening preparation.
    revision_id: Uuid,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
enum ProjectLaunchKind {
    Project,
}

#[derive(Debug, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ManagedProjectLaunchSource {
    #[serde(rename = "kind")]
    _kind: ProjectLaunchKind,
    project_id: Uuid,
    revision_id: Uuid,
    playbook_path: String,
    execution_environment_id: Uuid,
    #[serde(default, skip_serializing_if = "VarsSchemaSource::is_none")]
    vars_schema: VarsSchemaSource,
}

/// Why a repeated launch draft is only partially prefilled.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, utoipa::ToSchema)]
#[serde(rename_all = "snake_case")]
pub enum RepeatManagedLaunchBlockedReason {
    /// The saved revision is inaccessible, missing or no longer the job's
    /// selected revision.
    RevisionUnavailable,
    /// The template or project anchor, or one of its readable dependencies, can
    /// no longer be used.
    SourceUnavailable,
    /// The original run used runner-native inventory and has no managed source.
    NativeInventory,
    /// Declared non-secret inputs could not be safely reconstructed.
    InputsUnavailable,
}

/// One original target that is still readable, connectable and delegable.
#[derive(Debug, Clone, Serialize, utoipa::ToSchema)]
pub struct RepeatManagedLaunchTarget {
    pub target_id: Uuid,
    pub source_id: Uuid,
    pub source_kind: String,
    pub name: String,
}

/// REST-only prefill for the existing managed launch preview/confirm flow.
#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct RepeatManagedLaunchDraft {
    /// Reusable managed source, or `null` when the operator must choose one.
    pub source: Option<ManagedLaunchSource>,
    /// Project anchor for a readable template source.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub project_id: Option<Uuid>,
    pub targets: Vec<RepeatManagedLaunchTarget>,
    /// Number of original targets omitted because they are not eligible.
    pub omitted_targets: u32,
    /// Non-secret declared scalar values still accepted by the current schema.
    pub extra_vars: Value,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub blocked_reason: Option<RepeatManagedLaunchBlockedReason>,
}

#[derive(Debug, Deserialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct ManagedLaunchInput {
    pub source: ManagedLaunchSource,
    /// Explicit nonempty selection. Native inventory is not a managed selection.
    pub target_ids: Vec<Uuid>,
    pub overrides: Option<ParameterOverrides>,
    pub service_principal_id: Option<Uuid>,
    /// Explicitly selected outbound runner. Absent keeps the bundled runner path.
    #[serde(default)]
    pub outbound_runner: Option<OutboundRunnerSelection>,
}

/// Non-secret identity of one admin-enrolled outbound runner.
#[derive(Debug, Clone, Copy, Deserialize, Serialize, utoipa::ToSchema)]
#[serde(deny_unknown_fields)]
pub struct OutboundRunnerSelection {
    pub runner_id: Uuid,
    /// Generation observed when the operator selected the runner.
    pub generation: i64,
}

#[derive(Debug, Serialize, utoipa::ToSchema)]
pub struct ManagedLaunchPreview {
    pub launch_digest: String,
    pub revision_id: Uuid,
    pub tree_sha256: String,
    pub execution_environment_id: Uuid,
    pub image_digest: String,
    pub playbook_paths: Vec<String>,
    pub targets: Vec<ResolvedTarget>,
    /// Bound recipient, covered by `launch_digest`; `null` for bundled dispatch.
    pub outbound_recipient: Option<OutboundRecipient>,
}

struct PreparedManagedLaunch {
    principal: Principal,
    authorization: LaunchAuthorizationSnapshot,
    spec: LaunchSpec,
    mac: [u8; 32],
}

/// The source half of a repeated draft, before target eligibility is applied.
struct RepeatSourceDraft {
    source: Option<ManagedLaunchSource>,
    project_id: Option<Uuid>,
    target_set_id: Option<Uuid>,
    extra_vars: Value,
    blocked_reason: Option<RepeatManagedLaunchBlockedReason>,
}

impl RepeatSourceDraft {
    fn unavailable(reason: RepeatManagedLaunchBlockedReason, target_set_id: Option<Uuid>) -> Self {
        Self {
            source: None,
            project_id: None,
            target_set_id,
            extra_vars: json!({}),
            blocked_reason: Some(reason),
        }
    }
}

async fn repeat_read_allowed(
    authorizer: &dyn super::PlaybookLaunchAuthorizer,
    context: &RequestContext,
    resource: ResourceType,
    id: Uuid,
) -> Result<bool, AppError> {
    match authorizer
        .authorize_launch_read(context, resource, id)
        .await
    {
        Ok(()) => Ok(true),
        Err(AppError::Forbidden(_)) => Ok(false),
        Err(error) => Err(error),
    }
}

impl<R: PlaybookRepository> PlaybookService<R> {
    async fn prepare_project_launch(
        &self,
        source: ManagedProjectLaunchSource,
        selection: ManagedLaunchSelection<'_>,
        overrides: &Value,
        principal: &Principal,
        policy_context: Option<&RequestContext>,
        caller: &RequestContext,
    ) -> Result<LaunchSpec, AppError> {
        let ManagedProjectLaunchSource {
            project_id,
            revision_id,
            playbook_path,
            execution_environment_id,
            vars_schema,
            ..
        } = source;
        let authorizer = self.launch_authorizer()?;
        if policy_context.is_none() {
            authorizer
                .authorize_project_launch(
                    &Principal::user(caller.require_authenticated_user_id()?),
                    Some(caller),
                    project_id,
                    revision_id,
                    execution_environment_id,
                )
                .await?;
        }
        authorizer
            .authorize_project_launch(
                principal,
                policy_context,
                project_id,
                revision_id,
                execution_environment_id,
            )
            .await?;
        let project = self
            .repo
            .get_project(project_id)
            .await?
            .filter(|project| project.id == project_id)
            .ok_or_else(|| AppError::NotFound("Playbook project not found".into()))?;
        if matches!(project.source, ProjectSource::System { .. }) {
            return Err(AppError::Validation(
                "A built-in project must run through its saved job".into(),
            ));
        }
        let revision = self
            .checked_project_revision(project_id, revision_id)
            .await?;
        if !revision.entries.iter().any(|entry| {
            entry.path == playbook_path && matches!(entry.content, ProjectEntryContent::File { .. })
        }) {
            return Err(AppError::Validation(
                "The entrypoint is not a regular file in the selected revision".into(),
            ));
        }
        let (options, vars_schema) = resolve_launch_options(
            LaunchOptions {
                argv: Vec::new(),
                extra_vars: json!({}),
                limit: None,
                env: Default::default(),
                secret_refs: Default::default(),
                timeout_seconds: PLAYBOOK_RUN_DEFAULT_TIMEOUT_SECONDS as u32,
            },
            &vars_schema,
            &revision.entries,
            overrides,
        )?;
        let (image, image_digest) = self
            .resolve_launch_image(execution_environment_id, selection.outbound_runner)
            .await?;
        let targets = self
            .repo
            .resolve_targets_by_ids(selection.target_ids)
            .await?;
        if targets
            .iter()
            .any(|target| target.name.trim().is_empty() || target.name.contains('\0'))
        {
            return Err(AppError::Validation(
                "Resolved target hostname is invalid".into(),
            ));
        }
        Ok(LaunchSpec {
            catalog_capability: None,
            template_id: None,
            project_id,
            revision_id,
            tree_sha256: revision.tree_sha256,
            execution_environment_id,
            image,
            image_digest,
            workdir: ".".into(),
            playbook_paths: vec![playbook_path],
            inventory: LaunchInventory::Managed {
                target_set_id: None,
            },
            vars_schema,
            options,
            targets: targets
                .into_iter()
                .map(|target| ResolvedTarget {
                    hostname: target.name,
                    target_id: Some(target.target_id),
                    source_id: Some(target.source_id),
                })
                .collect(),
            outbound_recipient: None,
        })
    }

    /// Bind one explicitly selected outbound runner into the immutable spec.
    ///
    /// The runner row is the authority: the site, generation and enrollment all
    /// come from it, never from the caller. Every selected target must resolve
    /// to that exact site through the canonical Inventory projection, so a
    /// mixed-site or relabeled selection is refused before a run group exists.
    pub(super) async fn bind_outbound_recipient(
        &self,
        principal: &Principal,
        request_context: Option<&RequestContext>,
        spec: &mut LaunchSpec,
        selection: OutboundRunnerSelection,
    ) -> Result<(), AppError> {
        if selection.generation < 1 {
            return Err(AppError::Validation(
                "Outbound runner generation must be positive".into(),
            ));
        }
        if !matches!(&spec.inventory, LaunchInventory::Managed { .. }) {
            return Err(AppError::Validation(
                "An outbound runner requires a managed Inventory selection".into(),
            ));
        }
        let AuthorizedSiteRunner {
            runner_id,
            site_id,
            generation,
        } = self
            .authorize_site_runner_for_principal(principal, request_context, selection.runner_id)
            .await?;
        if generation != selection.generation {
            return Err(AppError::Conflict(
                "Outbound runner generation changed. Prepare the launch again.".into(),
            ));
        }
        let mut target_ids = Vec::with_capacity(spec.targets.len());
        for target in &spec.targets {
            let target_id = target.target_id.ok_or_else(|| {
                AppError::Validation(
                    "Outbound launch targets must be explicit Inventory targets".into(),
                )
            })?;
            target_ids.push(target_id);
        }
        let distinct: std::collections::HashSet<_> = target_ids.iter().copied().collect();
        if target_ids.is_empty() || distinct.len() != target_ids.len() {
            return Err(AppError::Validation(
                "Outbound launch selection must be nonempty and distinct".into(),
            ));
        }
        let resolved = self.repo.resolve_targets_by_ids(&target_ids).await?;
        if resolved.len() != target_ids.len()
            || resolved
                .iter()
                .any(|target| target.site_id != Some(site_id))
        {
            return Err(AppError::Conflict(
                "Every selected target must belong to the outbound runner's site".into(),
            ));
        }
        spec.outbound_recipient = Some(OutboundRecipient {
            runner_id,
            site_id,
            generation,
        });
        Ok(())
    }

    async fn prepare_managed_launch(
        &self,
        input: ManagedLaunchInput,
        context: &RequestContext,
    ) -> Result<PreparedManagedLaunch, AppError> {
        let (user_id, api_token_id) = self.manual_launch_caller(context)?;
        let target_ids = validate_explicit_target_ids(&input.target_ids)?;
        if input.outbound_runner.is_some()
            && self
                .outbound_max_targets
                .is_some_and(|max| input.target_ids.len() > max as usize)
        {
            return Err(AppError::Validation(
                "The outbound run exceeds the maximum number of targets per group".into(),
            ));
        }
        let (principal, policy_context) = self
            .request_launch_principal(context, input.service_principal_id)
            .await?;
        let authorizer = self.launch_authorizer()?;
        authorizer
            .authorize_launch_target_reads(context, &input.target_ids)
            .await?;
        let overrides = input.overrides.unwrap_or_default();
        let selection = ManagedLaunchSelection {
            target_ids: &input.target_ids,
            outbound_runner: input.outbound_runner,
        };
        let mut spec = match input.source {
            ManagedLaunchSource::Template(ManagedTemplateLaunchSource {
                template_id,
                revision_id,
                ..
            }) => {
                self.prepare_launch_with_targets(
                    template_id,
                    None,
                    overrides.extra_vars(),
                    None,
                    &principal,
                    policy_context,
                    TemplateLaunchChecks::ConfirmedSelection {
                        caller: context,
                        revision_id,
                        selection,
                    },
                )
                .await?
            }
            ManagedLaunchSource::Project(project) => {
                self.prepare_project_launch(
                    project,
                    selection,
                    overrides.extra_vars(),
                    &principal,
                    policy_context,
                    context,
                )
                .await?
            }
        };
        let resolved_ids: std::collections::HashSet<_> = spec
            .targets
            .iter()
            .filter_map(|target| target.target_id)
            .collect();
        if target_ids != resolved_ids
            || spec.targets.len() != target_ids.len()
            || spec.targets.iter().any(|target| target.source_id.is_none())
        {
            return Err(AppError::Conflict(
                "The selected targets changed. Prepare the launch again.".into(),
            ));
        }
        let authorization = authorizer
            .authorize_launch(&principal, policy_context, &spec)
            .await?;
        if let Some(runner) = selection.outbound_runner {
            let runner_context = runner_authorization_context(&principal, context);
            self.bind_outbound_recipient(&principal, runner_context, &mut spec, runner)
                .await?;
        }
        let (_, service_principal_id) = launch_principal_ids(&principal);
        let mac = launch_mac(&spec, user_id, api_token_id, service_principal_id)?;
        Ok(PreparedManagedLaunch {
            principal,
            authorization,
            spec,
            mac,
        })
    }

    pub async fn preview_managed_launch(
        &self,
        input: ManagedLaunchInput,
        context: &RequestContext,
    ) -> Result<ManagedLaunchPreview, AppError> {
        let PreparedManagedLaunch { spec, mac, .. } =
            self.prepare_managed_launch(input, context).await?;
        Ok(ManagedLaunchPreview {
            launch_digest: encode_digest(&mac),
            revision_id: spec.revision_id,
            tree_sha256: spec.tree_sha256,
            execution_environment_id: spec.execution_environment_id,
            image_digest: spec.image_digest,
            playbook_paths: spec.playbook_paths,
            targets: spec.targets,
            outbound_recipient: spec.outbound_recipient,
        })
    }

    pub async fn confirm_managed_launch(
        &self,
        input: ManagedLaunchInput,
        expected_digest: &str,
        context: &RequestContext,
    ) -> Result<PlaybookRunGroupCreated, AppError> {
        let expected = decode_digest(expected_digest)?;
        let prepared = self.prepare_managed_launch(input, context).await?;
        if !openssl::memcmp::eq(&prepared.mac, &expected) {
            return Err(AppError::Conflict(
                "The launch inputs changed. Prepare the launch again.".into(),
            ));
        }
        if prepared.spec.outbound_recipient.is_some() && self.outbound_max_targets.is_none() {
            return Err(AppError::Conflict(
                "Outbound runner dispatch is not available".into(),
            ));
        }
        self.create_manual_run_group(
            prepared.spec,
            &prepared.principal,
            Value::Object(Default::default()),
            prepared.authorization,
            context,
        )
        .await
    }

    /// Prefill from a failed launch without reusing its authority or creating a run.
    pub async fn repeat_managed_launch_draft(
        &self,
        run_group_id: Uuid,
        context: &RequestContext,
    ) -> Result<RepeatManagedLaunchDraft, AppError> {
        self.manual_launch_caller(context)?;
        let group = self
            .repo
            .get_run_group(run_group_id)
            .await?
            .ok_or_else(|| AppError::NotFound("Playbook run group not found".into()))?;
        if !matches!(
            group.status,
            PlaybookRunStatus::Failed | PlaybookRunStatus::TimedOut
        ) {
            return Err(AppError::Conflict(
                "Only a failed or timed out run can be repeated".into(),
            ));
        }
        let spec = &group.launch_spec;
        if spec.outbound_recipient.is_some() {
            return Err(AppError::Conflict(
                "Choose an outbound runner explicitly to repeat this launch".into(),
            ));
        }
        spec.validate_anchor()?;
        let authorizer = self.launch_authorizer()?;
        let mut source = self.repeat_source(spec, context, authorizer).await?;

        let mut original = HashMap::new();
        let mut original_ids = Vec::new();
        for target in &spec.targets {
            if let (Some(id), Some(source_id)) = (target.target_id, target.source_id)
                && let std::collections::hash_map::Entry::Vacant(entry) = original.entry(id)
            {
                entry.insert(source_id);
                original_ids.push(id);
            }
        }
        let rows = if original_ids.is_empty()
            || matches!(spec.inventory, LaunchInventory::Native { .. })
        {
            Vec::new()
        } else if let Some(target_set_id) = source.target_set_id {
            match self
                .repo
                .resolve_target_set_selection(target_set_id, &original_ids)
                .await?
            {
                Some(rows) => rows,
                None => {
                    // The set can disappear while resolving the draft. Keep only
                    // independently eligible targets for explicit source selection.
                    source = RepeatSourceDraft::unavailable(
                        RepeatManagedLaunchBlockedReason::SourceUnavailable,
                        None,
                    );
                    self.repo.resolve_targets_by_ids(&original_ids).await?
                }
            }
        } else {
            self.repo.resolve_targets_by_ids(&original_ids).await?
        };
        let mut candidates: HashMap<_, _> = rows
            .into_iter()
            .filter(|row| {
                original.get(&row.target_id) == Some(&row.source_id)
                    && matches!(row.source_kind.as_str(), "device" | "virtual_machine")
                    && !row.name.trim().is_empty()
                    && !row.name.contains('\0')
            })
            .map(|row| (row.target_id, row))
            .collect();
        let candidate_ids: Vec<_> = original_ids
            .into_iter()
            .filter(|id| candidates.contains_key(id))
            .collect();
        let eligible = if candidate_ids.is_empty() {
            Vec::new()
        } else {
            authorizer
                .filter_managed_launch_targets(context, &candidate_ids)
                .await?
        };
        let targets: Vec<_> = eligible
            .into_iter()
            .filter_map(|id| candidates.remove(&id))
            .map(|row| RepeatManagedLaunchTarget {
                target_id: row.target_id,
                source_id: row.source_id,
                source_kind: row.source_kind,
                name: row.name,
            })
            .collect();

        Ok(RepeatManagedLaunchDraft {
            source: source.source,
            project_id: source.project_id,
            omitted_targets: u32::try_from(spec.targets.len().saturating_sub(targets.len()))
                .map_err(|_| AppError::Validation("Too many omitted targets".into()))?,
            targets,
            extra_vars: source.extra_vars,
            blocked_reason: source.blocked_reason,
        })
    }

    async fn repeat_source(
        &self,
        spec: &LaunchSpec,
        context: &RequestContext,
        authorizer: &dyn super::PlaybookLaunchAuthorizer,
    ) -> Result<RepeatSourceDraft, AppError> {
        use RepeatManagedLaunchBlockedReason::{
            InputsUnavailable, NativeInventory, RevisionUnavailable, SourceUnavailable,
        };
        if matches!(spec.inventory, LaunchInventory::Native { .. }) {
            return Ok(RepeatSourceDraft::unavailable(NativeInventory, None));
        }
        let allowed = |resource, id| repeat_read_allowed(authorizer, context, resource, id);
        let mut draft = RepeatSourceDraft::unavailable(SourceUnavailable, None);
        let template = if let Some(id) = spec.template_id {
            if !allowed(ResourceType::PlaybookJobTemplate, id).await? {
                return Ok(draft);
            }
            let Some(template) = self.repo.get_job_template(id).await? else {
                return Ok(draft);
            };
            let InventorySelection::Managed {
                target_set_id: set_id,
            } = &template.inventory
            else {
                return Ok(draft);
            };
            if template.id != id
                || template.project_id != spec.project_id
                || !template.enabled
                || validate_workspace_job_template(&template).is_err()
                || !allowed(ResourceType::PlaybookTargetSet, *set_id).await?
            {
                return Ok(draft);
            }
            draft.target_set_id = Some(*set_id);
            Some(template)
        } else {
            None
        };
        if !allowed(ResourceType::PlaybookProject, spec.project_id).await? {
            return Ok(draft);
        }
        let Some(project) = self.repo.get_project(spec.project_id).await? else {
            return Ok(draft);
        };
        if project.id != spec.project_id
            || (template.is_none() && matches!(project.source, ProjectSource::System { .. }))
        {
            return Ok(draft);
        }
        if template.as_ref().is_some_and(|job| {
            Self::selected_template_revision_id(job, &project).ok() != Some(spec.revision_id)
        }) || !allowed(ResourceType::PlaybookProjectRevision, spec.revision_id).await?
        {
            draft.blocked_reason = Some(RevisionUnavailable);
            return Ok(draft);
        }
        let revision = match self
            .checked_project_revision(project.id, spec.revision_id)
            .await
        {
            Ok(revision) => revision,
            Err(AppError::NotFound(_) | AppError::Validation(_)) => {
                draft.blocked_reason = Some(RevisionUnavailable);
                return Ok(draft);
            }
            Err(error) => return Err(error),
        };
        if !allowed(
            ResourceType::PlaybookExecutionEnvironment,
            spec.execution_environment_id,
        )
        .await?
            || !self
                .repo
                .get_execution_environment(spec.execution_environment_id)
                .await?
                .is_some_and(|environment| {
                    environment.id == spec.execution_environment_id && environment.enabled
                })
        {
            return Ok(draft);
        }

        let (source, schema, project_id) = if let Some(job) = template {
            if job.execution_environment_id != spec.execution_environment_id
                || job.playbook_paths != spec.playbook_paths
                || job.workdir != spec.workdir
            {
                return Ok(draft);
            }
            let schema = match resolve_vars_schema(&job.vars_schema, &revision.entries) {
                Ok(schema) => schema,
                Err(AppError::Validation(_)) => {
                    draft.blocked_reason = Some(InputsUnavailable);
                    return Ok(draft);
                }
                Err(error) => return Err(error),
            };
            (
                ManagedLaunchSource::Template(ManagedTemplateLaunchSource {
                    _kind: TemplateLaunchKind::Template,
                    template_id: job.id,
                    revision_id: spec.revision_id,
                }),
                schema,
                Some(project.id),
            )
        } else {
            let [path] = spec.playbook_paths.as_slice() else {
                return Ok(draft);
            };
            if !revision.entries.iter().any(|entry| {
                entry.path == *path && matches!(entry.content, ProjectEntryContent::File { .. })
            }) {
                return Ok(draft);
            }
            let schema = spec.vars_schema.clone();
            if schema
                .as_ref()
                .is_some_and(|value| schema_declares_secrets(&value.schema))
            {
                draft.blocked_reason = Some(InputsUnavailable);
                return Ok(draft);
            }
            let vars_schema =
                schema
                    .as_ref()
                    .map_or(VarsSchemaSource::None, |value| VarsSchemaSource::Inline {
                        schema: value.schema.clone(),
                    });
            (
                ManagedLaunchSource::Project(ManagedProjectLaunchSource {
                    _kind: ProjectLaunchKind::Project,
                    project_id: project.id,
                    revision_id: spec.revision_id,
                    playbook_path: path.clone(),
                    execution_environment_id: spec.execution_environment_id,
                    vars_schema,
                }),
                schema,
                None,
            )
        };
        draft.source = Some(source);
        draft.project_id = project_id;
        draft.extra_vars = repeat_parameter_values(
            spec.vars_schema.as_ref(),
            schema.as_ref(),
            &spec.options.extra_vars,
        );
        draft.blocked_reason = None;
        Ok(draft)
    }
}

fn launch_mac(
    spec: &LaunchSpec,
    user_id: Uuid,
    api_token_id: Option<Uuid>,
    service_principal_id: Option<Uuid>,
) -> Result<[u8; 32], AppError> {
    let payload = json!({
        "user_id": user_id,
        "api_token_id": api_token_id,
        "service_principal_id": service_principal_id,
        "launch_spec": serde_json::to_value(spec)?,
    });
    let bytes = serde_json::to_vec(&canonical_json(&payload))?;
    purpose_hmac_sha256(DIGEST_KEY_PURPOSE, &bytes)
        .map_err(|_| AppError::Config("Managed launch signing key is unavailable".into()))
}

fn encode_digest(mac: &[u8; 32]) -> String {
    format!("{DIGEST_PREFIX}{}", URL_SAFE_NO_PAD.encode(mac))
}

fn decode_digest(digest: &str) -> Result<[u8; 32], AppError> {
    let invalid = || AppError::Validation("Invalid managed launch digest".into());
    let encoded = digest.strip_prefix(DIGEST_PREFIX).ok_or_else(invalid)?;
    if encoded.len() != 43 {
        return Err(invalid());
    }
    let bytes = URL_SAFE_NO_PAD.decode(encoded).map_err(|_| invalid())?;
    bytes.try_into().map_err(|_| invalid())
}
