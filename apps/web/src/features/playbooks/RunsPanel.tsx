import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import DataTable, { type Column, type DataTableSortState } from "@/shared/ui-shared/DataTable";
import type { TablePaginationProps } from "@/shared/ui-shared/Pagination";
import { Badge } from "@/shared/ui-primitives/badge";
import {
  sanitizeDataTableColumnFilters,
  sanitizeDataTableSortState,
} from "@/shared/ui-shared/tableState";
import {
  RUN_FILTER_STATUSES,
  RUN_GROUP_FALLBACK_NAME_KEY,
  runGroupLabel,
  runGroupOutcome,
  runGroupOutcomeLabelKey,
  runGroupOutcomeVariant,
  runStatusLabelKey,
  runStatusVariant,
} from "@/features/playbooks/runPhase";
import type { PlaybookRunGroup } from "@/features/playbooks/api";

import { durationSeconds, formatElapsed } from "./components/run-detail/runStatus";
import PageState from "@/shared/ui-shared/PageState";
import { PLAYBOOK_RUN_GROUPS_TABLE_CONFIG } from "./tableConfig";
import { IS_DEMO } from "@/demo/env";

function isSynthetic(group: PlaybookRunGroup): boolean {
  return IS_DEMO && typeof group.metadata === "object" && group.metadata !== null && "synthetic" in group.metadata && group.metadata.synthetic === true;
}

// Statuses offered in the run-history filter — 6 user-facing buckets, each
// 1:1 with a single API status value (no client-side union filtering needed).
const runStatuses = RUN_FILTER_STATUSES;

function RunTime({ at, locale }: { at: string; locale?: string }) {
  return <time dateTime={at} className="whitespace-normal">
    {new Date(at).toLocaleString(locale, { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" })}
  </time>;
}

export function RunsPanel({
  runGroups,
  loading,
  error,
  onRetry,
  selectedGroupId,
  sortState,
  onSortChange,
  columnFilters,
  onColumnFilterChange,
  pagination,
  onOpenGroup,
  emptyState,
}: Readonly<{
  runGroups: PlaybookRunGroup[];
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  selectedGroupId?: string | null;
  sortState: DataTableSortState | null;
  onSortChange: (next: DataTableSortState | null) => void;
  columnFilters: Record<string, string[]>;
  onColumnFilterChange: (key: string, values: string[]) => void;
  pagination?: TablePaginationProps;
  onOpenGroup: (groupId: string, row: HTMLTableRowElement) => void;
  emptyState?: ReactNode;
}>) {
  const { t, i18n } = useTranslation();
  const runLabel = (group: PlaybookRunGroup) => isSynthetic(group)
    ? t("playbooks.nativeConsole.syntheticRun")
    : runGroupLabel(group) ?? t(RUN_GROUP_FALLBACK_NAME_KEY);
  const duration = (group: PlaybookRunGroup) => {
    const seconds = durationSeconds(group.started_at, group.finished_at);
    return seconds === undefined ? null : formatElapsed(seconds, i18n.resolvedLanguage);
  };
  const sanitizedSortState = useMemo(
    () => sanitizeDataTableSortState(sortState, PLAYBOOK_RUN_GROUPS_TABLE_CONFIG.sortKeys),
    [sortState],
  );
  const sanitizedColumnFilters = useMemo(
    () =>
      sanitizeDataTableColumnFilters(
        columnFilters,
        PLAYBOOK_RUN_GROUPS_TABLE_CONFIG.filterColumns.map((column) => column.colKey),
      ),
    [columnFilters],
  );
  const columns: Column<PlaybookRunGroup>[] = [
    {
      key: "id",
      label: t("playbooks.nativeConsole.run", { defaultValue: "Run" }),
      sortable: false,
      className: "w-full whitespace-normal",
      render: (group) => {
        const timeSpent = duration(group);
        return <div className="min-w-0">
          <div className="font-medium [overflow-wrap:anywhere]">{runLabel(group)}</div>
          <div className="mt-1 flex flex-wrap items-baseline gap-x-2 gap-y-1 text-xs text-muted-foreground @[36rem]:hidden">
            <RunTime at={group.started_at ?? group.created_at} locale={i18n.resolvedLanguage} />
            {timeSpent && <span>{timeSpent}</span>}
          </div>
        </div>;
      },
    },
    {
      key: "started_at",
      label: t("playbooks.page.runs.startedAt"),
      className: "hidden @[36rem]:table-cell",
      getSortValue: (group) => group.started_at ?? group.created_at,
      render: (group) => (
        <span className="text-xs text-muted-foreground">
          <RunTime at={group.started_at ?? group.created_at} locale={i18n.resolvedLanguage} />
        </span>
      ),
    },
    {
      key: "status",
      label: t("status"),
      sortable: false,
      filterOptions: runStatuses.map((status) => ({
        value: status,
        label: t(runStatusLabelKey(status)),
      })),
      getSortValue: (group) => group.status,
      render: (group) => {
        const outcome = runGroupOutcome(group);
        return <Badge variant={outcome ? runGroupOutcomeVariant(outcome) : runStatusVariant(group.status)} className="max-w-28 whitespace-normal rounded-md text-left">
          {t(outcome ? runGroupOutcomeLabelKey(outcome) : runStatusLabelKey(group.status))}
        </Badge>;
      },
    },
    {
      key: "duration",
      label: t("playbooks.page.runs.duration"),
      className: "hidden @[36rem]:table-cell",
      getSortValue: (group) => durationSeconds(group.started_at, group.finished_at) ?? 0,
      render: (group) => <span className="text-xs tabular-nums text-muted-foreground">{duration(group)}</span>,
    },
  ];

  return (
    <DataTable
      className="run-history min-h-0 flex-1"
      columns={columns}
      data={runGroups}
      getRowKey={(group) => group.id}
      selectedRow={runGroups.find((group) => group.id === selectedGroupId) ?? null}
      onRowClick={(group, row) => onOpenGroup(group.id, row)}
      loading={loading}
      error={error}
      onRetry={onRetry}
      sortState={sanitizedSortState}
      onSortChange={onSortChange}
      columnFilters={sanitizedColumnFilters}
      onColumnFilterChange={onColumnFilterChange}
      pagination={pagination && { ...pagination, compact: true }}
      emptyState={emptyState ?? <PageState kind="empty" title={t("playbooks.page.empty.runs")} />}
    />
  );
}
