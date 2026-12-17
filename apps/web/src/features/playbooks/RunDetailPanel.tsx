import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "react-router";
import PageState from "@/shared/ui-shared/PageState";
import { Button } from "@/shared/ui-primitives/button";

import { cn } from "@/shared/lib/utils";
import { writeBrowserClipboardText } from "@/shared/lib/clipboard";
import { surfaceAccess } from "@/app/access";
import { searchAuditActors } from "@/features/audit/api";
import { recordedName } from "@/features/audit/lib/auditLabels";
import type { CurrentUser } from "@/features/auth/api";
import {
  cancelPlaybookRun,
  cancelPlaybookRunGroup,
  getPlaybookRun,
  getPlaybookRunGroup,
  getProjectRevision,
  type PlaybookRun,
} from "@/features/playbooks/api";
import {
  isTerminalStatus,
  isStopping,
  hasIncompleteRunnerJournal,
  preDispatchRefusalLabelKey,
  RUN_GROUP_FALLBACK_NAME_KEY,
  RUN_GROUP_NATIVE_INVENTORY_KEY,
  runGroupLabel,
  runGroupOutcome,
  showsNativeInventory,
  statusPhase,
  type RunPhase,
} from "@/features/playbooks/runPhase";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { RunDisclosure } from "./components/run-detail/RunOutputView";
import { RunEventsPanel } from "./components/run-detail/RunEventsPanel";
import { RunGroupEventsPanel } from "./components/run-detail/RunGroupEventsPanel";
import { RunRow } from "./components/run-detail/RunRow";
import { RunStatusBar } from "./components/run-detail/RunStatusBar";
import { durationSeconds, formatElapsed } from "./components/run-detail/runStatus";
import { NativeRunConsole } from "./NativeRunConsole";
import { GitSourceFacts } from "./GitSourceSummary";
import { RepeatManagedLaunchDialog, type ManagedLaunchCreatedHandler } from "./ManagedLaunchPreparation";
import { canPrepareManagedPlaybook, managedLaunchCapabilities } from "./managedLaunch";
import { projectRevisionQueryKey } from "./projectFilesModel";
import { formatDateTime } from "./playbookPageFormat";
import { IS_DEMO } from "@/demo/env";

/**
 * What the sheet is bound to:
 *   - `seed`: runs already in hand (post-launch `create_run_group` payload), so
 *     the list renders immediately while the group then refreshes via its own GET.
 *   - `group`: a run group from history — the group + its runs are fetched
 *     through `GET /playbooks/run-groups/{id}`.
 */
export type RunDetailTarget =
  | { kind: "seed"; runs: PlaybookRun[]; groupId?: string | null }
  | { kind: "group"; groupId: string };

export interface RunDetailPanelProps {
  target: RunDetailTarget | null;
  /** Run id from the canonical `?run=` row-selection parameter. */
  selectedRunId?: string | null;
  expectedScheduleId?: string | null;
  runHref?: (runId: string | null) => string;
  onSelectRun?: (runId: string | null) => void;
  playbookName?: string | null;
  visible?: boolean;
  compact?: boolean;
  className?: string;
  onClose?: () => void;
  onLaunchCreated?: ManagedLaunchCreatedHandler;
}

/** How many targets to show before collapsing behind a "show all" toggle. */
const TARGET_VISIBLE_CAP = 24;
const RUN_GROUP_DETAIL_LIMIT = 50_000;
/** Stable empty seed list so the runs memo below has a referentially stable dep. */
const EMPTY_RUNS: PlaybookRun[] = [];
/** Page size for the run-group event fetch, owned by the accumulator that spends
 *  it; re-exported here so the panel's existing consumers keep one source. */
export { RUN_GROUP_EVENTS_PAGE } from "./components/run-detail/useAccumulatedRunGroupEvents";

function RepeatLaunchAction({ groupId, nativeTemplateId, requiresSiteRunner, onCreated }: Readonly<{
  groupId: string;
  nativeTemplateId?: string | null;
  requiresSiteRunner: boolean;
  onCreated?: ManagedLaunchCreatedHandler;
}>) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  return <>
    <Button ref={trigger} type="button" size="sm" variant="secondary" aria-haspopup="dialog" onClick={() => setOpen(true)}>
      {t("playbooks.repeatLaunch.action")}
    </Button>
    {open && <RepeatManagedLaunchDialog groupId={groupId} nativeTemplateId={nativeTemplateId}
      requiresSiteRunner={requiresSiteRunner} onClose={() => setOpen(false)}
      onCreated={onCreated} returnFocus={() => trigger.current} />}
  </>;
}

// ---------------------------------------------------------------------------
// Elapsed timer — counts from a reference ISO timestamp, stops when not active
// ---------------------------------------------------------------------------

function useElapsedFrom(startIso: string | null | undefined, active: boolean) {
  const [elapsed, setElapsed] = useState(0);

  useEffect(() => {
    if (!active || !startIso) {
      return;
    }
    const origin = new Date(startIso).getTime();
    // Clamp at 0: server timestamps can be a few seconds ahead of the client
    // clock — a negative elapsed ("-7s") must never render.
    const tick = () => setElapsed(Math.max(0, Math.round((Date.now() - origin) / 1000)));
    tick();
    const id = setInterval(tick, 1000);
    return () => {
      clearInterval(id);
      // Reset elapsed when unmounting so it starts fresh next open.
      setElapsed(0);
    };
  }, [active, startIso]);

  return elapsed;
}

// ---------------------------------------------------------------------------
// RunDetailPanel — the shared run-result workspace panel
// ---------------------------------------------------------------------------

/**
 * The same result in History and Connections. Width is owned by the caller.
 */
export const RunDetailPanel = ({
  target,
  selectedRunId = null,
  expectedScheduleId = null,
  runHref,
  onSelectRun,
  playbookName,
  visible = true,
  compact = false,
  className,
  onClose,
  onLaunchCreated,
}: RunDetailPanelProps) => {
  const { t, i18n } = useTranslation();
  const queryClient = useQueryClient();
  const permissions = usePermissions();
  const { can, scopeKey } = permissions;
  const [copyStatus, setCopyStatus] = useState<"copied" | "copyDetailsFailed" | null>(null);
  const panelActive = visible && target !== null;
  const canReadGroup = can("READ", "PLAYBOOK_RUN_GROUP");
  const canReadRun = can("READ", "PLAYBOOK_RUN");

  const groupId =
    target?.kind === "group" ? target.groupId : (target?.groupId ?? null);
  const canCancel = can("UPDATE", groupId ? "PLAYBOOK_RUN_GROUP" : "PLAYBOOK_RUN");

  // Group query — single source of truth for aggregate counters, phase and
  // runs list in both seed and group modes.
  const groupQuery = useQuery({
    queryKey: ["playbooks", "run-group", groupId, scopeKey],
    queryFn: () => getPlaybookRunGroup(groupId ?? "", RUN_GROUP_DETAIL_LIMIT),
    enabled: panelActive && groupId !== null && canReadGroup,
    refetchInterval: (query) => {
      if (expectedScheduleId && (query.state.status === "error" ||
        (query.state.data && query.state.data.run_group.schedule_id !== expectedScheduleId))) return false;
      const status = query.state.data?.run_group.status;
      return status && isTerminalStatus(status) ? false : 3000;
    },
  });
  const mismatchedSchedule = Boolean(expectedScheduleId && groupQuery.data && groupQuery.data.run_group.schedule_id !== expectedScheduleId);
  const scheduleDetailUnavailable = Boolean(expectedScheduleId && (mismatchedSchedule || groupQuery.isError));
  const groupUnavailable = Boolean(groupId && (!canReadGroup || groupQuery.isError));
  const groupData = scheduleDetailUnavailable || groupUnavailable ? undefined : groupQuery.data;

  // The run's immutable source. The launch spec froze one revision, so the
  // detail reads that revision only; the mutable project is never consulted as
  // a stand-in, nothing is fetched without the existing permission, and an
  // unknown source never claims a Git origin the run may not have.
  const runSource = groupData?.run_group.launch_spec
    ? { projectId: groupData.run_group.launch_spec.project_id, revisionId: groupData.run_group.launch_spec.revision_id }
    : null;
  const canReadRunSource = can("READ", "PLAYBOOK_PROJECT") && can("READ", "PLAYBOOK_PROJECT_REVISION");
  const runSourceQuery = useQuery({
    queryKey: projectRevisionQueryKey(runSource?.projectId ?? "", runSource?.revisionId ?? ""),
    queryFn: () => getProjectRevision(runSource!.projectId, runSource!.revisionId),
    enabled: panelActive && runSource !== null && canReadRunSource,
    staleTime: Infinity,
    retry: false,
  });
  const runRevision = runSourceQuery.data && runSource && runSourceQuery.data.project_id === runSource.projectId && runSourceQuery.data.revision_id === runSource.revisionId ? runSourceQuery.data : undefined;
  const runCommit = runRevision?.source_commit_oid ?? null;
  // `restricted` wins over any retained cache: revoking project/revision READ
  // must mask cached commit/sync detail on the same component, and the existing
  // permission owner already prevents the fetch. `git` is a healthy readable
  // Git revision; `unreadable` is a failed read of the revision the spec names.
  // A manual revision (no commit, no error) renders nothing.
  const runSourceView =
    runSource === null
      ? null
      : !canReadRunSource
      ? "restricted"
      : runCommit !== null
      ? "git"
      : runSourceQuery.isError
      ? "unreadable"
        : "revision";

  // Runs list: live group data once available; seed payload during initial load.
  const seedRuns: PlaybookRun[] = target?.kind === "seed" && !groupUnavailable ? target.runs : EMPTY_RUNS;
  const liveRuns = groupData?.runs ?? null;
  const runs = useMemo<PlaybookRun[]>(
    () => (liveRuns !== null ? liveRuns : seedRuns),
    [liveRuns, seedRuns],
  );
  const loadingGroup = Boolean(groupId) && canReadGroup && groupQuery.isPending;
  const awaitingGroupData = loadingGroup && liveRuns === null;
  const awaitingMembership = loadingGroup && selectedRunId !== null;

  const selectedMember = selectedRunId && liveRuns?.find(run => run.id === selectedRunId && run.run_group_id === groupId);
  const selectedRun = useQuery({
    queryKey: ["playbooks", "run", selectedRunId, "result", groupId, scopeKey],
    queryFn: ({ signal }) => getPlaybookRun(selectedRunId!, signal),
    enabled: panelActive && canReadRun && Boolean(selectedMember),
    retry: false,
    staleTime: 0,
    gcTime: 0,
  });
  const selectedRecord = canReadRun && !selectedRun.isError && selectedMember &&
    selectedRun.data?.id === selectedRunId && selectedRun.data.run_group_id === groupId
    ? selectedMember : null;
  const fallbackRun = groupId === null ? (runs[0] ?? null) : null;

  // Large fan-outs (hundreds of targets) must not let the target list eat the
  // whole panel. Cap the visible targets and reveal the rest on demand.
  const [showAllTargets, setShowAllTargets] = useState(false);
  const loadedRunCount = runs.length;

  // Per-run polling is only meaningful when there is no group driving the list.
  const pollPerRun = groupId === null && canReadRun;

  // Derive overall phase from the live group status when available.
  const groupStatus = groupData?.run_group.status ?? null;
  const overallPhase: RunPhase = ((): RunPhase => {
    if (groupStatus) return statusPhase(groupStatus);
    if (awaitingGroupData) return "pending";
    const phases = runs.map((r) => statusPhase(r.status));
    if (phases.some((p) => p === "running") || phases.some((p) => p === "pending")) {
      return phases.some((p) => p === "running") ? "running" : "pending";
    }
    return "finished";
  })();

  const countsFromRuns = useMemo(
    () => ({
      failed: runs.filter((r) => r.status === "failed" || r.status === "timed_out").length,
      canceled: runs.filter((r) => r.status === "canceled").length,
      unreported: runs.filter((r) => r.status === "unreported").length,
      done: runs.filter((r) => isTerminalStatus(r.status)).length,
      total: loadedRunCount,
    }),
    [loadedRunCount, runs],
  );

  // Aggregate fields can drift for historical groups created before the current
  // grouped-run storage model. When the fetched run list is below the detail
  // limit, it is complete and therefore the safer source for visible counters.
  const hasCompleteRunList = loadedRunCount > 0 && loadedRunCount < RUN_GROUP_DETAIL_LIMIT;

  // Aggregate counters from complete live runs first, then from live group fields.
  const liveGroup = groupData?.run_group;
  const actorId = liveGroup?.service_principal_id ?? liveGroup?.requested_by_user_id;
  const self = actorId && !liveGroup?.service_principal_id && actorId === permissions.userId;
  const canLookUpActor = Boolean(panelActive && actorId && !self && surfaceAccess.audit(permissions));
  const actor = useQuery({
    queryKey: ["audit", "actor", scopeKey, actorId],
    queryFn: async () => {
      const matches = await searchAuditActors({ search: actorId!, limit: 1 });
      return recordedName(matches.find(item => item.id === actorId)?.label) ?? null;
    },
    enabled: canLookUpActor,
    retry: false,
    gcTime: 0,
  });
  const viewer = queryClient.getQueryData<CurrentUser>(["auth", "me"]);
  const actorName = self
    ? (viewer?.id === actorId && viewer.username) || t("playbooks.runDetail.you")
    : canLookUpActor && !actor.isError ? actor.data : null;
  const failedCount = hasCompleteRunList
    ? countsFromRuns.failed
    : liveGroup
    ? liveGroup.failed_runs + liveGroup.timeout_runs
    : countsFromRuns.failed;
  const canceledCount = hasCompleteRunList
    ? countsFromRuns.canceled
    : liveGroup
    ? liveGroup.canceled_runs
    : countsFromRuns.canceled;
  const unreportedCount = hasCompleteRunList
    ? countsFromRuns.unreported
    : liveGroup
    ? liveGroup.unreported_runs
    : countsFromRuns.unreported;
  const doneCount = hasCompleteRunList
    ? countsFromRuns.done
    : liveGroup
    ? liveGroup.succeeded_runs +
      liveGroup.failed_runs +
      liveGroup.canceled_runs +
      liveGroup.timeout_runs +
      liveGroup.unreported_runs
    : countsFromRuns.done;
  const totalCount = hasCompleteRunList
    ? countsFromRuns.total
    : (liveGroup?.total_runs ?? countsFromRuns.total);
  // A native group resolves no host list at all. Only the zero-row case reads
  // as native inventory; native groups that carry runs keep their counters.
  const nativeInventory = liveGroup ? showsNativeInventory(liveGroup, totalCount) : false;
  const pageOfTargets = showAllTargets ? runs : runs.slice(0, TARGET_VISIBLE_CAP);
  const visibleRuns = selectedMember && !pageOfTargets.includes(selectedMember)
    ? [...pageOfTargets, selectedMember] : pageOfTargets;
  const hasMoreTargets = totalCount > TARGET_VISIBLE_CAP;
  // The group process status is authoritative: a failed process can have zero
  // per-host failures when every target ended unreported.
  const anyFailed =
    failedCount > 0 || groupStatus === "failed" || groupStatus === "timed_out";
  const outcome = liveGroup ? runGroupOutcome(liveGroup) : null;
  const anyCanceled = !anyFailed && (groupStatus === "canceled" || canceledCount > 0);
  // A group's process status is authoritative and is never `unreported`. Only
  // the no-group fallback renders run outcomes directly, so only there can a
  // missing host verdict stand in for the aggregate outcome label.
  const anyUnreported =
    groupStatus === null &&
    loadedRunCount > 0 &&
    runs.every((run) => run.status === "unreported");
  const isRunning =
    !awaitingGroupData && (overallPhase === "running" || overallPhase === "pending");

  // Elapsed: count from the group's started_at timestamp; stop when terminal.
  const startedAt = liveGroup?.started_at ?? null;
  const activeElapsed = useElapsedFrom(startedAt, panelActive && isRunning);
  const elapsed = isRunning && startedAt ? activeElapsed : durationSeconds(startedAt, liveGroup?.finished_at);

  const stopMutation = useMutation({
    retry: false,
    mutationFn: async () => {
      if (groupId) {
        await cancelPlaybookRunGroup(groupId);
        return;
      }
      const active = runs.filter((run) => !isTerminalStatus(run.status));
      await Promise.all(active.map((run) => cancelPlaybookRun(run.id)));
    },
    onSuccess: () => {
      if (groupId) {
        void queryClient.invalidateQueries({ queryKey: ["playbooks", "run-group", groupId] });
      }
      runs.forEach((run) => {
        void queryClient.invalidateQueries({ queryKey: ["playbooks", "run", run.id] });
      });
      // Sync the runs history table so it stops showing stale «В очереди».
      void queryClient.invalidateQueries({ queryKey: ["playbooks", "run-groups"] });
    },
  });

  // Header enters "all-stopping" state when every active run has cancel_requested_at set.
  // Uses the live runs list from the group query (which carries cancel_requested_at).
  const activeRuns = runs.filter((r) => !isTerminalStatus(r.status));
  const allActiveStopping =
    (groupStatus !== null && isStopping(groupStatus, liveGroup?.cancel_requested_at)) ||
    (activeRuns.length > 0 && activeRuns.every((r) => isStopping(r.status, r.cancel_requested_at)));
  // Invalidate the runs-list query exactly once when the group reaches terminal
  // so the history table refreshes without a manual reload.
  const prevTerminalRef = useRef(false);
  useEffect(() => {
    const isTerminal = groupStatus !== null && isTerminalStatus(groupStatus);
    if (isTerminal && !prevTerminalRef.current) {
      void queryClient.invalidateQueries({ queryKey: ["playbooks", "run-groups"] });
    }
    prevTerminalRef.current = isTerminal;
  }, [groupStatus, queryClient]);

  const resolvedPlaybookName = runGroupLabel(liveGroup) ?? playbookName ?? t(RUN_GROUP_FALLBACK_NAME_KEY);
  const offerTargetSelection = canReadRun && !awaitingGroupData && liveGroup && outcome !== "notDispatched";
  const singleTarget = runs.length === 1 && totalCount === 1 ? runs[0] : undefined;
  const targetName = (run: PlaybookRun) => run.target_name ?? run.hostname;
  const currentTarget = selectedRecord || (selectedRunId ? null : singleTarget);
  const soleTargetLabel = singleTarget && targetName(singleTarget);
  const context = <>
    {nativeInventory && <span>{t(RUN_GROUP_NATIVE_INVENTORY_KEY)}</span>}
    {soleTargetLabel && !selectedRunId && (offerTargetSelection && runHref ? (
      <Link to={runHref(singleTarget.id)} className="min-w-0 rounded-sm text-primary underline underline-offset-2 [overflow-wrap:anywhere] focus-visible:outline-2 focus-visible:outline-ring">{soleTargetLabel}</Link>
    ) : offerTargetSelection && onSelectRun ? (
      <Button type="button" variant="link" size="sm" className="min-w-0 whitespace-normal px-0 [overflow-wrap:anywhere]" onClick={() => onSelectRun(singleTarget.id)}>{soleTargetLabel}</Button>
    ) : <span className="min-w-0 [overflow-wrap:anywhere]">{soleTargetLabel}</span>)}
    {selectedRunId && currentTarget && <span className="min-w-0 [overflow-wrap:anywhere]">{targetName(currentTarget)}</span>}
  </>;

  let eventStreamContent: ReactNode;
  if ((groupId && !canReadGroup) || (!groupId && fallbackRun && !canReadRun)) {
    eventStreamContent = <PageState kind="error" title={t("accessDenied.title")} />;
  } else if (awaitingGroupData || awaitingMembership) {
    eventStreamContent = (
      <PageState kind="loading" title={t("loading")} />
    );
  } else if (groupId && selectedRunId) {
    eventStreamContent = selectedRecord ? <RunEventsPanel
      key={`${scopeKey}:${selectedRecord.id}`}
      run={selectedRecord}
      panelActive={panelActive}
      pollPerRun={false}
      addressed
      blockedBeforeDispatch={outcome === "notDispatched"}
    /> : selectedMember && canReadRun && selectedRun.isPending ?
      <PageState kind="loading" title={t("loading")} /> :
      <PageState kind="error" title={t("playbooks.runDetail.targetResultUnavailable")} />;
  } else if (groupId && outcome !== "notDispatched") {
    eventStreamContent = (
      <RunGroupEventsPanel
        key={groupId}
        groupId={groupId}
        groupStatus={groupStatus}
        stopping={allActiveStopping}
        panelActive={panelActive}
      />
    );
  } else if (fallbackRun) {
    eventStreamContent = (
      <RunEventsPanel
        key={fallbackRun.id}
        run={fallbackRun}
        panelActive={panelActive}
        pollPerRun={pollPerRun}
      />
    );
  } else if (outcome !== "notDispatched") {
    eventStreamContent = (
      <PageState kind="empty" title={t("playbooks.runDetail.selectRun")} />
    );
  }

  if (!visible) {
    return null;
  }
  if (scheduleDetailUnavailable) return <PageState kind="error" title={t("playbooks.scheduleDraft.historyRunUnavailable")}
    action={onClose && <Button variant="outline" onClick={onClose}>{t("back")}</Button>} />;
  if (groupUnavailable) return <PageState kind="error"
    title={t(canReadGroup ? "playbooks.runDetail.groupResultUnavailable" : "accessDenied.title")}
    action={<div className="flex flex-wrap justify-center gap-2">
      {canReadGroup && <Button variant="outline" onClick={() => void groupQuery.refetch()}>{t("retry")}</Button>}
      {onClose && <Button variant="outline" onClick={onClose}>{t("back")}</Button>}
    </div>} />;

  const spec = liveGroup?.launch_spec;
  const recipient = spec?.outbound_recipient;
  const canRepeat = spec?.inventory.kind === "native" ? managedLaunchCapabilities(permissions).template : canPrepareManagedPlaybook(permissions);
  const initiator = actorName || (canLookUpActor && actor.isPending ? t("loading")
    : actorId ? t("playbooks.runDetail.nameUnavailable") : t("playbooks.runDetail.notRecorded"));
  const times = [
    { label: t("playbooks.page.runs.queuedAt"), value: liveGroup?.created_at },
    { label: t("playbooks.page.runs.startedAt"), value: liveGroup?.started_at },
    { label: t("playbooks.runDetail.finishedAt"), value: liveGroup?.finished_at },
  ];
  const identity = [
    { label: t("playbooks.runDetail.groupId"), value: liveGroup?.id },
    { label: t("playbooks.runDetail.runId"), value: selectedRecord ? selectedRecord.id : undefined },
    { label: t("playbooks.runDetail.initiatorId"), value: actorId },
    { label: t("playbooks.runDetail.runnerRecipient"), value: recipient ? `${recipient.runner_id} · ${t("playbooks.runDetail.generation", { number: recipient.generation })}` : undefined },
  ];
  const copyDetails = () => {
    const source = runSource ? [
      { label: t("playbooks.launchDraft.revision"), value: runSource.revisionId },
      ...(runSourceView === "git" ? [
        { label: t("playbooks.gitSource.commit"), value: runCommit },
        { label: t("playbooks.gitSource.treeDigest"), value: spec?.tree_sha256 },
        { label: t("playbooks.gitSource.imageDigest"), value: spec?.image_digest },
      ] : []),
    ] : [];
    const text = [resolvedPlaybookName, ...[...times, ...identity, ...source]
      .filter(field => field.value)
      .map(field => `${field.label}: ${field.value}`)].join("\n");
    void writeBrowserClipboardText(text).then(() => setCopyStatus("copied"), () => setCopyStatus("copyDetailsFailed"));
  };

  return (
    <section
      aria-label={t("playbooks.runDetail.title")}
      className={cn(
        "flex min-h-0 min-w-0 flex-col",
        compact && "h-full overflow-hidden p-3",
        className,
      )}
    >
      <RunStatusBar
        playbookName={resolvedPlaybookName}
        initiator={liveGroup && initiator}
        serviceAccount={Boolean(liveGroup?.service_principal_id)}
        trigger={liveGroup?.trigger_kind}
        context={nativeInventory || currentTarget ? context : undefined}
        loading={awaitingGroupData}
        phase={overallPhase}
        anyFailed={anyFailed}
        anyCanceled={anyCanceled}
        anyUnreported={anyUnreported}
        outcome={outcome}
        failedCount={outcome === "notDispatched" ? 0 : failedCount}
        canceledCount={outcome === "notDispatched" ? 0 : canceledCount}
        unreportedCount={outcome === "notDispatched" ? 0 : unreportedCount}
        doneCount={doneCount}
        totalCount={outcome === "notDispatched" ? 0 : totalCount}
        elapsed={elapsed === undefined || outcome === "notDispatched" ? undefined : formatElapsed(elapsed, i18n.resolvedLanguage)}
        isRunning={isRunning}
        onStop={isRunning && canCancel ? () => stopMutation.mutate() : undefined}
        stopping={stopMutation.isPending}
        allStopping={allActiveStopping}
        repeatAction={groupId && spec && canRepeat && (groupStatus === "failed" || groupStatus === "timed_out")
          && (!selectedRunId || selectedRecord)
          ? <RepeatLaunchAction key={`${scopeKey}:${groupId}:${selectedRunId ?? ""}`} groupId={groupId}
              nativeTemplateId={liveGroup?.template_id} requiresSiteRunner={Boolean(recipient)} onCreated={onLaunchCreated} /> : undefined}
        onClose={onClose}
        t={t}
      />
      {stopMutation.isError && <p role="alert" className="px-3 py-2 text-sm text-destructive">{t("playbooks.runDetail.stopFailed", { defaultValue: "Could not request cancellation. The run has not been marked as stopped." })}</p>}
      {outcome === "notDispatched" && <p role="status" className="px-3 py-2 text-sm text-status-warning">
        {t(preDispatchRefusalLabelKey(groupData?.pre_dispatch_refusal))}
      </p>}

      <div className={cn("flex min-h-0 min-w-0 flex-1 flex-col gap-2 pt-3", compact && "overflow-y-auto")}>
        {groupId && selectedRunId && (runHref ?
          <Button asChild size="sm" variant="outline" className="self-start max-sm:min-h-11"><Link to={runHref(null)}>{t("playbooks.runDetail.groupJournal")}</Link></Button>
          : onSelectRun && <Button size="sm" variant="outline" className="self-start max-sm:min-h-11" onClick={() => onSelectRun(null)}>{t("playbooks.runDetail.groupJournal")}</Button>)}
        {!selectedRunId && runs.some(run => hasIncompleteRunnerJournal(run.error_message)) && (
          <p role="status" className="text-sm text-status-warning">{t("playbooks.runDetail.incompleteRunnerJournal")}</p>
        )}
        {liveGroup && !nativeInventory && runs.length === 0 && !selectedRunId && (
          <p className="text-sm text-muted-foreground">{t("playbooks.runDetail.noRuns")}</p>
        )}
        {groupId && liveGroup && !selectedRunId && outcome !== "notDispatched" && <>
          {IS_DEMO && <p className="text-sm">{t("playbooks.nativeConsole.simulated")}</p>}
          <NativeRunConsole key={`${scopeKey}:console:${groupId}`} groupId={groupId} finished={overallPhase === "finished"}
            label={t("playbooks.nativeConsole.label")} />
        </>}
        {!groupId && fallbackRun && canReadRun && <p className="text-sm text-muted-foreground">{t("playbooks.nativeConsole.noIdentity")}</p>}
        {eventStreamContent}
        {offerTargetSelection && runs.length > 1 && (
          <RunDisclosure label={t("playbooks.page.runs.targetCount", { count: totalCount })}>
            <div className="max-h-72 overflow-auto">
              {visibleRuns.map(run => <RunRow key={run.id} run={run}
                href={runHref?.(run.id)} onSelect={onSelectRun ? () => onSelectRun(run.id) : undefined}
                selected={run.id === selectedRunId} panelActive={panelActive} pollPerRun={pollPerRun}
                groupId={groupId} groupedExecution />)}
            </div>
            {hasMoreTargets && <Button type="button" variant="ghost" size="sm" onClick={() => setShowAllTargets(value => !value)}>
              {t(showAllTargets ? "playbooks.runDetail.showFewerTargets" : "playbooks.runDetail.showAllTargets", { count: totalCount })}
            </Button>}
          </RunDisclosure>
        )}
        {liveGroup && (!selectedRunId || selectedRecord) && <RunDisclosure label={t("playbooks.runDetail.details")}>
          <dl className="grid min-w-0 gap-x-6 gap-y-2 py-2 text-sm sm:grid-cols-2 lg:grid-cols-3">
            {times.map(({ label, value }) => value && <div key={label} className="min-w-0">
              <dt className="text-muted-foreground">{label}</dt><dd><time dateTime={value}>{formatDateTime(value, i18n.resolvedLanguage)}</time></dd>
            </div>)}
          </dl>
          <dl className="grid min-w-0 gap-x-6 gap-y-2 py-2 text-sm sm:grid-cols-2">
            {identity.map(({ label, value }) => value && <div key={label} className="min-w-0">
              <dt className="text-muted-foreground">{label}</dt><dd><code className="[overflow-wrap:anywhere]">{value}</code></dd>
            </div>)}
          </dl>
          {runSource && <section aria-label={t(runSourceView === "git" ? "playbooks.gitSource.title" : "playbooks.runDetail.sourceTitle")} className="min-w-0 border-t border-border py-2 text-sm">
            {runSourceView === "git" ? <GitSourceFacts
              commit={runCommit}
              revisionId={runSource.revisionId}
              treeSha256={spec?.tree_sha256}
              imageDigest={spec?.image_digest}
              syncedAt={runRevision?.created_at ?? null}
            /> : <>
              <dl><dt className="text-muted-foreground">{t("playbooks.launchDraft.revision")}</dt><dd><code className="[overflow-wrap:anywhere]">{runSource.revisionId}</code></dd></dl>
              {runSourceView === "restricted" && <p className="text-muted-foreground">{t("playbooks.runDetail.sourceRestricted")}</p>}
              {runSourceView === "unreadable" && <div className="flex flex-wrap items-center gap-2">
                <p role="alert" className="text-status-warning">{t("playbooks.runDetail.sourceUnavailable")}</p>
                <Button type="button" size="sm" variant="ghost" onClick={() => void runSourceQuery.refetch()}>{t("retry")}</Button>
              </div>}
            </>}
          </section>}
          <div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="outline" size="sm" onClick={copyDetails}>{t("playbooks.runDetail.copyDetails")}</Button>
            {copyStatus && <span role="status" className="text-sm text-muted-foreground">{t(copyStatus === "copied" ? "copied" : "playbooks.runDetail.copyDetailsFailed")}</span>}
          </div>
        </RunDisclosure>}
      </div>
    </section>
  );
};
