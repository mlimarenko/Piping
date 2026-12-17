import { useEffect, useRef } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Loader2, Square } from "lucide-react";
import { cn } from "@/shared/lib/utils";

import { cancelPlaybookRun, type PlaybookRun } from "@/features/playbooks/api";
import {
  hasIncompleteRunnerJournal,
  isTerminalStatus,
  isStopping,
  runStatusLabelKey,
  statusPhase,
} from "@/features/playbooks/runPhase";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { PhaseGlyph } from "./RunStatusBar";
import { useLiveRun } from "./useLiveRun";

const targetAction = "flex min-h-6 w-full items-center rounded-sm text-left text-sm font-medium text-primary underline underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring [@media(pointer:coarse)]:min-h-11";

export function RunRow({
  run,
  href,
  onSelect,
  selected = false,
  panelActive,
  pollPerRun,
  groupId,
  groupedExecution,
  onStopped,
}: {
  run: PlaybookRun;
  href?: string;
  onSelect?: () => void;
  /** Selected by the canonical `?run=` row-selection parameter. */
  selected?: boolean;
  panelActive: boolean;
  pollPerRun: boolean;
  /** Group id to invalidate when per-host stop succeeds. */
  groupId: string | null;
  groupedExecution: boolean;
  /** Called after a successful per-host stop so the parent can re-derive allActiveStopping. */
  onStopped?: () => void;
}) {
  const { t } = useTranslation();
  const queryClient = useQueryClient();
  const { can } = usePermissions();
  const live = useLiveRun(run, panelActive, pollPerRun);
  const name = live.target_name ?? live.hostname;
  const rowRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (selected) rowRef.current?.scrollIntoView({ block: "nearest" });
  }, [selected]);
  const phase = statusPhase(live.status);
  const failed = live.status === "failed" || live.status === "timed_out";
  const canceled = live.status === "canceled";
  const terminal = isTerminalStatus(live.status);
  const stopping = isStopping(live.status, live.cancel_requested_at);
  const canCancel = can("UPDATE", "PLAYBOOK_RUN");

  const cancelMutation = useMutation({
    retry: false,
    mutationFn: () => cancelPlaybookRun(live.id),
    onSuccess: () => {
      if (groupId) {
        void queryClient.invalidateQueries({ queryKey: ["playbooks", "run-group", groupId] });
      }
      void queryClient.invalidateQueries({ queryKey: ["playbooks", "run", live.id] });
      void queryClient.invalidateQueries({ queryKey: ["playbooks", "run-groups"] });
      onStopped?.();
    },
  });

  // A grouped Ansible run is one native ansible-playbook process; stopping one
  // host would abort every other host. The header-level group stop is the only
  // supported control for that execution model.
  const showStopButton =
    canCancel && !groupedExecution && !terminal && !stopping && !cancelMutation.isPending;
  // Show stopping badge when: cancel_requested_at set but not yet terminal.
  const showStoppingBadge = stopping || cancelMutation.isPending;

  return (
    <div ref={rowRef} data-selected={selected || undefined} className={cn("flex min-h-9 w-full items-center gap-2 rounded-md px-2 py-2 transition-colors hover:bg-accent", selected && "bg-accent outline-1 -outline-offset-1 outline-muted-foreground")}>
      {/* Status display area — per-host state comes from run rows, not output parsing */}
      <div className="flex min-w-0 flex-1 items-center gap-2 text-left">
        <PhaseGlyph
          phase={phase}
          failed={failed}
          canceled={canceled}
          unreported={live.status === "unreported"}
          className="h-3 w-3 shrink-0"
        />
        <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">
          {href ? <Link to={href} aria-current={selected ? "true" : undefined} className={targetAction}>{name}</Link>
            : onSelect ? <button type="button" onClick={onSelect} aria-pressed={selected} className={targetAction}>{name}</button>
            : <span className="block text-sm font-medium text-foreground">{name}</span>}
          {live.target_address && live.target_address !== name && <span className="block text-xs text-muted-foreground">{live.target_address}</span>}
          <span className="block break-words text-xs text-muted-foreground">
            {t(runStatusLabelKey(live.status))}
          </span>
          {hasIncompleteRunnerJournal(live.error_message) && <span className="block break-words text-xs text-status-warning">
            {t("playbooks.runDetail.incompleteRunnerJournal")}
          </span>}
        </span>
      </div>
      {/* Stopping badge (replaces stop button once cancel requested) */}
      {showStoppingBadge ? (
        <span className="flex shrink-0 items-center gap-2 rounded-md border border-status-warning bg-card px-2 py-1 text-xs font-medium text-status-warning">
          <Loader2 className="h-2.5 w-2.5 animate-spin" />
          {t("playbooks.runStatus.stopping")}
        </span>
      ) : null}
      {/* Per-host stop button */}
      {showStopButton ? (
        <button
          type="button"
          aria-label={t("playbooks.runDetail.stop")}
          onClick={(e) => {
            e.stopPropagation();
            cancelMutation.mutate();
          }}
          disabled={cancelMutation.isPending}
          className="flex size-9 shrink-0 items-center justify-center rounded-md text-status-negative transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-40"
        >
          <Square className="h-3 w-3 fill-current" />
        </button>
      ) : null}
      {cancelMutation.isError && <span role="alert" className="text-xs text-destructive">{t("playbooks.runDetail.stopFailed", { defaultValue: "Could not request cancellation. The run has not been marked as stopped." })}</span>}
    </div>
  );
}
