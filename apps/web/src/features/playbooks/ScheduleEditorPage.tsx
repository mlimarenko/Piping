import { useEffect, useEffectEvent, useRef, useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { surfaceAccess } from "@/app/access";
import { SEARCH_SEED_PARAM } from "@/shared/hooks/useSearchSeed";
import { isUuid } from "@/shared/lib/ids";
import { usePermissions } from "@/shared/auth/permissionsContext";
import PageState from "@/shared/ui-shared/PageState";
import { Button } from "@/shared/ui-primitives/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from "@/shared/ui-primitives/dialog";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import { createPlaybookSchedule, getJobTemplate, getSchedule, listJobTemplates, listPlaybookTargetSets, previewPlaybookTargetSet, updatePlaybookSchedule, type JobTemplate, type PlaybookSchedule, type PlaybookTargetSetListItem, type ResolvedTarget } from "./api";
import { ScheduleEditor } from "./ScheduleEditor";
import type { FailedReference } from "./PlaybookFormFields";
import { ScheduleExecutionSummary } from "./ScheduleExecutionSummary";
import { emptyScheduleForm, type ScheduleForm } from "./playbookFormModels";
import { fixedSnapshotTargets, fixedTargetsFromPreview, scheduleForm, scheduleRequest, scheduleReturnFlowDraft, snapshotDiff, updateScheduleRequest, type ScheduleSnapshotDiff } from "./scheduleModel";
import { PLAYBOOK_RETURN_PARAM, playbookReturnHref, usePlaybookReturnBack } from "./playbookDetailRoutes";
import { PLAYBOOK_TAB_ROUTES } from "./playbookNavigation";
import { SCHEDULE_TEMPLATE_PARAM, targetSetEditorNewHref } from "./playbookEditorRoutes";
import { useTargetSetReturnFlow, TARGET_SET_RETURN_LABELS } from "./targetSetReturnFlow";
import type { TargetSetPreviewState } from "./TargetSetPicker";
import { useJobVarsSchema } from "./useJobVarsSchema";
import { launchResourceFromQuery } from "./launchReadiness";
import { ConnectionReadiness } from "./ConnectionReadiness";
import { useConnectionReadiness } from "./useConnectionReadiness";

function SnapshotChangeList({ title, items }: Readonly<{ title: string; items: ResolvedTarget[] }>) {
  if (!items.length) return null;
  return <div className="min-w-0">
    <p className="text-sm font-medium text-foreground">{title}</p>
    <ul className="mt-1 list-disc space-y-0.5 pl-5 text-sm text-muted-foreground">
      {items.map((item) => <li key={item.target_id ?? item.hostname} className="break-words">{item.hostname}</li>)}
    </ul>
  </div>;
}

function ScheduleFormPage({ initial, linkedJob, jobs, targets, targetsReady, back, failedReference }: Readonly<{ initial?: PlaybookSchedule; linkedJob?: JobTemplate; jobs: JobTemplate[]; targets: PlaybookTargetSetListItem[]; targetsReady: boolean; back: () => void; failedReference?: FailedReference }>) {
  const { t } = useTranslation();
  const permissions = usePermissions();
  const { can } = permissions;
  const client = useQueryClient();
  const navigate = useNavigate();
  const { returnFlow: flow, openTargetSets } = useTargetSetReturnFlow(scheduleReturnFlowDraft);
  const returnFlow = linkedJob && flow?.draft.form.jobTemplateId !== linkedJob.id ? null : flow;
  const [form, setForm] = useState<ScheduleForm>(() => returnFlow?.draft.form ??
    (initial ? scheduleForm(initial) : { ...emptyScheduleForm(), jobTemplateId: linkedJob?.id ?? "" }));
  const [baseline] = useState<ScheduleForm>(() => returnFlow ? returnFlow.draft.baseline : form);
  const varsSchema = useJobVarsSchema(jobs.find((job) => job.id === form.jobTemplateId));
  const [error, setError] = useState("");
  const createdSet = useRef(returnFlow?.targetSetId);
  const [resolving, setResolving] = useState(Boolean(returnFlow?.targetSetId));
  const [snapshot, setSnapshot] = useState<{ target: PlaybookTargetSetListItem; diff: ScheduleSnapshotDiff; targets: ResolvedTarget[] } | null>(null);
  const [snapshotPending, setSnapshotPending] = useState(false);
  const selection = useRef(0);
  const mutation = useMutation({
    retry: false,
    mutationFn: async () => initial ? updatePlaybookSchedule(initial.id, updateScheduleRequest(form)) : createPlaybookSchedule(scheduleRequest(form)),
    onSuccess: saved => {
      void client.invalidateQueries({ queryKey: ["playbooks", "schedules"] });
      if (linkedJob && surfaceAccess.playbookSchedules(permissions)) {
        const search = new URLSearchParams({ [SEARCH_SEED_PARAM]: saved.name });
        void navigate(`${PLAYBOOK_TAB_ROUTES.schedules}?${search}`, { replace: true });
      } else back();
    },
    onError: () => setError(t("playbooks.scheduleDraft.saveFailed", { defaultValue: "Could not save the schedule. Check your input and permissions, then retry." })),
  });
  const allowed = can(initial ? "UPDATE" : "CREATE", "PLAYBOOK_SCHEDULE") && can("EXECUTE", "PLAYBOOK_JOB_TEMPLATE");
  const canReadTargetSet = can("READ", "PLAYBOOK_TARGET_SET");
  // The list already carries the resolved count from the same server path as the
  // preview; the schedule must not fetch the composition twice.
  const selectedTargetSet = targets.find((item) => item.id === form.targetSetId);
  let connectionSelection: { selector: Record<string, unknown> } | null = null;
  if (form.selectionMode === "dynamic") {
    try {
      const selector: unknown = JSON.parse(form.targetsJson);
      if (selector && typeof selector === "object" && !Array.isArray(selector)) connectionSelection = { selector: selector as Record<string, unknown> };
    } catch { /* Invalid drafts are rejected by the existing schedule validator. */ }
  }
  const connectionPreview = useConnectionReadiness(connectionSelection, canReadTargetSet);
  const builtinSchedule = Boolean(initial && initial.metadata && typeof initial.metadata === "object"
    && "builtin_catalog_slug" in initial.metadata && initial.metadata.builtin_catalog_slug === "system-auto-update-inventory");
  const enableDisabled = !form.enabled && builtinSchedule && (!can("UPDATE", "SETTINGS") || connectionPreview.isPending || connectionPreview.isError);
  const targetSetPreview: TargetSetPreviewState = !form.targetSetId
    ? { kind: "idle" }
    : !canReadTargetSet ? { kind: "denied" }
    : selectedTargetSet?.resolved_count == null ? { kind: "unknown" }
    : { kind: "ready", total: selectedTargetSet.resolved_count };
  const openSets = (to: string) => openTargetSets(to, { form, baseline }, { labelKey: TARGET_SET_RETURN_LABELS.schedule });
  const createTargetSet = () => {
    if (!can("CREATE", "PLAYBOOK_TARGET_SET")) return;
    openSets(targetSetEditorNewHref());
  };
  const openTargetSetList = () => {
    if (!canReadTargetSet) return;
    openSets(PLAYBOOK_TAB_ROUTES["target-sets"]);
  };
  async function selectTargetSet(id: string) {
    const target = targets.find((item) => item.id === id);
    if (!target || !canReadTargetSet || target.mode !== form.selectionMode) {
      setError(t("playbooks.scheduleDraft.setUnavailable"));
      setResolving(false);
      return;
    }
    const request = ++selection.current;
    setError("");
    if (target.mode === "dynamic") {
      setForm((prev) => ({ ...prev, targetSetId: id, targetsJson: JSON.stringify(target.selector, null, 2) }));
      setResolving(false);
      return;
    }
    setResolving(true);
    try {
      const preview = await previewPlaybookTargetSet(id, 1000);
      const resolved = fixedTargetsFromPreview(preview, id);
      if (request === selection.current) setForm((prev) => ({ ...prev, targetSetId: id, targetsJson: JSON.stringify(resolved, null, 2) }));
    } catch { if (request === selection.current) setError(t("playbooks.scheduleDraft.previewFailed", { defaultValue: "Could not resolve a complete target set. Fixed targets were not changed." })); }
    finally { if (request === selection.current) setResolving(false); }
  }
  // Returning from creation must replace the composition and its source together,
  // just like selecting from the refreshed list. Later refetches cannot reapply it.
  const applyCreatedSet = useEffectEvent(() => {
    const id = createdSet.current;
    if (!id) return;
    createdSet.current = undefined;
    void selectTargetSet(id);
  });
  useEffect(() => {
    if (targetsReady) applyCreatedSet();
  }, [targetsReady]);
  async function refreshSnapshot() {
    const target = targets.find((item) => item.id === form.targetSetId);
    if (!target) return;
    setError("");
    setSnapshotPending(true);
    try {
      const preview = await previewPlaybookTargetSet(target.id, 1000);
      if (!preview.items.length) { setError(t("playbooks.scheduleDraft.snapshotEmpty", { defaultValue: "The target set has no hosts. The snapshot was not changed." })); return; }
      const resolved = fixedTargetsFromPreview(preview, target.id);
      setSnapshot({ target, diff: snapshotDiff(fixedSnapshotTargets(form) ?? [], resolved), targets: resolved });
    } catch { setError(t("playbooks.scheduleDraft.snapshotFailed", { defaultValue: "Could not resolve the current target set composition. The snapshot was not changed." })); }
    finally { setSnapshotPending(false); }
  }
  function applySnapshot() {
    if (!snapshot) return;
    const targetsJson = JSON.stringify(snapshot.targets, null, 2);
    setForm(prev => prev.selectionMode === "static" && prev.targetSetId === snapshot.target.id ? { ...prev, targetsJson } : prev);
    setSnapshot(null);
  }
  return <>
    <ScheduleEditor varsSchema={launchResourceFromQuery(varsSchema)} form={form} jobTemplates={jobs} targetSets={targets} onFormChange={setForm} onBack={back} submitting={mutation.isPending} resolvingTargets={resolving} editing={Boolean(initial)} dirty={JSON.stringify(form) !== JSON.stringify(baseline)}
      failedReference={failedReference}
      referenceError={error || (!allowed ? t("playbooks.permissionDenied", { defaultValue: "You do not have permission to save this schedule." }) : undefined)}
      onSave={allowed ? () => { if (!failedReference && !resolving) { setError(""); mutation.mutate(); } } : undefined}
      onSelectTargetSet={(id) => { void selectTargetSet(id); }} onRefreshSnapshot={form.selectionMode === "static" ? () => { void refreshSnapshot(); } : undefined} snapshotPending={snapshotPending} targetSetPreview={targetSetPreview} onCreateTargetSet={can("CREATE", "PLAYBOOK_TARGET_SET") ? createTargetSet : undefined} onBrowseTargetSets={canReadTargetSet ? openTargetSetList : undefined}
      focusTargetSet={Boolean(returnFlow)}
      enableDisabled={enableDisabled}
      jobLocked={Boolean(initial || linkedJob)}
      executionSummary={initial ? <ScheduleExecutionSummary schedule={initial} showLastResult /> : undefined}
      enableDescription={builtinSchedule ? t("playbooks.connectionReadiness.explicitScheduleEnable", { defaultValue: "This schedule starts disabled. An administrator must enable it explicitly after checking readiness. Startup and upgrades preserve your settings." }) : undefined}
      readiness={connectionSelection && <ConnectionReadiness preview={canReadTargetSet ? launchResourceFromQuery(connectionPreview) : { status: "failed" }} pending={connectionPreview.isFetching} onRetry={() => { void connectionPreview.refetch(); }} />}
    />
    <Dialog open={Boolean(snapshot)} onOpenChange={(open) => { if (!open && !snapshotPending) setSnapshot(null); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{t("playbooks.scheduleDraft.snapshotDialogTitle", { defaultValue: "Update snapshot from set" })}</DialogTitle>
          <DialogDescription>{snapshot ? t("playbooks.scheduleDraft.snapshotDialogDescription", { name: snapshot.target.name, defaultValue: "The current composition of “{{name}}” will replace the saved snapshot." }) : ""}</DialogDescription>
        </DialogHeader>
        {snapshot && <div className="min-w-0 space-y-3">
          <p className="text-sm text-muted-foreground">{t("playbooks.scheduleDraft.snapshotResult", { count: snapshot.targets.length, defaultValue: "New composition: {{count}} hosts." })}</p>
          {!snapshot.diff.added.length && !snapshot.diff.removed.length && <p className="text-sm text-muted-foreground">{t("playbooks.scheduleDraft.snapshotNoChanges", { defaultValue: "The composition is unchanged." })}</p>}
          <SnapshotChangeList title={t("playbooks.scheduleDraft.snapshotAdded", { defaultValue: "Added" })} items={snapshot.diff.added} />
          <SnapshotChangeList title={t("playbooks.scheduleDraft.snapshotRemoved", { defaultValue: "Removed" })} items={snapshot.diff.removed} />
        </div>}
        <DialogFooter>
          <Button variant="outline" onClick={() => setSnapshot(null)}>{t("cancel")}</Button>
          <Button disabled={!snapshot || snapshotPending} onClick={applySnapshot}>{t("playbooks.scheduleDraft.snapshotApply", { defaultValue: "Update snapshot" })}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  </>;
}

export default function ScheduleEditorPage() {
  const { id } = useParams();
  const [params] = useSearchParams();
  const { t } = useTranslation();
  const { scopeKey } = usePermissions();
  const back = usePlaybookReturnBack(playbookReturnHref(params.get(PLAYBOOK_RETURN_PARAM)));
  const linkedId = id ? null : params.get(SCHEDULE_TEMPLATE_PARAM);
  const jobId = isUuid(linkedId) ? linkedId.toLowerCase() : null;
  const jobs = useQuery({ queryKey: ["playbooks", "job-templates"], queryFn: () => listJobTemplates({ limit: 100, offset: 0 }), enabled: linkedId === null });
  const linkedJob = useQuery({
    queryKey: ["playbooks", "schedule-template", scopeKey, jobId],
    queryFn: ({ signal }) => getJobTemplate(jobId!, signal),
    enabled: jobId !== null,
    staleTime: 0,
    retry: false,
  });
  const targets = useQuery({ queryKey: ["playbooks", "target-sets", "all"], queryFn: () => listPlaybookTargetSets({ limit: 100, offset: 0 }) });
  const schedule = useQuery({ queryKey: ["playbooks", "schedules", id], queryFn: () => getSchedule(id ?? ""), enabled: Boolean(id) });
  const queries = [linkedId === null ? jobs : linkedJob, targets, ...(id ? [schedule] : [])];
  const failure = queries.find((query) => query.isLoadingError);
  const nativeJob = linkedJob.data?.inventory.kind === "native";
  if (linkedId !== null && (jobId === null || linkedJob.isLoadingError || nativeJob || (linkedJob.data && (linkedJob.data.id !== jobId || !linkedJob.data.enabled)))) {
    return <EntityEditorPage scope="routed" title={t("playbooks.page.dialogs.schedule.title")} onBack={back} backLabel={t("back")} cancelLabel={t("cancel")}>
      {nativeJob && !linkedJob.isError
        ? <PageState kind="empty"
            title={t("playbooks.scheduleDraft.nativeTitle", { defaultValue: "Scheduling is unavailable for this job" })}
            description={t("playbooks.scheduleDraft.linkedNativeJob")} />
        : <PageState kind="error" description={t("playbooks.scheduleDraft.linkedJobUnavailable")}
            action={jobId && !nativeJob && !linkedJob.isFetching ? <Button onClick={() => void linkedJob.refetch()}>{t("retry")}</Button> : undefined} />}
    </EntityEditorPage>;
  }
  if (failure || queries.some((query) => query.isLoading)) return <EntityEditorPage scope="routed" title={t("playbooks.page.dialogs.schedule.title")} onBack={back} backLabel={t("back")} cancelLabel={t("cancel")}><PageState kind={failure ? "error" : "loading"} action={failure ? <Button onClick={() => { void failure.refetch(); }}>{t("retry")}</Button> : undefined} /></EntityEditorPage>;
  return <ScheduleFormPage key={JSON.stringify([scopeKey, id, linkedId])} initial={id ? schedule.data : undefined} linkedJob={linkedJob.data}
    jobs={linkedJob.data ? [linkedJob.data] : jobs.data?.items ?? []} targets={targets.data?.items ?? []} targetsReady={targets.isSuccess && !targets.isFetching} back={back} failedReference={queries.find(query => query.isRefetchError)} />;
}
