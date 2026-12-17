import type { ReactNode } from "react";
import type { useTranslation } from "react-i18next";
import { ArrowLeft, CheckCircle2, Circle, Loader2, Square, XCircle } from "lucide-react";
import { ActionGroup } from "@/shared/ui-primitives/action-group";
import { Button } from "@/shared/ui-primitives/button";

import { Badge } from "@/shared/ui-primitives/badge";
import { cn } from "@/shared/lib/utils";
import type { PlaybookRunGroup } from "@/features/playbooks/api";
import { runGroupOutcomeLabelKey, runGroupOutcomeVariant, type RunGroupOutcome, type RunPhase } from "@/features/playbooks/runPhase";
import { phaseLabel, phaseVariant } from "./runStatus";

// ---------------------------------------------------------------------------
// RunStatusBar — sticky top strip (owns close, stop, phase, counters, elapsed)
// ---------------------------------------------------------------------------

export function PhaseGlyph({
  phase,
  failed,
  canceled,
  unreported,
  className,
}: {
  phase: RunPhase;
  failed?: boolean;
  canceled?: boolean;
  /** The target/aggregate ended without a verdict; never rendered as success. */
  unreported?: boolean;
  className?: string;
}) {
  if (phase === "finished") {
    if (failed) return <XCircle className={cn("shrink-0 text-status-negative", className)} />;
    if (canceled) return <Circle className={cn("shrink-0 text-status-warning", className)} />;
    if (unreported) {
      return <Circle className={cn("shrink-0 text-muted-foreground", className)} />;
    }
    return <CheckCircle2 className={cn("shrink-0 text-status-positive", className)} />;
  }
  if (phase === "running") {
    return <Loader2 className={cn("shrink-0 animate-spin text-status-warning", className)} />;
  }
  return <Circle className={cn("shrink-0 text-muted-foreground", className)} />;
}

export function RunStatusBar({
  playbookName,
  initiator,
  serviceAccount,
  trigger,
  context,
  phase,
  loading,
  anyFailed,
  anyCanceled,
  anyUnreported,
  failedCount,
  canceledCount,
  unreportedCount,
  doneCount,
  totalCount,
  elapsed,
  isRunning,
  onStop,
  stopping,
  allStopping,
  outcome,
  repeatAction,
  onClose,
  t,
}: {
  playbookName: string;
  initiator?: string;
  serviceAccount: boolean;
  trigger?: PlaybookRunGroup["trigger_kind"];
  context?: ReactNode;
  phase: RunPhase;
  loading: boolean;
  anyFailed: boolean;
  anyCanceled: boolean;
  /** The aggregate outcome itself is unreported (no separate group verdict). */
  anyUnreported?: boolean;
  failedCount: number;
  canceledCount: number;
  /** Targets that ended without a verdict; a separate count, not a failure. */
  unreportedCount: number;
  doneCount: number;
  totalCount: number;
  elapsed?: string;
  isRunning: boolean;
  onStop?: () => void;
  stopping?: boolean;
  /** True when every active run has cancel_requested_at set — show stopping state in header. */
  allStopping?: boolean;
  outcome?: RunGroupOutcome | null;
  repeatAction?: ReactNode;
  onClose?: () => void;
  t: ReturnType<typeof useTranslation>["t"];
}) {
  const isStoppingAll = allStopping === true;
  const facts = [
    { label: t(serviceAccount ? "playbooks.runDetail.serviceAccount" : "auditLog.actor"), value: initiator },
    { label: t("playbooks.runDetail.trigger"), value: trigger && trigger !== "manual" && t(`playbooks.runDetail.triggers.${trigger}`) },
    { label: t("playbooks.page.runs.duration"), value: elapsed },
    { label: t("playbooks.runDetail.targets"), value: context },
  ].filter(fact => Boolean(fact.value));
  return (
    <header className="@container/run flex min-w-0 shrink-0 flex-col gap-2 pb-1">
      {onClose && <Button type="button" onClick={onClose} variant="ghost" size="sm" className="-ml-[8px] self-start text-muted-foreground max-sm:min-h-11">
        <ArrowLeft className="size-4" aria-hidden="true" />
        {t("playbooks.runDetail.backToRuns")}
      </Button>}
      <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
          <h2 tabIndex={-1} className="min-w-0 rounded-sm text-lg font-semibold [overflow-wrap:anywhere] focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-current">{playbookName}</h2>
          {!loading && <Badge
            variant={outcome ? runGroupOutcomeVariant(outcome) : phaseVariant(phase, anyFailed, anyCanceled, anyUnreported)}
            className="rounded-md"
          >
            {isStoppingAll ? t("playbooks.runStatus.stopping") : outcome ? t(runGroupOutcomeLabelKey(outcome))
              : phaseLabel(phase, anyFailed, anyCanceled, anyUnreported ?? false, t)}
          </Badge>}
        </div>
        {(repeatAction || (isRunning && onStop)) && <ActionGroup align="start" className="max-sm:[&_button]:min-h-11">
          {isRunning && onStop && <Button
            type="button"
            size="sm"
            variant="outline"
            onClick={isStoppingAll ? undefined : onStop}
            disabled={stopping || isStoppingAll}
            className="border-status-negative text-status-negative"
          >
            {stopping || isStoppingAll ? <Loader2 className="size-3 animate-spin" /> : <Square className="size-3 fill-current" />}
            {t("playbooks.runDetail.stop")}
          </Button>}
          {repeatAction}
        </ActionGroup>}
      </div>
      {facts.length > 0 && <dl className="grid min-w-0 items-baseline gap-x-3 gap-y-2 text-sm @[18rem]/run:grid-cols-[fit-content(45%)_minmax(0,1fr)] @[18rem]/run:gap-y-1 @[36rem]/run:flex @[36rem]/run:flex-wrap @[36rem]/run:gap-x-6">
        {facts.map(({ label, value }) => <div key={label} className="min-w-0 items-baseline gap-x-2 @[18rem]/run:contents @[36rem]/run:flex @[36rem]/run:flex-wrap">
          <dt className="text-muted-foreground [overflow-wrap:anywhere]">{label}</dt>
          <dd className="min-w-0 font-medium tabular-nums [overflow-wrap:anywhere]">{value}</dd>
        </div>)}
      </dl>}
      {(totalCount > 1 || failedCount > 0 || canceledCount > 0 || unreportedCount > 0) && (
        <div className="flex min-w-0 flex-wrap items-baseline gap-x-3 gap-y-1 text-sm text-muted-foreground">
          {totalCount > 1 && <span>{t("playbooks.runDetail.outputEmptyProgress", { done: doneCount, total: totalCount })}</span>}
          {failedCount > 0 && <span className="text-status-negative">{t("playbooks.runDetail.failedCount", { count: failedCount })}</span>}
          {canceledCount > 0 && <span>{t("playbooks.runDetail.canceledCount", { count: canceledCount })}</span>}
          {unreportedCount > 0 && <span>{t("playbooks.runDetail.unreportedCount", { count: unreportedCount })}</span>}
        </div>
      )}
    </header>
  );
}
