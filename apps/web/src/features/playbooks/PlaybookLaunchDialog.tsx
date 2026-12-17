import { createContext, useContext, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { Button } from "@/shared/ui-primitives/button";
import { Dialog, DialogClose, DialogDescription, DialogTitle } from "@/shared/ui-primitives/dialog";
import { useUnsavedChangesGuard } from "@/shared/ui-shared/useUnsavedChangesGuard";
import { ScrollableDialogBody, ScrollableDialogContent, ScrollableDialogFooter, ScrollableDialogHeader } from "@/shared/ui-primitives/scrollable-dialog";
import SearchableSelect from "@/shared/ui-shared/SearchableSelect";
import FormSection from "@/shared/ui-shared/FormSection";
import PageState from "@/shared/ui-shared/PageState";
import type { components } from "@/shared/api/schema.gen";
import type { AutomationSecret } from "@/features/automation-secrets/api";
import type { PlaybookLaunchTargetProjection, SelectedHost } from "./hostSelection";
import type { JobTemplateVarsSchema, ManagedLaunchPreview, PlaybookTargetSetPreview, Project, ProjectRevisionIdentity } from "./api";
import FormField from "@/shared/ui-shared/FormField";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/shared/ui-primitives/collapsible";
import {
  evaluateLaunchReadiness,
  LAUNCH_TARGET_LIMIT,
  type LaunchBlocker,
  type LaunchBlockerCode,
  type LaunchResource,
} from "./launchReadiness";
import { playbookTargetSetPreviewHref } from "./playbookNavigation";
import { AutomationHelpLink } from "@/shared/ui-shared/AutomationHelpLink";
import { GitSourceSummary } from "./GitSourceSummary";
import HostMultiSelectPicker from "./HostMultiSelectPicker";
import ParametersEditor from "./ParametersEditor";
import { allowsFreeformParameters, effectiveParameters, isSecretParameter, jobVarsSchema, missingRequiredParameters, parameterErrors, parseParameterValues, parseVarsSchema, type Extravars } from "./varsSchema";

export interface PlaybookLaunchIntent {
  jobTemplateId: string;
  extraVars?: Extravars;
}

interface ManagedFormState {
  fields: ((sourceLocked: boolean) => ReactNode) | null;
  project?: Project;
  projectVarsSchema?: unknown;
  initialExtraVars?: string;
  repeat?: boolean;
  ready: boolean;
  targets: SelectedHost[];
  onTargetsChange?: (hosts: SelectedHost[]) => void;
  review?: ManagedLaunchPreview;
  reviewOverrides?: unknown;
  environmentName?: string;
  runnerName?: string;
  onReview: (overrides: Extravars) => void;
  onEdit: () => void;
  onRun: () => void;
  extraAction?: ReactNode;
}

interface PlaybookLaunchFormProps {
  open: boolean;
  intent: PlaybookLaunchIntent | null;
  onConfirm?: (intent: PlaybookLaunchIntent) => void;
  jobTemplates: components["schemas"]["JobTemplate"][];
  projects: components["schemas"]["Project"][];
  onSelectedJobTemplateIdChange?: (id: string) => void;
  loading?: boolean;
  isSubmitting?: boolean;
  canLaunch: boolean;
  quick?: boolean;
  varsSchema?: LaunchResource<JobTemplateVarsSchema>;
  verifiedRevision?: ProjectRevisionIdentity;
  projectReturnHref?: string;
  fixedTargets?: readonly PlaybookLaunchTargetProjection[];
  environmentName?: string;
  /** Preview of the saved managed target set, owned by the caller's query. */
  preview?: LaunchResource<PlaybookTargetSetPreview>;
  /** Named automation secrets, owned by the caller's query. */
  secrets?: LaunchResource<AutomationSecret[]>;
  onRetryComposition?: () => void;
  referenceError?: string;
  launchError?: string;
  onRetry?: () => void;
  managed?: ManagedFormState;
  /** Renders the same form as a repeat confirmation without implying a managed source. */
  repeatLaunch?: boolean;
}

/** Blockers explained in one place; loading and load failures own their section. */
const ALERT_BLOCKERS = new Set<LaunchBlockerCode>([
  "no-permission",
  "target-set-over-limit",
  "unbound-address",
  "empty-selection",
  "missing-secrets",
  "secrets-loading",
  "secrets-failed",
]);

const BLOCKER_MESSAGES: Record<LaunchBlockerCode, string> = {
  "no-permission": "playbooks.launchDraft.blockers.noPermission",
  "target-set-loading": "playbooks.launchDraft.blockers.targetSetLoading",
  "target-set-failed": "playbooks.launchDraft.blockers.targetSetFailed",
  "empty-target-set": "playbooks.launchDraft.blockers.emptyTargetSet",
  "empty-selection": "playbooks.launchDraft.blockers.emptySelection",
  "fixed-targets-unsupported": "playbooks.launchDraft.fixedTargetsUnsupported",
  "target-set-over-limit": "playbooks.launchDraft.blockers.targetSetOverLimit",
  "unbound-address": "playbooks.launchDraft.blockers.unboundAddress",
  "secrets-loading": "playbooks.launchDraft.blockers.secretsLoading",
  "secrets-failed": "playbooks.launchDraft.blockers.secretsFailed",
  "missing-secrets": "playbooks.launchDraft.blockers.missingSecrets",
};

function LaunchTargetsSummary({ targets }: Readonly<{ targets: readonly PlaybookLaunchTargetProjection[] }>) {
  return <ul className="break-words text-sm">
    {targets.map(target => <li key={target.id}>
      {target.name}{target.subtitle && <span className="block text-xs text-muted-foreground">{target.subtitle}</span>}
    </li>)}
  </ul>;
}

const IncompleteParameters = createContext<[boolean, (value: boolean) => void] | null>(null);

export function PlaybookLaunchFrame({ open, onOpenChange, busy, returnFocus, children }: Readonly<{
  open: boolean;
  onOpenChange: (open: boolean) => void;
  busy?: boolean;
  returnFocus?: () => HTMLElement | null;
  children: ReactNode;
}>) {
  const focusReturn = useRef<HTMLElement | null>(null);
  const content = useRef<HTMLDivElement>(null);
  const parameterState = useState(false);
  const [incomplete] = parameterState;
  const { confirmExit, discardDialog } = useUnsavedChangesGuard(open && incomplete, busy);
  const focusStep = () => {
    const target = content.current?.querySelector<HTMLElement>('[role="alert"][tabindex="-1"]')
      ?? content.current?.querySelector<HTMLElement>('h2[tabindex="-1"]');
    if (!target) return false;
    target.focus({ preventScroll: true });
    return true;
  };
  return <Dialog open={open} onOpenChange={next => {
    if (busy) return;
    if (!next && incomplete) confirmExit(() => onOpenChange(false));
    else onOpenChange(next);
  }}>
    <ScrollableDialogContent ref={content} closeDisabled={busy} aria-busy={busy} className="max-w-xl"
      onOpenAutoFocus={event => {
        focusReturn.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        if (focusStep()) event.preventDefault();
      }}
      onFocus={event => { if (event.target === event.currentTarget && !busy) focusStep(); }}
      onCloseAutoFocus={event => {
        const target = returnFocus?.() ?? focusReturn.current;
        if (target?.isConnected) { event.preventDefault(); target.focus(); }
      }}>
      <IncompleteParameters.Provider value={parameterState}>{children}</IncompleteParameters.Provider>
      {discardDialog}
    </ScrollableDialogContent>
  </Dialog>;
}

export default function PlaybookLaunchDialog({ onOpenChange, ...props }: Readonly<PlaybookLaunchFormProps & { onOpenChange: (open: boolean) => void }>) {
  return <PlaybookLaunchFrame open={props.open} onOpenChange={onOpenChange} busy={props.isSubmitting}>
    <PlaybookLaunchForm {...props} />
  </PlaybookLaunchFrame>;
}

export function PlaybookLaunchForm({ open, intent, onConfirm, jobTemplates, projects, onSelectedJobTemplateIdChange, loading = false, isSubmitting = false, canLaunch, quick = false, varsSchema, verifiedRevision, projectReturnHref, fixedTargets, environmentName, preview, secrets, onRetryComposition, referenceError, launchError, onRetry, managed, repeatLaunch = false }: Readonly<PlaybookLaunchFormProps>) {
  const { t } = useTranslation();
  const fieldId = useId();
  const reviewTitle = useRef<HTMLHeadingElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const failureRef = useRef<HTMLDivElement>(null);
  const job = jobTemplates.find((item) => item.id === intent?.jobTemplateId);
  const jobDisabled = job?.enabled === false;
  const failure = referenceError ?? (jobDisabled ? t("playbooks.connectionReadiness.jobDisabled") : launchError);
  const reviewing = Boolean(managed?.review);
  const reviewedNames = new Map<string, number>();
  managed?.review?.targets.forEach(target => reviewedNames.set(target.hostname, (reviewedNames.get(target.hostname) ?? 0) + 1));
  const checking = loading && jobDisabled;
  const previousStep = useRef({ reviewing, failure, jobDisabled, checking });
  useLayoutEffect(() => {
    const changed = previousStep.current.reviewing !== reviewing;
    const refused = failure !== undefined && previousStep.current.failure !== failure;
    const restored = previousStep.current.jobDisabled && !jobDisabled && failure === undefined;
    const stillDisabled = previousStep.current.checking && !checking && jobDisabled;
    previousStep.current = { reviewing, failure, jobDisabled, checking };
    if (!open || (!changed && !refused && !restored && !stillDisabled)) return;
    if (bodyRef.current) bodyRef.current.scrollTop = 0;
    (failureRef.current ?? reviewTitle.current)?.focus({ preventScroll: true });
  }, [checking, failure, jobDisabled, open, reviewing]);
  const [extraVars, setExtraVars] = useState(managed?.initialExtraVars ?? "{}");
  const [parametersValid, setParametersValid] = useState(true);
  const [optionalParameters, setOptionalParameters] = useState(false);
  const [incomplete, setIncomplete] = useContext(IncompleteParameters)!;
  // Managed forms are keyed by the selected source, not a transient reference read.
  const legacyTemplateId = managed ? undefined : intent?.jobTemplateId;
  useLayoutEffect(() => () => setIncomplete(false), [setIncomplete, legacyTemplateId, open]);
  const [resetKey, setResetKey] = useState({ open, legacyTemplateId });
  if (resetKey.open !== open || resetKey.legacyTemplateId !== legacyTemplateId) {
    setResetKey({ open, legacyTemplateId });
    setExtraVars("{}");
    setParametersValid(true);
    setOptionalParameters(false);
  }
  const project = managed?.project ?? projects.find((item) => item.id === job?.project_id);
  const schema = managed && !job
    ? managed.projectVarsSchema
    : jobVarsSchema(job?.vars_schema, varsSchema?.status === "ready" ? varsSchema.data : undefined);
  const schemaReady = job?.vars_schema?.kind !== "project_file" || varsSchema?.status === "ready";
  let jobValues: Extravars = {};
  let savedParametersValid = true;
  try { jobValues = parseParameterValues(JSON.stringify(job?.options.extra_vars ?? {})); } catch { savedParametersValid = false; }
  const overrides = parseParameterValues(extraVars);
  const effective = effectiveParameters(schema, jobValues, overrides);
  const missingFields = missingRequiredParameters(schema, effectiveParameters(schema, jobValues, {})).map((spec) => spec.name);
  const declaredParameters = schemaReady ? parseVarsSchema(schema).filter((spec) => !isSecretParameter(spec)) : [];
  const parameterFormAvailable = Boolean((job || (managed && project)) && schemaReady && canLaunch);
  const showParameters = parameterFormAvailable && (quick ? missingFields.length > 0
    : declaredParameters.length > 0 || Object.keys(jobValues).length > 0 || Boolean(managed?.initialExtraVars && managed.initialExtraVars !== "{}"));
  const showParameterDisclosure = parameterFormAvailable && !quick && !showParameters && allowsFreeformParameters(schema);
  const parameterTriggerId = `${fieldId}-parameters`;
  const editor = <ParametersEditor key={`${job?.id ?? project?.id}:${open}`} schema={schema}
    value={extraVars} onChange={setExtraVars} onValidityChange={setParametersValid} onIncompleteChange={setIncomplete}
    inherited={jobValues} fields={quick ? missingFields : undefined} disabled={isSubmitting || reviewing}
    labelledBy={showParameterDisclosure ? parameterTriggerId : undefined} />;
  const readiness = evaluateLaunchReadiness({
    jobReady: Boolean(job?.enabled && job.playbook_paths.length > 0 && project && (job.revision.kind === "fixed" ? job.revision.revision_id : project.current_revision_id)),
    canLaunch,
    targetSetId: job?.inventory.kind === "managed" ? job.inventory.target_set_id : null,
    adHocTargets: fixedTargets !== undefined,
    fixedTargetCount: fixedTargets?.length ?? 0,
    preview,
    secretRefs: job?.options.secret_refs ?? {},
    secrets,
  });
  const launchable = readiness.launchable && !loading && !isSubmitting && referenceError === undefined && schemaReady && savedParametersValid && parametersValid && Object.keys(parameterErrors(schema, effective)).length === 0;
  const canReview = managed?.ready && canLaunch && !loading && !isSubmitting
    && managed.targets.length > 0 && managed.targets.length <= LAUNCH_TARGET_LIMIT
    && !referenceError && schemaReady && savedParametersValid && parametersValid
    && Object.keys(parameterErrors(schema, effective)).length === 0;
  const runnerName = !managed || reviewing ? managed?.runnerName ?? t("siteRunnerField.bundled") : undefined;
  const executionEnvironment = managed && !reviewing && !job ? undefined : managed?.environmentName ?? environmentName;
  const revisionId = verifiedRevision?.id ?? (job?.revision.kind === "fixed" ? job.revision.revision_id : project?.current_revision_id);
  const revisionLabel = verifiedRevision?.source_commit_oid
    ?? (job?.revision.kind === "fixed"
      ? t("playbooks.launchDraft.pinnedRevision", { defaultValue: "Pinned revision" })
      : revisionId
        ? t("playbooks.launchDraft.currentRevision", { defaultValue: "Current revision" })
        : t("playbooks.launchDraft.revisionPending"));
  const alerts: LaunchBlocker[] = readiness.blockers.filter((blocker) => ALERT_BLOCKERS.has(blocker.code));
  const composition = readiness.composition;
  const previewFailed = job?.inventory.kind === "managed" && fixedTargets === undefined && preview?.status === "failed";
  return <>
      <ScrollableDialogHeader>
        <DialogTitle ref={reviewTitle} tabIndex={-1} className="w-fit max-w-full rounded-sm [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
          {t(reviewing ? "playbooks.managedLaunch.reviewTitle" : repeatLaunch || managed?.repeat ? "playbooks.repeatLaunch.title" : "playbooks.catalog.prepare")}
        </DialogTitle>
      </ScrollableDialogHeader>
      <ScrollableDialogBody ref={bodyRef} role="region" aria-label={t("playbooks.launchDraft.details")} tabIndex={0} className="space-y-3">
         {failure !== undefined && <div ref={failureRef} role="alert" tabIndex={-1}
           className="flex flex-wrap items-center gap-2 rounded-sm text-sm text-status-negative focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
           <span>{failure}</span>
            {(referenceError !== undefined || jobDisabled) && onRetry && <Button type="button" variant="outline" size="sm" className="min-h-11" disabled={loading || isSubmitting} onClick={onRetry}>
              {t(jobDisabled ? "playbooks.launchDraft.recheckJob" : "retry")}
            </Button>}
         </div>}
         <DialogDescription className={reviewing ? "sr-only" : undefined}>{t(managed ? reviewing ? "playbooks.managedLaunch.reviewHint"
           : managed.repeat ? "playbooks.repeatLaunch.hint" : managed.onTargetsChange ? "playbooks.managedLaunch.draftHint" : "playbooks.managedLaunch.hostDraftHint"
           : repeatLaunch ? "playbooks.repeatLaunch.hint" : onConfirm ? "playbooks.launchDraft.saved" : "playbooks.catalog.prepareHint")}</DialogDescription>
      {incomplete && (managed?.fields || onSelectedJobTemplateIdChange) && <p className="text-sm text-muted-foreground">{t("playbooks.parameters.finishBeforeLeaving")}</p>}
      {managed?.fields && <div hidden={reviewing}>{managed.fields(incomplete)}</div>}
      {onSelectedJobTemplateIdChange
        ? <FormField label={t("playbooks.scheduleDraft.job", { defaultValue: "Job template" })} htmlFor={`${fieldId}-job`}><SearchableSelect id={`${fieldId}-job`} value={intent?.jobTemplateId ?? ""} onValueChange={onSelectedJobTemplateIdChange} disabled={loading || isSubmitting || incomplete} items={jobTemplates.filter((item) => Boolean(item.project_id)).map((item) => ({ id: item.id, label: item.name }))} placeholder={t("playbooks.scheduleDraft.chooseJob", { defaultValue: "Select a job template" })} searchPlaceholder={t("search")} /></FormField>
        : job ? <p className="break-words text-sm font-medium">{job.name}</p> : loading ? <p role="status" className="text-sm text-muted-foreground">{t("loading")}</p> : null}
      {managed && !reviewing && canLaunch && !loading && !referenceError && <FormSection
        title={managed.onTargetsChange ? t("playbooks.launchDraft.fixedTargets") : t("playbooks.launchDraft.fixedTargetsCount", { count: managed.targets.length })}
        description={managed.onTargetsChange && job?.inventory.kind === "managed" ? t("playbooks.launchDraft.fixedTargetsConstraint") : undefined}
        action={job?.inventory.kind === "managed" && projectReturnHref && !isSubmitting
          ? <Link className="text-sm text-primary hover:underline" to={playbookTargetSetPreviewHref(job.inventory.target_set_id)}>{t("playbooks.launchDraft.targetPreview")}</Link> : undefined}>
        {managed.onTargetsChange ? <fieldset disabled={isSubmitting} className="min-w-0">
          <HostMultiSelectPicker selected={managed.targets} onChange={managed.onTargetsChange} explicitOnly />
        </fieldset> : <LaunchTargetsSummary targets={managed.targets} />}
        {managed.targets.length > LAUNCH_TARGET_LIMIT && <p role="alert" className="text-sm text-status-warning">{t("playbooks.launchDraft.targetLimitHint", { limit: LAUNCH_TARGET_LIMIT })}</p>}
      </FormSection>}
      {!managed && fixedTargets !== undefined && <FormSection title={t("playbooks.launchDraft.fixedTargetsCount", { count: fixedTargets.length })}
        description={t(job?.inventory.kind === "native" ? BLOCKER_MESSAGES["fixed-targets-unsupported"] : "playbooks.launchDraft.fixedTargetsConstraint")}>
        <LaunchTargetsSummary targets={fixedTargets} />
      </FormSection>}
      {!managed && job && fixedTargets === undefined && <FormSection title={t("playbooks.launchDraft.targets", { defaultValue: "Run targets" })} description={job.inventory.kind === "managed" ? t("playbooks.launchDraft.targetsHint", { defaultValue: "Resolved from the saved target set now; the server resolves it again at launch." }) : undefined}
        action={composition ? <Link className="text-sm font-medium text-primary underline-offset-4 hover:underline" to={playbookTargetSetPreviewHref(composition.targetSetId)}>{t("playbooks.launchDraft.targetPreview", { defaultValue: "Open full preview" })}</Link> : undefined}>
        {job.inventory.kind === "native" ? <>
          <p className="text-sm text-muted-foreground">{t("playbooks.launchDraft.nativeTargets")}</p>
          {job.inventory.sources.length > 0 && <div className="min-w-0">
            <p className="text-xs text-muted-foreground">{t("playbooks.launchDraft.nativeInventory", { defaultValue: "Inventory files" })}</p>
            <ul className="break-all font-mono text-xs">{job.inventory.sources.map(source => <li key={source}>{source}</li>)}</ul>
          </div>}
        </>
          : previewFailed ? <PageState kind="error" title={t(BLOCKER_MESSAGES["target-set-failed"])} action={onRetryComposition && <Button type="button" variant="outline" size="sm" disabled={isSubmitting} onClick={onRetryComposition}>{t("retry")}</Button>} />
            : !composition ? <PageState kind="loading" title={t(BLOCKER_MESSAGES["target-set-loading"])} />
              : composition.total === 0 ? <PageState kind="empty" title={t(BLOCKER_MESSAGES["empty-target-set"])} description={t("playbooks.launchDraft.emptyTargetSetHint", { defaultValue: "A saved set that resolves to no hosts would queue a run that touches nothing." })} />
                : <>
                  <dl className="grid gap-2 text-sm sm:grid-cols-3">
                    <div><dt className="text-muted-foreground">{t("playbooks.launchDraft.targetSet", { defaultValue: "Target set" })}</dt><dd className="break-words">{composition.name}</dd></div>
                    <div><dt className="text-muted-foreground">{t("playbooks.launchDraft.targetMode", { defaultValue: "Mode" })}</dt><dd>{composition.mode === "static" ? t("playbooks.launchDraft.targetModeStatic", { defaultValue: "Fixed set" }) : t("playbooks.launchDraft.targetModeDynamic", { defaultValue: "Dynamic selector" })}</dd></div>
                    <div><dt className="text-muted-foreground">{t("playbooks.launchDraft.targetCount", { defaultValue: "Hosts" })}</dt><dd className="tabular-nums">{composition.total}</dd></div>
                  </dl>
                  <p className="text-xs text-muted-foreground">{t("playbooks.launchDraft.targetLimitHint", { limit: LAUNCH_TARGET_LIMIT, defaultValue: "One launch is limited to {{limit}} hosts." })}</p>
                   <ol className="space-y-1 text-sm">{composition.sample.map((item) => <li key={`${item.target_kind}:${item.target_id}`} className="flex flex-wrap items-baseline gap-2"><span className="font-medium">{item.name}</span><span className="text-muted-foreground">{item.address?.trim() || t("playbooks.launchDraft.noAddress", { defaultValue: "No bound address" })}</span></li>)}</ol>
                  {composition.total > composition.sample.length && <p className="text-xs text-muted-foreground">{t("playbooks.launchDraft.targetSampleTruncated", { shown: composition.sample.length, total: composition.total, defaultValue: "Showing the first {{shown}} of {{total}} hosts." })}</p>}
                </>}
      </FormSection>}
      {managed ? !canLaunch && <p role="alert" className="text-sm text-status-warning">{t("playbooks.managedLaunch.noPermission")}</p>
        : alerts.length > 0 && <ul role="alert" className="space-y-1 text-sm text-status-warning">
          {alerts.map(blocker => <li key={blocker.code}>
            {t(BLOCKER_MESSAGES[blocker.code], { count: blocker.count ?? 0, limit: LAUNCH_TARGET_LIMIT })}
            {blocker.code === "secrets-failed" && onRetryComposition && <Button type="button" variant="outline" size="sm" className="ml-2"
              onClick={onRetryComposition} disabled={isSubmitting}>{t("retry")}</Button>}
          </li>)}
        </ul>}
      {managed?.review && <dl className="grid min-w-0 gap-2 text-sm sm:grid-cols-2">
        <div className="min-w-0 sm:col-span-2">
          <dt className="text-muted-foreground">{t("playbooks.launchDraft.fixedTargetsCount", { count: managed.review.targets.length })}</dt>
          <dd><ul className="break-words">
            {managed.review.targets.map(target => <li key={target.target_id}>{target.hostname}
              {(reviewedNames.get(target.hostname) ?? 0) > 1
                && <span className="block break-all font-mono text-xs text-muted-foreground">{target.target_id}</span>}
            </li>)}
          </ul></dd>
        </div>
        <div className="min-w-0">
          <dt className="text-muted-foreground">{t("playbooks.author.entrypoint")}</dt>
          <dd className="[overflow-wrap:anywhere]">{managed.review.playbook_paths.join(", ")}</dd>
        </div>
        {Boolean(managed.reviewOverrides) && <div className="min-w-0 sm:col-span-2">
          <dt className="text-muted-foreground">{t("playbooks.managedLaunch.parameterOverrides")}</dt>
          <dd><pre className="whitespace-pre-wrap hyphens-none break-words text-xs">{JSON.stringify(managed.reviewOverrides, null, 2)}</pre></dd>
        </div>}
      </dl>}
       {showParameters ? <div hidden={reviewing}>{editor}</div> : showParameterDisclosure && (
         <Collapsible open={optionalParameters} onOpenChange={setOptionalParameters} disabled={isSubmitting || incomplete} hidden={reviewing}>
           <CollapsibleTrigger asChild>
              <Button id={parameterTriggerId} variant="ghost" type="button" className="-ml-2 min-h-11">{t("playbooks.parameters.title")}</Button>
           </CollapsibleTrigger>
           {(optionalParameters || Object.keys(overrides).length > 0 || !parametersValid) &&
             <CollapsibleContent forceMount className="data-[state=closed]:hidden">{editor}</CollapsibleContent>}
         </Collapsible>
       )}
      {!schemaReady && <p role="status" className="text-sm text-status-warning">{t(varsSchema?.status === "failed" ? "playbooks.parameters.schemaFailed" : "playbooks.parameters.schemaLoading", { defaultValue: varsSchema?.status === "failed" ? "The parameter schema could not be loaded. Reopen the launch to retry." : "Loading parameter declarations…" })}</p>}
      {!savedParametersValid && <p role="alert" className="text-sm text-destructive">{t("playbooks.parameters.savedInvalid", { defaultValue: "The saved parameters are invalid. Edit the job before launching." })}</p>}
      {(job || project) && <div className="min-w-0 space-y-2 border-t border-border pt-3">
        <dl className="grid min-w-0 gap-2 text-sm sm:grid-cols-2">
           {(!job || job.name !== project?.name) && <div className="min-w-0"><dt className="text-muted-foreground">{t("playbooks.launchDraft.project")}</dt><dd className="[overflow-wrap:anywhere]">{project?.name ?? t(loading ? "loading" : "playbooks.catalog.status.unavailable")}</dd></div>}
          {project?.source.kind !== "git" && <div className="min-w-0">
            <dt className="text-muted-foreground">{t("playbooks.launchDraft.revision")}</dt>
            <dd className="[overflow-wrap:anywhere]">{revisionLabel}</dd>
          </div>}
          {job && (job.inventory.kind === "native" || !managed) && <div className="min-w-0">
            <dt className="text-muted-foreground">{t("playbooks.author.entrypoint")}</dt>
            <dd className="break-words">{job.playbook_paths.join(", ")}</dd>
          </div>}
          {runnerName && <div className="min-w-0">
            <dt className="text-muted-foreground">{t("playbooks.launchDraft.runner")}</dt>
            <dd className="[overflow-wrap:anywhere]">{runnerName}</dd>
          </div>}
          {executionEnvironment && <div className="min-w-0">
            <dt className="text-muted-foreground">{t("playbooks.page.fields.executionEnvironment")}</dt>
            <dd className="[overflow-wrap:anywhere]">{executionEnvironment}</dd>
          </div>}
        </dl>
        {project?.source.kind === "git" && (job || verifiedRevision) && <GitSourceSummary project={project}
          selection={job?.revision ?? { kind: "fixed", revision_id: verifiedRevision!.id }}
           verifiedRevision={verifiedRevision} returnHref={projectReturnHref}
          disabled={isSubmitting || reviewing || Boolean(managed && !projectReturnHref)} />}
      </div>}
       {!reviewing && <div className="flex flex-wrap items-center justify-between gap-2">
         <AutomationHelpLink article="jobs-and-runs" hash="launch-checks" />
         {managed?.extraAction}
       </div>}
      </ScrollableDialogBody>
      <ScrollableDialogFooter>
         {reviewing
           ? <Button type="button" variant="outline" onClick={managed?.onEdit} disabled={isSubmitting}>{t("playbooks.managedLaunch.editInputs")}</Button>
           : <DialogClose asChild><Button type="button" variant="outline" disabled={isSubmitting}>{t(onConfirm ? "cancel" : "back")}</Button></DialogClose>}
         {managed ? <Button type="button" disabled={!canReview} onClick={() => {
           if (!canReview) return;
           if (reviewing) managed.onRun();
           else managed.onReview(overrides);
         }}>{t(reviewing
           ? isSubmitting ? "playbooks.launchDraft.submitting" : "playbooks.launchDraft.launch"
           : isSubmitting ? "playbooks.managedLaunch.pending" : "playbooks.managedLaunch.reviewAction")}</Button>
           : onConfirm && <Button type="button" disabled={!launchable} onClick={() => { if (launchable && intent) onConfirm({ jobTemplateId: intent.jobTemplateId, ...(Object.keys(overrides).length ? { extraVars: overrides } : {}) }); }}>
             {t(isSubmitting ? "playbooks.launchDraft.submitting" : "playbooks.launchDraft.launch")}
           </Button>}
      </ScrollableDialogFooter>
  </>;
}
