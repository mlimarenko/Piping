import { useId, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate } from "react-router";
import { surfaceAccess } from "@/app/access";
import { AUTOMATION_SECRETS_QUERY_KEY, listAutomationSecrets } from "@/features/automation-secrets/api";
import { ApiError } from "@/shared/api/client";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { useDebouncedValue } from "@/shared/hooks/useDebouncedValue";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { trackProductEvent } from "@/shared/lib/telemetry";
import { Button } from "@/shared/ui-primitives/button";
import { DialogDescription, DialogTitle } from "@/shared/ui-primitives/dialog";
import { ScrollableDialogBody, ScrollableDialogFooter, ScrollableDialogHeader } from "@/shared/ui-primitives/scrollable-dialog";
import FormField from "@/shared/ui-shared/FormField";
import FormSelect from "@/shared/ui-shared/FormSelect";
import { TablePagination } from "@/shared/ui-shared/Pagination";
import SearchableSelect from "@/shared/ui-shared/SearchableSelect";
import {
  confirmManagedLaunch, getExecutionEnvironment, getJobTemplate, getJobTemplateVarsSchema, getProject, getProjectRevision,
  getRepeatManagedLaunchDraft, launchJobTemplate, listExecutionEnvironments, listJobTemplates, listProjects, previewManagedLaunch,
  type JobTemplate, type JobTemplateVarsSchema, type ManagedLaunchInput, type ManagedLaunchPreview,
  type PlaybookRunGroupCreated, type Project, type ProjectRevisionIdentity, type RepeatManagedLaunchDraft,
} from "./api";
import { SiteRunnerField, type SelectableSiteRunner } from "@/shared/site-runners";
import type { SelectedHost } from "./hostSelection";
import { LAUNCH_TARGET_LIMIT, launchResourceFromQuery } from "./launchReadiness";
import {
  managedLaunchCapabilities,
  managedLaunchSources,
  matchesManagedLaunchPreview,
  outboundRunnerSelection,
} from "./managedLaunch";
import { resolveLaunchEnvironment } from "./managedLaunchEnvironment";
import { useDefaultExecutionEnvironment } from "./useDefaultExecutionEnvironment";
import { launchFailureKey } from "./launchErrors";
import { PlaybookLaunchForm, PlaybookLaunchFrame } from "./PlaybookLaunchDialog";
import { jobTemplateEditorNewForProjectHref } from "./playbookEditorRoutes";
import { PLAYBOOK_TAB_ROUTES, playbookRunGroupHref } from "./playbookNavigation";
import { playbookEntrypoints } from "./projectFilesModel";
import type { Extravars } from "./varsSchema";

type RepeatProject = Pick<Extract<ManagedLaunchInput["source"], { kind: "project" }>,
  "playbook_path" | "execution_environment_id" | "vars_schema">;

type Choice =
  | { kind: "project"; projectId: string; revisionId: string; name: string; pinned?: RepeatProject }
  | { kind: "template"; templateId: string; projectId: string; revisionId?: string; name: string };

type EnvironmentChoice = { id: string; name: string };

type Reference =
  | { kind: "template"; job: JobTemplate; project: Project; revision: ProjectRevisionIdentity; schema: JobTemplateVarsSchema }
  | { kind: "project"; project: Project; revision: ProjectRevisionIdentity; paths: string[]; initialEnvironment?: EnvironmentChoice };

export type ManagedLaunchCreatedHandler = (result: PlaybookRunGroupCreated, name: string) => void;

type CatalogPreparationProps = {
  templateId: string;
  projectId: string;
  revisionId: string;
  returnHref: string;
  onBack: () => void;
  onRefresh: () => void;
  onBusyChange: (busy: boolean) => void;
};

export interface HostLaunchContext {
  target: SelectedHost;
  templateId: string;
  projectId: string;
  revisionId?: string;
  returnFocus: () => HTMLElement | null;
}

const SOURCE_PAGE_SIZE = 50;

function sourceChanged(): never {
  throw new ApiError({ status: 409, message: "Playbook source changed" });
}

async function loadReference(choice: Choice, signal: AbortSignal, managedOnly: boolean): Promise<Reference> {
  const [project, job] = await Promise.all([
    getProject(choice.projectId, signal),
    choice.kind === "template" ? getJobTemplate(choice.templateId, signal) : undefined,
  ]);
  if (project.id !== choice.projectId) sourceChanged();

  if (choice.kind === "template") {
    if (!job || job.id !== choice.templateId || job.project_id !== project.id) sourceChanged();
    if (managedOnly && job.inventory.kind !== "managed") sourceChanged();
    const revisionId = job.revision.kind === "fixed" ? job.revision.revision_id : project.current_revision_id;
    if (!revisionId || (choice.revisionId !== undefined && choice.revisionId !== revisionId)) sourceChanged();
    const schema = await getJobTemplateVarsSchema(job.id, { expectedRevisionId: revisionId, signal });
    const source = job.vars_schema ?? { kind: "none" as const };
    if (schema.project_revision_id !== revisionId || schema.source.kind !== source.kind
      || (schema.source.kind === "project_file" && source.kind === "project_file" && schema.source.path !== source.path)
      || (schema.source.kind === "inline" && source.kind === "inline" && JSON.stringify(schema.source.schema) !== JSON.stringify(source.schema))) sourceChanged();
    return { kind: "template", project, job, schema, revision: { id: revisionId, source_commit_oid: schema.source_commit_oid } };
  }

  if (project.source.kind === "system" || (!choice.pinned && project.current_revision_id !== choice.revisionId)) sourceChanged();
  const [snapshot, environment] = await Promise.all([
    getProjectRevision(project.id, choice.revisionId, signal),
    choice.pinned && getExecutionEnvironment(choice.pinned.execution_environment_id, signal),
  ]);
  if (snapshot.project_id !== project.id || snapshot.revision_id !== choice.revisionId) sourceChanged();
  const paths = playbookEntrypoints(snapshot.entries);
  if (choice.pinned && (!environment?.enabled || environment.id !== choice.pinned.execution_environment_id
    || !paths.includes(choice.pinned.playbook_path))) sourceChanged();
  return {
    kind: "project", project,
    revision: { id: snapshot.revision_id, source_commit_oid: snapshot.source_commit_oid },
    paths,
    initialEnvironment: environment ? { id: environment.id, name: environment.name } : undefined,
  };
}

function SourcePicker({ choice, onChange, disabled }: Readonly<{
  choice: Choice | null;
  onChange: (choice: Choice | null) => void;
  disabled: boolean;
}>) {
  const { t } = useTranslation();
  const permissions = usePermissions();
  const { project, template } = managedLaunchSources(permissions);
  const compact = useIsMobile();
  const id = useId();
  const [mode, setMode] = useState<Choice["kind"]>(choice?.kind ?? (project ? "project" : "template"));
  const [page, setPage] = useState(0);
  const [pageSize, setPageSize] = useState(SOURCE_PAGE_SIZE);
  const sources = useQuery({
    queryKey: ["playbooks", "launch-source-picker", permissions.scopeKey, mode, page, pageSize],
    queryFn: async () => {
      const paging = { limit: pageSize, offset: page * pageSize };
      if (mode === "project") {
        const { items, total } = await listProjects(paging);
        return {
          total,
          options: items.map(item => ({
            id: item.id, label: item.name, disabled: item.source.kind === "system" || !item.current_revision_id,
            choice: { kind: "project", projectId: item.id, revisionId: item.current_revision_id ?? "", name: item.name } satisfies Choice,
          })),
        };
      }
      const { items, total } = await listJobTemplates(paging);
      return {
        total,
        options: items.map(item => ({
          id: item.id, label: item.name, disabled: !item.enabled || item.inventory.kind !== "managed",
          choice: {
            kind: "template", templateId: item.id, projectId: item.project_id, name: item.name,
            revisionId: item.revision.kind === "fixed" ? item.revision.revision_id : undefined,
          } satisfies Choice,
        })),
      };
    },
    enabled: mode === "project" ? project : template,
    retry: false, gcTime: 0,
  });
  const options = sources.isError || sources.isFetching ? [] : sources.data?.options ?? [];
  return <div className="space-y-2">
    {project && template && <FormSelect label={t("playbooks.managedLaunch.source")}
      value={mode} disabled={disabled} onValueChange={next => { setMode(next); setPage(0); onChange(null); }}
      options={[{ value: "project", label: t("playbooks.managedLaunch.oneOff") }, { value: "template", label: t("playbooks.scheduleDraft.job") }]} />}
    <FormField label={t(mode === "project" ? "playbooks.launchDraft.project" : "playbooks.scheduleDraft.job")} htmlFor={id}>
      <SearchableSelect id={id} disabled={disabled || sources.isError} isLoading={sources.isFetching}
        items={options} value={choice?.kind === "template" ? choice.templateId : choice?.projectId ?? ""}
        selectedLabel={choice?.name} placeholder={t("playbooks.managedLaunch.choosePlaybook")}
        onValueChange={value => {
          const item = options.find(option => option.id === value && !option.disabled);
          if (item) onChange(item.choice);
        }} />
    </FormField>
    {sources.isError && <p role="alert" className="text-sm text-destructive">
      {t("playbooks.catalog.launchLoadFailed")}{" "}
      <Button size="sm" variant="outline" type="button" onClick={() => void sources.refetch()}>{t("retry")}</Button>
    </p>}
    {sources.data && (page > 0 || sources.data.total > pageSize) && !disabled && <TablePagination compact={compact}
      page={page} pageSize={pageSize}
      total={sources.data.total} onPageChange={setPage} onPageSizeChange={size => { setPageSize(size); setPage(0); }} />}
  </div>;
}

function ManagedLaunchForm({ initial, initialTargets = [], hostContext, repeat, nativeRepeat = false, requiresSiteRunner = false, returnHref, onClose, onRefresh, onBusyChange, onCreated, dialog = false }: Readonly<{
  initial?: Choice;
  initialTargets?: SelectedHost[];
  hostContext?: HostLaunchContext;
  repeat?: RepeatManagedLaunchDraft;
  /** Native repeat reuses the saved native confirmation, not a managed source picker. */
  nativeRepeat?: boolean;
  requiresSiteRunner?: boolean;
  returnHref?: string;
  onClose: () => void;
  onRefresh?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onCreated?: ManagedLaunchCreatedHandler;
  dialog?: boolean;
}>) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const permissions = usePermissions();
  const capabilities = managedLaunchCapabilities(permissions);
  const inventorySources = managedLaunchSources(permissions);
  const id = useId();
  const [choice, setChoice] = useState<Choice | null>(initial ?? null);
  const [selectedTargets, setTargets] = useState(initialTargets);
  const targets = hostContext ? [hostContext.target] : selectedTargets;
  const [entrypoint, setEntrypoint] = useState(initial?.kind === "project" ? initial.pinned?.playbook_path ?? "" : "");
  const [editedEnvironment, setEnvironment] = useState<EnvironmentChoice | null>(null);
  const [environmentChooserOpen, setEnvironmentChooserOpen] = useState(false);
  const [reviewEnvironmentName, setReviewEnvironmentName] = useState<string>();
  const [envSearch, setEnvSearch] = useState("");
  const [runner, setRunner] = useState<SelectableSiteRunner | null>(null);
  const [review, setReview] = useState<{ launch: ManagedLaunchInput; preview: ManagedLaunchPreview }>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [created, setCreated] = useState<PlaybookRunGroupCreated>();
  const flight = useRef(false);
  const alive = useRef(false);
  useLayoutEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      if (flight.current) onBusyChange?.(false);
    };
  }, [onBusyChange]);

  const reusingSource = Boolean(!nativeRepeat && repeat && initial && choice === initial);
  const inputAllowed = choice?.kind === "template" ? (reusingSource ? capabilities.managedTemplate : capabilities.template) : capabilities.project;
  const references = useQuery({
    queryKey: ["playbooks", "launch-reference", permissions.scopeKey, choice, hostContext?.target.id, Boolean(repeat)],
    queryFn: ({ signal }) => loadReference(choice!, signal, Boolean(hostContext || repeat)),
    enabled: choice !== null && inputAllowed,
    retry: false, gcTime: 0, staleTime: Infinity,
  });
  const reference = inputAllowed && !references.isError ? references.data : undefined;
  const job = reference?.kind === "template" ? reference.job : undefined;
  const nativeCatalog = Boolean(initial && !hostContext && (!repeat || nativeRepeat) && job?.inventory.kind === "native");
  const runnerEnvironment = useQuery({
    queryKey: ["playbooks", "launch-environment", permissions.scopeKey, job?.execution_environment_id],
    queryFn: () => getExecutionEnvironment(job!.execution_environment_id),
    enabled: Boolean(job?.execution_environment_id),
    staleTime: Infinity,
    retry: false,
  });
  const needsNativeSecrets = nativeCatalog && Object.keys(job?.options.secret_refs ?? {}).length > 0;
  const canListNativeSecrets = needsNativeSecrets && permissions.can("READ", "SECRET_VARIABLE");
  const nativeSecrets = useQuery({
    queryKey: [...AUTOMATION_SECRETS_QUERY_KEY, "catalogue-preparation", permissions.scopeKey],
    queryFn: listAutomationSecrets,
    enabled: canListNativeSecrets,
    retry: false, gcTime: 0,
  });
  const canLaunch = choice?.kind === "template" ? nativeCatalog ? capabilities.template : capabilities.managedTemplate
    : choice?.kind === "project" ? inventorySources.project : inventorySources.project || inventorySources.template;
  // A site runner can only be bound to a managed launch. The server filters the
  // choices by the caller's explicit ExecuteNative grant; the picker never
  // infers authority from project or Inventory permissions.
  const runnerSelectable = Boolean(reference) && canLaunch
    && (reference?.kind === "project" || job?.inventory.kind === "managed");
  const envTerm = useDebouncedValue(envSearch.trim());
  const pinnedEnvironment = reference?.kind === "project" ? reference.initialEnvironment : undefined;
  const defaultEnvironment = useDefaultExecutionEnvironment(
    reference?.kind === "project" && capabilities.project && !editedEnvironment && !pinnedEnvironment,
  );
  const environmentAbsent = defaultEnvironment.isError && !editedEnvironment;
  const showEnvironmentChooser = environmentChooserOpen || environmentAbsent;
  const environments = useQuery({
    queryKey: ["playbooks", "launch-environments", permissions.scopeKey, envTerm],
    queryFn: () => listExecutionEnvironments({ search: envTerm || undefined, limit: 40 }),
    enabled: reference?.kind === "project" && capabilities.project && showEnvironmentChooser,
    retry: false, gcTime: 0,
  });
  const envOptions = environments.isError || environments.isFetching || envTerm !== envSearch.trim() ? [] : environments.data?.items ?? [];
  const environmentListFailed = showEnvironmentChooser && environments.isError;
  const expectedPaths = reference?.kind === "project" ? [entrypoint] : job?.playbook_paths ?? [];
  const environment = reference?.kind === "project"
    ? resolveLaunchEnvironment({
        chosen: editedEnvironment,
        pinned: pinnedEnvironment,
        serverDefault: defaultEnvironment.data
          ? { id: defaultEnvironment.data.id, name: defaultEnvironment.data.name }
          : undefined,
      })
    : null;
  const usingServerDefault = reference?.kind === "project"
    && !editedEnvironment && !pinnedEnvironment && Boolean(defaultEnvironment.data);
  const environmentId = job?.execution_environment_id ?? environment?.id ?? "";
  const projectVarsSource = choice?.kind === "project" ? choice.pinned?.vars_schema : undefined;
  const isReady = Boolean(reference && environmentId && expectedPaths.length && (reference.kind === "project"
    ? reference.paths.includes(entrypoint) && !environmentListFailed
    : job?.enabled && job.inventory.kind === "managed"));

  const changeSource = (next: Choice | null) => {
    setChoice(next);
    setReview(undefined);
    setError(undefined);
    setEntrypoint("");
    setEnvironment(null);
    setEnvironmentChooserOpen(false);
    setEnvSearch("");
    setRunner(null);
  };

  const request = async (operation: "review" | "confirm", action: () => Promise<void>) => {
    if (flight.current) return;
    flight.current = true;
    setError(undefined);
    setBusy(true);
    onBusyChange?.(true);
    try { await action(); }
    catch (failure) {
      if (!alive.current) return;
      setReview(undefined);
      const status = failure instanceof ApiError ? failure.status : 0;
      if (status === 403 && choice?.kind === "template") {
        const fresh = await references.refetch();
        if (!alive.current) return;
        if (fresh.isSuccess && fresh.data.kind === "template" && !fresh.data.job.enabled) return;
      }
      if (status === 409 && initial?.kind === "template" && onRefresh) {
        const fresh = await references.refetch();
        if (!alive.current) return;
        if (fresh.error instanceof ApiError && fresh.error.status === 409) {
          onRefresh();
          return;
        }
      }
      setError(t(launchFailureKey(failure, operation)));
    } finally {
      flight.current = false;
      if (alive.current) {
        setBusy(false);
        onBusyChange?.(false);
      }
    }
  };

  const prepare = (overrides: Extravars) => {
    if (!reference || !canLaunch || !isReady || (requiresSiteRunner && !runner) || !targets.length || targets.length > LAUNCH_TARGET_LIMIT) return;
    const outboundRunner = outboundRunnerSelection(runner);
    const launch: ManagedLaunchInput = {
      source: reference.kind === "template"
        ? { kind: "template", template_id: reference.job.id, revision_id: reference.revision.id }
        : { kind: "project", project_id: reference.project.id, revision_id: reference.revision.id, playbook_path: entrypoint, execution_environment_id: environmentId,
            ...(projectVarsSource && { vars_schema: projectVarsSource }) },
      target_ids: targets.map(host => host.id),
      ...(Object.keys(overrides).length > 0 && { overrides: { extra_vars: overrides } }),
      ...(outboundRunner && { outbound_runner: outboundRunner }),
    };
    void request("review", async () => {
      const preview = await previewManagedLaunch(launch);
      if (!matchesManagedLaunchPreview(launch, preview, environmentId, expectedPaths)) sourceChanged();
      if (alive.current) {
        setReviewEnvironmentName(environment?.name ?? runnerEnvironment.data?.name);
        setReview({ launch, preview });
      }
    });
  };

  const run = () => {
    if (!review || !canLaunch) return;
    void request("confirm", async () => {
      const result = await confirmManagedLaunch(review.launch, review.preview.launch_digest);
      if (!alive.current) return;
      trackProductEvent("playbook_job_created");
      setCreated(result);
      const name = job?.name ?? reference?.project.name ?? "";
      if (onCreated) onCreated(result, name);
      else if (surfaceAccess.playbookRuns(permissions)) await navigate(playbookRunGroupHref(result.run_group.id));
    });
  };

  // A saved native job launches through the same template endpoint as the
  // job's Run action; the catalogue card only supplies the confirmation.
  const runNative = (extraVars: Extravars) => {
    if (!job || !canLaunch) return;
    void request("confirm", async () => {
      const result = await launchJobTemplate(job.id, Object.keys(extraVars).length > 0 ? { overrides: { extra_vars: extraVars } } : {});
      if (!alive.current) return;
      trackProductEvent("playbook_job_created");
      setCreated(result);
      const name = job.name;
      if (onCreated) onCreated(result, name);
      else if (surfaceAccess.playbookRuns(permissions)) await navigate(playbookRunGroupHref(result.run_group.id));
    });
  };

  const status = references.error instanceof ApiError ? references.error.status : undefined;
  const referenceError = references.isError ? t(status === 409
    ? repeat ? "playbooks.repeatLaunch.revision_unavailable" : "playbooks.catalog.revisionChanged"
    : status === 403 || status === 404 ? "playbooks.catalog.noLongerVisible" : "playbooks.catalog.launchLoadFailed") : undefined;
  const canSaveJob = reference?.kind === "project" && entrypoint && environmentId
    && permissions.can("CREATE", "PLAYBOOK_JOB_TEMPLATE") && surfaceAccess.playbookJobTemplates(permissions);
  const fields = (sourceLocked: boolean) => <>
    {repeat?.blocked_reason && !choice && <p role="status" className="text-sm text-status-warning">
      {t(`playbooks.repeatLaunch.${repeat.blocked_reason}`)}
    </p>}
    {Boolean(repeat?.omitted_targets) && <p role="status" className="text-sm text-status-warning">
      {t("playbooks.repeatLaunch.omittedTargets", { count: repeat?.omitted_targets })}
    </p>}
    {reusingSource && <Button variant="outline" type="button" size="sm" onClick={() => changeSource(null)} disabled={busy || sourceLocked}>
      {t("playbooks.repeatLaunch.chooseSource")}
    </Button>}
    {(!initial || (repeat && !reusingSource)) && <SourcePicker choice={choice} onChange={changeSource} disabled={busy || sourceLocked || Boolean(review)} />}
    {reference?.kind === "project" && <div className="grid min-w-0 gap-2 sm:grid-cols-2">
      <FormField label={t("playbooks.author.entrypoint")} htmlFor={`${id}-entrypoint`}>
        <SearchableSelect id={`${id}-entrypoint`} items={reference.paths.map(path => ({ id: path, label: path }))}
          value={entrypoint} onValueChange={setEntrypoint} disabled={busy || Boolean(review) || reference.paths.length === 0}
          placeholder={t(reference.paths.length ? "playbooks.gitSource.chooseEntrypoint" : "playbooks.managedLaunch.noEntrypoints")} />
      </FormField>
      <FormField label={t("navItems.executionEnvironments")} htmlFor={showEnvironmentChooser ? `${id}-environment` : undefined}>
        {environmentAbsent && <p role="status" className="text-sm text-status-warning">
          {t("playbooks.managedLaunch.environmentAbsent")}
        </p>}
        {showEnvironmentChooser
          ? <SearchableSelect id={`${id}-environment`} items={envOptions.map(item => ({ id: item.id, label: item.name, disabled: !item.enabled }))}
              value={environment?.id ?? ""} selectedLabel={environment?.name} searchValue={envSearch} onSearchValueChange={setEnvSearch}
              shouldFilter={false} isLoading={environments.isFetching || envTerm !== envSearch.trim()} disabled={busy || Boolean(review)}
              onValueChange={value => {
                const item = envOptions.find(candidate => candidate.id === value && candidate.enabled);
                if (item) setEnvironment({ id: item.id, name: item.name });
              }} placeholder={t("playbooks.page.placeholders.executionEnvironment")} />
          : environment
            ? <div className="flex flex-wrap items-center gap-2">
                <span className="text-sm text-foreground">{environment.name}</span>
                {usingServerDefault && <span className="text-xs text-muted-foreground">
                  {t("playbooks.managedLaunch.environmentDefault")}
                </span>}
                <Button type="button" size="sm" variant="outline" disabled={busy || Boolean(review)}
                  onClick={() => setEnvironmentChooserOpen(true)}>
                  {t("playbooks.managedLaunch.environmentChoose")}
                </Button>
              </div>
            : <p role="status" className="text-sm text-muted-foreground">
                {t("playbooks.managedLaunch.environmentLoading")}
              </p>}
      </FormField>
      {environmentListFailed && <p role="alert" className="text-sm text-destructive sm:col-span-2">
        {t("playbooks.managedLaunch.environmentsFailed")}{" "}
        <Button type="button" size="sm" variant="outline" onClick={() => void environments.refetch()}>{t("retry")}</Button>
      </p>}
    </div>}
    {runnerSelectable && <SiteRunnerField
      id={`${id}-site-runner`}
      value={outboundRunnerSelection(runner)}
      onChange={setRunner}
      allowBundled={!requiresSiteRunner}
      required={requiresSiteRunner}
      label={!requiresSiteRunner ? t("playbooks.launchDraft.runner") : undefined}
      hint={requiresSiteRunner ? t("playbooks.repeatLaunch.siteRunnerRequired") : undefined}
      disabled={busy || Boolean(review)}
    />}
  </>;

  const form = <PlaybookLaunchForm
    key={choice ? `${choice.kind}:${choice.kind === "template" ? choice.templateId : choice.projectId}` : null}
    open intent={job ? { jobTemplateId: job.id } : null}
    jobTemplates={job ? [job] : []} projects={reference ? [reference.project] : []}
    canLaunch={canLaunch} loading={choice !== null && references.isFetching} isSubmitting={busy}
    varsSchema={reference?.kind === "template" ? { status: "ready", data: reference.schema } : undefined}
    verifiedRevision={reference?.revision} projectReturnHref={returnHref}
    repeatLaunch={nativeRepeat}
    environmentName={reference?.kind === "template" ? runnerEnvironment.data?.name : undefined}
    referenceError={referenceError} launchError={error}
    secrets={needsNativeSecrets ? canListNativeSecrets ? launchResourceFromQuery(nativeSecrets) : { status: "failed" } : undefined}
    onRetryComposition={canListNativeSecrets ? () => { void nativeSecrets.refetch(); } : undefined}
    onRetry={referenceError || (job && !job.enabled)
      ? status === 409 ? onRefresh ?? (hostContext || repeat || nativeRepeat ? undefined : () => changeSource(null)) : () => void references.refetch()
      : undefined}
    onConfirm={nativeCatalog ? intent => runNative(intent.extraVars ?? {}) : undefined}
    managed={nativeCatalog ? undefined : {
      fields, project: reference?.project, ready: isReady && !created && (!requiresSiteRunner || Boolean(runner)),
      repeat: Boolean(repeat),
      initialExtraVars: reusingSource ? JSON.stringify(repeat?.extra_vars) : undefined,
      projectVarsSchema: projectVarsSource?.kind === "inline" ? projectVarsSource.schema : undefined,
      targets, onTargetsChange: hostContext ? undefined : setTargets, review: review?.preview, onReview: prepare,
      reviewOverrides: review?.launch.overrides?.extra_vars,
      runnerName: review?.preview.outbound_recipient && runner ? `${runner.name} · ${runner.site_name}` : undefined,
      environmentName: review ? reviewEnvironmentName : environment?.name
        ?? (reference?.kind === "template" ? runnerEnvironment.data?.name : undefined),
      onEdit: () => setReview(undefined), onRun: run,
      extraAction: canSaveJob && reference?.kind === "project" && !review && !busy ? <Button asChild size="sm" variant="outline">
        <Link to={jobTemplateEditorNewForProjectHref(reference.project.id, {
          revisionId: reference.revision.id, entrypoint, environmentId,
          returnHref: location.pathname + location.search + location.hash,
        })}>{t("playbooks.managedLaunch.createTemplate")}</Link>
      </Button> : undefined,
    }} />;
  const content = created ? <LaunchNotice title={t("playbooks.managedLaunch.queued")} message={t("playbooks.managedLaunch.queuedWithoutHistory")}>
    <Button type="button" onClick={onClose}>{t("close")}</Button>
  </LaunchNotice> : form;
  return dialog ? <PlaybookLaunchFrame open onOpenChange={onClose} busy={busy} returnFocus={hostContext?.returnFocus}>{content}</PlaybookLaunchFrame> : content;
}

export default function ManagedLaunchPreparation({ templateId, projectId, revisionId, returnHref, onBack, onRefresh, onBusyChange }: Readonly<CatalogPreparationProps>) {
  const { scopeKey } = usePermissions();
  return <ManagedLaunchForm key={`${scopeKey}:${templateId}:${revisionId}`}
    initial={{ kind: "template", templateId, projectId, revisionId, name: "" }}
    returnHref={returnHref} onClose={onBack} onRefresh={onRefresh} onBusyChange={onBusyChange} />;
}

export function ManagedLaunchDialog({ initialTargets, hostContext, onClose, onCreated }: Readonly<
  { onClose: () => void } & (
    | { initialTargets: SelectedHost[]; hostContext?: never; onCreated?: never }
    | { initialTargets?: never; hostContext: HostLaunchContext; onCreated: ManagedLaunchCreatedHandler }
  )
>) {
  const { scopeKey } = usePermissions();
  const initial: Choice | undefined = hostContext && {
    kind: "template", templateId: hostContext.templateId, projectId: hostContext.projectId, revisionId: hostContext.revisionId, name: "",
  };
  return <ManagedLaunchForm key={JSON.stringify([scopeKey, initial, hostContext?.target.id])}
    initial={initial} initialTargets={initialTargets} hostContext={hostContext} onClose={onClose} onCreated={onCreated} dialog />;
}

function repeatChoice(draft: RepeatManagedLaunchDraft | undefined): Choice | undefined {
  if (!draft?.source || draft.blocked_reason) return undefined;
  const { source } = draft;
  if (source.kind === "project") {
    return { kind: "project", projectId: source.project_id, revisionId: source.revision_id, pinned: source, name: "" };
  }
  if (draft.project_id) {
    return { kind: "template", projectId: draft.project_id, templateId: source.template_id, revisionId: source.revision_id, name: "" };
  }
}

function LaunchNotice({ title, message, error = false, detail, children }: Readonly<{
  title: string;
  message: string;
  error?: boolean;
  detail?: string;
  children: ReactNode;
}>) {
  return <>
    <ScrollableDialogHeader><DialogTitle tabIndex={-1}>{title}</DialogTitle></ScrollableDialogHeader>
    <ScrollableDialogBody className="space-y-2">
      <DialogDescription role={error ? "alert" : "status"}>{message}</DialogDescription>
      {detail && <p className="text-sm text-muted-foreground">{detail}</p>}
    </ScrollableDialogBody>
    <ScrollableDialogFooter>{children}</ScrollableDialogFooter>
  </>;
}

function NativeRepeatRecovery({ onClose, detail }: Readonly<{ onClose: () => void; detail?: string }>) {
  const { t } = useTranslation();
  const permissions = usePermissions();
  const canOpenJobs = surfaceAccess.playbookJobTemplates(permissions);
  return <LaunchNotice title={t("playbooks.repeatLaunch.title")} message={t("playbooks.repeatLaunch.nativeRecovery")} detail={detail}>
    <Button type="button" variant="outline" onClick={onClose}>{t("close")}</Button>
    {canOpenJobs && <Button asChild>
      <Link to={PLAYBOOK_TAB_ROUTES["job-templates"]}>{t("navItems.jobTemplates")}</Link>
    </Button>}
  </LaunchNotice>;
}

function RepeatStatus({ error, onClose }: Readonly<{ error?: string; onClose: () => void }>) {
  const { t } = useTranslation();
  return <LaunchNotice title={t("playbooks.repeatLaunch.title")} message={error ?? t("loading")} error={error !== undefined}>
    <Button type="button" variant="outline" onClick={onClose}>{t("back")}</Button>
  </LaunchNotice>;
}

/**
 * A failed native run has no managed source to prefill. Reuse the saved native
 * confirmation when the caller can name the job; otherwise offer a recovery
 * path instead of showing a managed target picker that cannot launch it.
 */
function NativeRepeatConfirmation({ templateId, onClose, onCreated, onBusyChange }: Readonly<{
  templateId?: string | null;
  onClose: () => void;
  onCreated?: ManagedLaunchCreatedHandler;
  onBusyChange?: (busy: boolean) => void;
}>) {
  const { t } = useTranslation();
  const { scopeKey } = usePermissions();
  const job = useQuery({
    queryKey: ["playbooks", "repeat-native-job", scopeKey, templateId],
    queryFn: ({ signal }) => getJobTemplate(templateId!, signal),
    enabled: Boolean(templateId),
    retry: false, gcTime: 0,
  });
  if (!templateId) return <NativeRepeatRecovery onClose={onClose} />;
  if (job.isLoading) return <RepeatStatus onClose={onClose} />;
  const status = job.error instanceof ApiError ? job.error.status : undefined;
  if (job.isError || !job.data) {
    return <NativeRepeatRecovery onClose={onClose}
      detail={t(status === 401 || status === 403 || status === 404
        ? "playbooks.catalog.noLongerVisible" : "playbooks.repeatLaunch.loadFailed")} />;
  }
  if (job.data.inventory.kind !== "native") {
    return <NativeRepeatRecovery onClose={onClose} detail={t("playbooks.repeatLaunch.nativeChanged")} />;
  }
  if (!job.data.enabled) {
    return <NativeRepeatRecovery onClose={onClose} detail={t("playbooks.connectionReadiness.jobDisabled")} />;
  }
  return <ManagedLaunchForm key={`native-repeat:${job.data.id}`}
    initial={{
      kind: "template", templateId: job.data.id, projectId: job.data.project_id,
      revisionId: job.data.revision.kind === "fixed" ? job.data.revision.revision_id : undefined,
      name: job.data.name,
    }}
    nativeRepeat onClose={onClose} onBusyChange={onBusyChange} onCreated={onCreated} />;
}

export function RepeatManagedLaunchDialog({ groupId, nativeTemplateId, requiresSiteRunner, onClose, onCreated, returnFocus }: Readonly<{
  groupId: string;
  /** Template anchor of the failed group, so a native repeat can reopen its saved job. */
  nativeTemplateId?: string | null;
  requiresSiteRunner?: boolean;
  onClose: () => void;
  onCreated?: ManagedLaunchCreatedHandler;
  returnFocus: () => HTMLElement | null;
}>) {
  const { t } = useTranslation();
  const { scopeKey } = usePermissions();
  const [busy, setBusy] = useState(false);
  const draft = useQuery({
    queryKey: ["playbooks", "repeat-draft", scopeKey, groupId],
    queryFn: ({ signal }) => getRepeatManagedLaunchDraft(groupId, signal),
    refetchOnMount: "always", staleTime: Infinity, gcTime: 0, retry: false,
  });
  const initial = useMemo(() => repeatChoice(draft.data), [draft.data]);
  const status = draft.error instanceof ApiError ? draft.error.status : null;
  const nativeBlocked = draft.data?.blocked_reason === "native_inventory";
  return <PlaybookLaunchFrame open onOpenChange={onClose} busy={busy} returnFocus={returnFocus}>
    {draft.isSuccess && !draft.isFetching
      ? nativeBlocked
        ? <NativeRepeatConfirmation templateId={nativeTemplateId} onClose={onClose}
            onCreated={onCreated} onBusyChange={setBusy} />
        : <ManagedLaunchForm initial={initial}
            initialTargets={draft.data.targets.flatMap(target => {
              const sourceKind = target.source_kind;
              return sourceKind === "device" || sourceKind === "virtual_machine"
                ? [{ id: target.target_id, name: target.name, sourceId: target.source_id, sourceKind, subtitle: "" }]
                : [];
            })}
             repeat={draft.data} requiresSiteRunner={requiresSiteRunner} onClose={onClose} onBusyChange={setBusy} onCreated={onCreated} />
      : <RepeatStatus onClose={onClose}
          error={draft.isError ? t(status === 401 || status === 403 || status === 404
            ? "playbooks.catalog.noLongerVisible" : "playbooks.repeatLaunch.loadFailed") : undefined} />}
  </PlaybookLaunchFrame>;
}
