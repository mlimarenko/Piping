import { useMemo, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { isUuid } from "@/shared/lib/ids";
import { usePermissions } from "@/shared/auth/permissionsContext";
import PageState from "@/shared/ui-shared/PageState";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import { Button } from "@/shared/ui-primitives/button";
import { AUTOMATION_SECRETS_QUERY_KEY, listAutomationSecrets } from "@/features/automation-secrets/api";
import { createJobTemplate, getJobTemplate, getProject, getProjectRevision, listExecutionEnvironments, listPlaybookTargetSets, listProjects, updateJobTemplate, type JobTemplate, type PlaybookTargetSetListItem, type Project, type PlaybookExecutionEnvironment } from "./api";
import { JobTemplateEditor } from "./JobTemplateEditor";
import type { FailedReference } from "./PlaybookFormFields";
import { PLAYBOOK_RETURN_PARAM, playbookReturnHref, usePlaybookReturnBack } from "./playbookDetailRoutes";
import { emptyJobTemplateForm, type JobTemplateForm } from "./playbookFormModels";
import { jobTemplateForm, jobTemplateRequest, jobTemplateReturnFlowDraft, stringArrayOrNull } from "./jobTemplateModel";
import { playbookEntrypoints, projectRevisionQueryKey } from "./projectFilesModel";
import { PLAYBOOK_TAB_ROUTES, playbookCatalogJobHref } from "./playbookNavigation";
import { JOB_TEMPLATE_ENTRYPOINT_PARAM, JOB_TEMPLATE_EXECUTION_ENVIRONMENT_PARAM, JOB_TEMPLATE_PROJECT_PARAM, JOB_TEMPLATE_REVISION_PARAM, targetSetEditorNewHref } from "./playbookEditorRoutes";
import { useTargetSetReturnFlow, TARGET_SET_RETURN_LABELS } from "./targetSetReturnFlow";
import { targetSetPreviewState } from "./useTargetSetPreview";
import { getBuiltinInventoryJob } from "./api";
import { ConnectionReadiness } from "./ConnectionReadiness";
import { launchResourceFromQuery } from "./launchReadiness";
import { useConnectionReadiness } from "./useConnectionReadiness";
import { useProjectAuthOptions } from "./useProjectAuthOptions";

function JobForm({ initial, projectId, selectedRevisionId, entrypoint, environmentId, projects, targets, environments, back, failedReference }: Readonly<{
  initial?: JobTemplate;
  failedReference?: FailedReference;
  projectId: string;
  selectedRevisionId: string | null;
  entrypoint: string | null;
  environmentId: string;
  projects: Project[];
  targets: PlaybookTargetSetListItem[];
  environments: PlaybookExecutionEnvironment[];
  back: () => void;
}>) {
  const { t } = useTranslation();
  const { can, scopeKey } = usePermissions();
  const client = useQueryClient();
  const navigate = useNavigate();
  const { returnFlow, openTargetSets } = useTargetSetReturnFlow(jobTemplateReturnFlowDraft);
  const [form, setForm] = useState<JobTemplateForm>(() => returnFlow
    ? { ...returnFlow.draft.form, targetSetId: returnFlow.targetSetId || returnFlow.draft.form.targetSetId }
    : initial ? jobTemplateForm(initial) : {
      ...emptyJobTemplateForm(),
      projectId,
      executionEnvironmentId: environmentId,
      ...(selectedRevisionId && { revisionPolicy: "fixed" as const, revision: selectedRevisionId }),
      ...(selectedRevisionId && entrypoint && { name: projects[0]?.name ?? "", playbookPath: JSON.stringify([entrypoint]) }),
    });
  const [baseline] = useState<JobTemplateForm>(() => returnFlow ? returnFlow.draft.baseline : form);
  const [error, setError] = useState("");
  const selectedProject = projects.find((project) => project.id === form.projectId);
  const fromRevision = selectedRevisionId !== null;
  const fromGit = fromRevision && selectedProject?.source.kind === "git";
  const canReadRevision = can("READ", "PLAYBOOK_PROJECT_REVISION");
  const revisionId = form.revisionPolicy === "fixed" ? form.revision : selectedProject?.current_revision_id ?? "";
  const files = useQuery({
    queryKey: [...projectRevisionQueryKey(selectedProject?.id ?? "", revisionId), ...(fromRevision ? [scopeKey] : [])],
    queryFn: () => getProjectRevision(selectedProject!.id, revisionId),
    enabled: Boolean(selectedProject && revisionId && (!fromRevision || canReadRevision)),
  });
  const snapshot = fromRevision && (!canReadRevision || files.isError || files.isFetching ||
    files.data?.revision_id !== revisionId || files.data?.project_id !== selectedProject?.id) ? undefined : files.data;
  const filesByPath = useMemo(() => new Set((snapshot?.entries ?? [])
    .filter(entry => entry.content.kind === "file").map(entry => entry.path)), [snapshot]);
  const entrypointFiles = useMemo(() => fromRevision
    ? playbookEntrypoints(snapshot?.entries ?? [])
    : Array.from(filesByPath), [fromRevision, snapshot, filesByPath]);
  const selectedPaths = stringArrayOrNull(form.playbookPath);
  const unavailablePath = Boolean(fromRevision && snapshot && selectedPaths?.some(path => !filesByPath.has(path)));
  const inventoryMissing = Boolean(snapshot) && form.inventoryMode === "native"
    && (stringArrayOrNull(form.inventory) ?? []).some(path => !filesByPath.has(path));
  const unavailableSelection = !!failedReference || (fromRevision && (!snapshot || !selectedPaths?.length || unavailablePath)) || inventoryMissing;
  const canReadSecrets = can("READ", "SECRET_VARIABLE");
  const secrets = useQuery({ queryKey: AUTOMATION_SECRETS_QUERY_KEY, queryFn: listAutomationSecrets, enabled: canReadSecrets });
  const authOptions = useProjectAuthOptions(form.inventoryMode === "native");
  const revisionIdentity = form.revisionPolicy === "fixed" && files.data && files.data.revision_id === form.revision
    ? { id: files.data.revision_id, source_commit_oid: files.data.source_commit_oid }
    : undefined;
  const revisionUnavailable = form.revisionPolicy === "fixed" && Boolean(form.revision) && !files.isLoading && !revisionIdentity;
  const mutation = useMutation({
    retry: false,
    mutationFn: async () => initial ? updateJobTemplate(initial.id, jobTemplateRequest(form)) : createJobTemplate(jobTemplateRequest(form)),
    onSuccess: (job) => {
      void client.invalidateQueries({ queryKey: ["playbooks", "job-templates"] });
      void client.invalidateQueries({ queryKey: ["playbooks", "catalog"] });
      if (fromRevision) void navigate(playbookCatalogJobHref(job));
      else back();
    },
    onError: () => setError(t("playbooks.jobDraft.saveFailed", { defaultValue: "Could not save the job. Check your input and permissions, then retry." })),
  });
  const allowed = can(initial ? "UPDATE" : "CREATE", "PLAYBOOK_JOB_TEMPLATE");
  const canReadTargetSet = can("READ", "PLAYBOOK_TARGET_SET");
  const needsBuiltinLookup = Boolean(initial && projects.find((project) => project.id === initial.project_id)?.source.kind === "system");
  const builtin = useQuery({ queryKey: ["playbooks", "catalog", "system-auto-update-inventory"], queryFn: () => getBuiltinInventoryJob(), enabled: needsBuiltinLookup });
  const isBuiltinInventory = Boolean(initial && builtin.data?.template_id === initial.id);
  const connectionSelection = form.inventoryMode === "managed" && form.targetSetId ? { targetSetId: form.targetSetId } : null;
  const connectionPreview = useConnectionReadiness(connectionSelection, canReadTargetSet);
  const targetSetPreview = targetSetPreviewState(form.targetSetId, canReadTargetSet, connectionPreview);
  const enableDisabled = !form.enabled && needsBuiltinLookup && (builtin.isPending || builtin.isError
    || isBuiltinInventory && (!can("UPDATE", "SETTINGS") || connectionPreview.isPending || connectionPreview.isError));
  const openSets = (to: string) => openTargetSets(to, { form, baseline }, { labelKey: TARGET_SET_RETURN_LABELS.job });
  const createTargetSet = () => {
    if (!can("CREATE", "PLAYBOOK_TARGET_SET")) return;
    openSets(targetSetEditorNewHref());
  };
  const openTargetSetList = () => {
    if (!canReadTargetSet) return;
    openSets(PLAYBOOK_TAB_ROUTES["target-sets"]);
  };
  return <JobTemplateEditor
    form={form}
    projects={projects}
    targetSets={targets}
    executionEnvironments={environments}
    entrypointFiles={entrypointFiles}
    projectEntries={snapshot?.entries ?? []}
    entrypointFilesLoading={files.isLoading}
    entrypointFilesError={fromRevision && (!canReadRevision || files.isError || (files.data && !snapshot && !files.isFetching))
      ? t("playbooks.jobDraft.selectedUnavailable")
      : files.isError ? t("playbooks.jobDraft.filesLoadFailed", { defaultValue: "Project files could not be loaded. Retry when they are available." }) : undefined}
    entrypointHint={snapshot && unavailablePath ? t("playbooks.jobDraft.entrypointChanged")
      : fromGit && snapshot ? t(entrypointFiles.length ? "playbooks.gitSource.detectedEntrypoints" : "playbooks.gitSource.noEntrypoints") : undefined}
    projectRevisionMissing={Boolean(selectedProject && !revisionId)}
    inventoryMissing={inventoryMissing}
    secrets={secrets.data ?? []}
    secretsLoading={secrets.isLoading}
    authOptions={authOptions}
    revisionIdentity={revisionIdentity}
    revisionLoading={files.isLoading}
    revisionUnavailable={revisionUnavailable}
    secretsError={!canReadSecrets
      ? t("playbooks.jobDraft.noSecretReadAccess", { defaultValue: "You do not have permission to read secrets. Saved secret references are kept." })
      : secrets.isError ? t("playbooks.jobDraft.secretsLoadFailed", { defaultValue: "Secrets could not be loaded. Retry to edit secret references." }) : undefined}
    onFormChange={setForm}
    onBack={back}
    submitting={mutation.isPending}
    editing={Boolean(initial)}
    dirty={JSON.stringify(form) !== JSON.stringify(baseline)}
    failedReference={failedReference}
    referenceError={error || (!allowed ? t("playbooks.permissionDenied", { defaultValue: "You do not have permission to save this job." }) : undefined)}
    saveBlocked={unavailableSelection}
    onSave={allowed ? () => { if (!unavailableSelection) { setError(""); mutation.mutate(); } } : undefined}
    targetSetPreview={targetSetPreview}
    focusTargetSet={Boolean(returnFlow)}
    onCreateTargetSet={can("CREATE", "PLAYBOOK_TARGET_SET") ? createTargetSet : undefined}
    onBrowseTargetSets={canReadTargetSet ? openTargetSetList : undefined}
    enableDisabled={enableDisabled}
    enableDescription={isBuiltinInventory ? t("playbooks.connectionReadiness.explicitEnable", { defaultValue: "The built-in inventory job starts disabled. An administrator must enable it explicitly; startup and upgrades preserve that choice." }) : undefined}
    readiness={connectionSelection && <ConnectionReadiness preview={canReadTargetSet ? launchResourceFromQuery(connectionPreview) : { status: "failed" }} pending={connectionPreview.isFetching} onRetry={() => { void connectionPreview.refetch(); }} />}
  />;
}

export default function JobTemplateEditorPage() {
  const { jobId } = useParams();
  const [params] = useSearchParams();
  const { t } = useTranslation();
  const { scopeKey } = usePermissions();
  const back = usePlaybookReturnBack(playbookReturnHref(params.get(PLAYBOOK_RETURN_PARAM), PLAYBOOK_TAB_ROUTES["job-templates"]));
  const projectId = params.get(JOB_TEMPLATE_PROJECT_PARAM);
  const selectedRevisionId = jobId ? null : params.get(JOB_TEMPLATE_REVISION_PARAM);
  const fromRevision = selectedRevisionId !== null;
  const invalidSelection = fromRevision && (!isUuid(projectId) || !isUuid(selectedRevisionId));
  const entrypoint = params.get(JOB_TEMPLATE_ENTRYPOINT_PARAM);
  const environmentId = params.get(JOB_TEMPLATE_EXECUTION_ENVIRONMENT_PARAM);
  const projects = useQuery({ queryKey: ["playbooks", "projects"], queryFn: () => listProjects({ limit: 100, offset: 0 }), enabled: !fromRevision });
  const selectedProject = useQuery({
    queryKey: ["playbooks", "project", scopeKey, projectId],
    queryFn: ({ signal }) => getProject(projectId!, signal),
    enabled: fromRevision && !invalidSelection,
    gcTime: 0,
  });
  const targets = useQuery({ queryKey: ["playbooks", "target-sets", "all"], queryFn: () => listPlaybookTargetSets({ limit: 100, offset: 0 }) });
  const environments = useQuery({ queryKey: ["playbooks", "execution-environments"], queryFn: () => listExecutionEnvironments({ limit: 100, offset: 0 }) });
  const job = useQuery({ queryKey: ["playbooks", "job-templates", jobId], queryFn: () => getJobTemplate(jobId ?? ""), enabled: Boolean(jobId) });
  const queries = [fromRevision ? selectedProject : projects, targets, environments, ...(jobId ? [job] : [])];
  const failure = queries.find((query) => query.isLoadingError);
  if (failure || queries.some((query) => query.isLoading)) return <EntityEditorPage scope="routed" title={t("playbooks.page.dialogs.jobTemplate.title")} onBack={back} backLabel={t("back")}><PageState kind={failure ? "error" : "loading"} description={failure === selectedProject ? t("playbooks.jobDraft.selectedUnavailable") : undefined} action={failure ? <Button onClick={() => { void failure.refetch(); }}>{t("retry")}</Button> : undefined} /></EntityEditorPage>;
  if (fromRevision && (invalidSelection || !selectedProject.data || selectedProject.data.id !== projectId || selectedProject.data.source.kind === "system")) return <EntityEditorPage scope="routed"
    title={t("playbooks.page.dialogs.jobTemplate.title")} onBack={back} backLabel={t("back")}>
    <PageState kind="error" title={t("playbooks.jobDraft.selectedUnavailable")} />
  </EntityEditorPage>;
  return <JobForm key={jobId ?? (fromRevision ? `${projectId}:${selectedRevisionId}:${entrypoint ?? ""}` : "new")} initial={job.data} projectId={isUuid(projectId) ? projectId : ""}
    failedReference={queries.find(query => query.isRefetchError)}
    selectedRevisionId={selectedRevisionId} entrypoint={entrypoint} environmentId={isUuid(environmentId) ? environmentId : ""}
    projects={fromRevision && selectedProject.data ? [selectedProject.data] : projects.data?.items ?? []}
    targets={targets.data?.items ?? []} environments={environments.data?.items ?? []} back={back} />;
}
