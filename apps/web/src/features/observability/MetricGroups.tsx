import { useId, type ReactNode } from "react";
import { ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/shared/ui-primitives/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/shared/ui-primitives/collapsible";
import type { MonitoringMetricDescriptor } from "./api";
import { groupMetricsByCategory, metricKey, type MetricCategoryGroup } from "./metricHelpers";

type RenderMetric = (metric: MonitoringMetricDescriptor) => ReactNode;

function MetricRows({ metrics, renderMetric }: { metrics: MonitoringMetricDescriptor[]; renderMetric: RenderMetric }) {
  return (
    <ul className="@container/metric-rows min-w-0 divide-y divide-border/60">
      {metrics.map(metric => <li key={metricKey(metric)} className="min-w-0">{renderMetric(metric)}</li>)}
    </ul>
  );
}

function MetricCategory({
  group,
  renderMetric,
  open,
  onOpenChange,
}: {
  group: MetricCategoryGroup;
  renderMetric: RenderMetric;
  open?: boolean;
  onOpenChange?: (open: boolean) => void;
}) {
  const heading = useId();
  return (
    <Collapsible defaultOpen open={open} onOpenChange={onOpenChange} className="min-w-0">
      <CollapsibleTrigger asChild>
        <Button type="button" id={heading} size="sm" variant="ghost"
          className="group/metric-group h-auto min-h-9 w-full justify-start gap-2 whitespace-normal bg-muted px-2 py-1 text-left">
          <ChevronRight className="size-4 shrink-0 text-muted-foreground group-data-[state=open]/metric-group:rotate-90" aria-hidden />
          <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{group.title}</span>
          <span aria-hidden className="shrink-0 text-xs tabular-nums text-muted-foreground">{group.metrics.length}</span>
        </Button>
      </CollapsibleTrigger>
      <CollapsibleContent role="region" aria-labelledby={heading} className="min-w-0 ms-2 border-s border-border ps-1">
        <MetricRows metrics={group.metrics} renderMetric={renderMetric} />
      </CollapsibleContent>
    </Collapsible>
  );
}

export default function MetricGroups({
  metrics,
  renderMetric,
  isCollapsed,
  onToggle,
}: {
  metrics: MonitoringMetricDescriptor[];
  renderMetric: RenderMetric;
  isCollapsed?: (key: string) => boolean;
  onToggle?: (key: string) => void;
}) {
  const { t } = useTranslation();
  const groups = groupMetricsByCategory(metrics, t("observability.inspector.uncategorized"));
  if (groups.length < 2) return <MetricRows metrics={metrics} renderMetric={renderMetric} />;
  return (
    <div data-slot="metric-groups" className="min-w-0 space-y-2">
      {groups.map(group => <MetricCategory key={group.key} group={group} renderMetric={renderMetric}
        open={isCollapsed ? !isCollapsed(group.key) : undefined}
        onOpenChange={onToggle ? () => onToggle(group.key) : undefined} />)}
    </div>
  );
}
