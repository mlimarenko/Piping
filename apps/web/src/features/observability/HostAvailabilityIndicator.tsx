import { CircleCheck, CircleHelp, CircleX, Clock } from "lucide-react";
import { useEffect, useReducer } from "react";
import { useTranslation } from "react-i18next";

import type { HostLabelEntry, HostMetricSelection } from "@/features/observability/api";
import { cn } from "@/shared/lib/utils";
import { Hint } from "@/shared/ui-shared/Hint";
import { resolveHostAvailability } from "./hostAvailability";
import { AVAILABILITY_SEMANTIC } from "./hostMonitoringSelection";

interface HostAvailabilityIndicatorProps {
  selection: HostMetricSelection | undefined;
  entry: HostLabelEntry | undefined;
  showNoData: boolean;
  className?: string;
}

const indicators = {
  up: { icon: CircleCheck, color: "text-status-positive" },
  down: { icon: CircleX, color: "text-status-negative" },
  unknown: { icon: CircleHelp, color: "text-muted-foreground" },
  stale: { icon: Clock, color: "text-muted-foreground" },
};

export const HostAvailabilityIndicator = ({ selection, entry, showNoData, className }: HostAvailabilityIndicatorProps) => {
  const { t } = useTranslation();
  const { state, recheckAt, reason } = resolveHostAvailability(selection, entry);
  const [check, recheck] = useReducer((count: number) => count + 1, 0);
  useEffect(() => {
    if (recheckAt === undefined) return;
    const timeout = window.setTimeout(recheck, Math.max(0, recheckAt - Date.now()));
    return () => window.clearTimeout(timeout);
  }, [check, recheckAt]);
  if (!showNoData && (state === "unknown" || state === "stale")) return null;
  const stateLabel = t(`observability.availability.${reason ?? state}`);
  const metric = selection?.metrics?.find(item => item.semantic === AVAILABILITY_SEMANTIC);
  const source = metric?.label || metric?.name;
  const { icon: Icon, color } = indicators[state];

  return (
    <Hint passive content={source ? `${stateLabel} · ${source}` : stateLabel}>
      <span
        role="img"
        tabIndex={0}
        aria-label={stateLabel}
        className={cn(
          "inline-flex size-4 shrink-0 items-center justify-center rounded-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
          className,
        )}
      >
        <Icon className={cn("size-4", color)} strokeWidth={state === "unknown" ? 2 : 2.5} aria-hidden />
      </span>
    </Hint>
  );
};
