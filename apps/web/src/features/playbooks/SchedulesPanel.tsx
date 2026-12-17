import { useMemo, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Pencil, Power, Trash2 } from "lucide-react";

import DataTable, { type Column, type DataTableSortState } from "@/shared/ui-shared/DataTable";
import SearchInput from "@/shared/ui-shared/SearchInput";
import type { TablePaginationProps } from "@/shared/ui-shared/Pagination";
import RowActions from "@/shared/ui-shared/RowActions";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/shared/ui-primitives/dropdown-menu";
import { Badge } from "@/shared/ui-primitives/badge";
import FormSelect from "@/shared/ui-shared/FormSelect";
import {
  sanitizeDataTableColumnFilters,
  sanitizeDataTableSortState,
} from "@/shared/ui-shared/tableState";
import { usePermissions } from "@/shared/auth/permissionsContext";
import type {
  JobTemplate,
  PlaybookSchedule,
} from "@/features/playbooks/api";

import { ScheduleExecutionSummary } from "./ScheduleExecutionSummary";
import PageState from "@/shared/ui-shared/PageState";
import { PLAYBOOK_SCHEDULES_TABLE_CONFIG } from "./tableConfig";
import { describeScheduleCron } from "./playbookPageFormat";

export function SchedulesPanel({
  schedules,
  loading,
  error,
  onRetry,
  sortState,
  onSortChange,
  columnFilters,
  onColumnFilterChange,
  pagination,
  jobTemplateById,
  jobTemplateState,
  onEdit,
  onToggle,
  onDelete,
  togglingId,
  search,
  onSearchChange,
  emptyState,
}: Readonly<{
  schedules: PlaybookSchedule[];
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  sortState: DataTableSortState | null;
  onSortChange: (next: DataTableSortState | null) => void;
  columnFilters: Record<string, string[]>;
  onColumnFilterChange: (key: string, values: string[]) => void;
  pagination?: TablePaginationProps;
  jobTemplateById: Map<string, JobTemplate>;
  jobTemplateState: "loading" | "ready" | "unavailable";
  onEdit: (schedule: PlaybookSchedule) => void;
  onToggle: (schedule: PlaybookSchedule, enabled: boolean) => void;
  onDelete: (schedule: PlaybookSchedule) => void;
  togglingId: string | null;
  search: string;
  onSearchChange: (value: string) => void;
  emptyState?: ReactNode;
}>) {
  const { t, i18n } = useTranslation();
  // Schedule mutations require their own permissions.
  const { can } = usePermissions();
  const canUpdate = can("UPDATE", "PLAYBOOK_SCHEDULE");
  const canDelete = can("DELETE", "PLAYBOOK_SCHEDULE");
  const sanitizedSortState = useMemo(
    () => sanitizeDataTableSortState(sortState, PLAYBOOK_SCHEDULES_TABLE_CONFIG.sortKeys.filter((key) => key !== "playbook")),
    [sortState],
  );
  const sanitizedColumnFilters = useMemo(
    () =>
      sanitizeDataTableColumnFilters(
        columnFilters,
        PLAYBOOK_SCHEDULES_TABLE_CONFIG.filterColumns.map((column) => column.colKey).filter((key) => key !== "playbook"),
      ),
    [columnFilters],
  );
  const enabledFilter = sanitizedColumnFilters.enabled;
  const filterValue = enabledFilter?.length === 1 ? enabledFilter[0]! : "all";
  const describeTime = (schedule: PlaybookSchedule) => {
    return describeScheduleCron(t, schedule.cron_expression, i18n.language) ?? schedule.cron_expression;
  };
  const when = (schedule: PlaybookSchedule) => <span className="whitespace-normal [overflow-wrap:anywhere]">
    {describeTime(schedule)} <span className="text-muted-foreground">({schedule.timezone})</span>
  </span>;
  const jobName = (schedule: PlaybookSchedule) => jobTemplateById.get(schedule.template_id)?.name;
  const columns: Column<PlaybookSchedule>[] = [
    {
      key: "name",
      label: t("playbooks.page.fields.servicePrincipalName"),
      className: "whitespace-normal",
      sortable: false,
      getSortValue: (schedule) => schedule.name,
      render: (schedule) => {
        return (
          <div className="min-w-0">
            <div className="flex flex-wrap items-baseline gap-x-2 gap-y-1">
              <span className="font-medium text-foreground [overflow-wrap:anywhere]">{schedule.name}</span>
              <Badge variant={schedule.enabled ? "status-active" : "secondary"} className="rounded-md">{t(schedule.enabled ? "enabled" : "disabled")}</Badge>
            </div>
            <div className="mt-1 space-y-0.5 text-xs text-muted-foreground [overflow-wrap:anywhere] @[36rem]:hidden">
              {jobName(schedule) && <div>{jobName(schedule)}</div>}
              <div>{when(schedule)}</div>
            </div>
            <div className="mt-0.5"><ScheduleExecutionSummary schedule={schedule} /></div>
          </div>
        );
      },
    },
    {
      key: "job_template",
      label: t("playbooks.scheduleDraft.job", { defaultValue: "Job template" }),
      className: "hidden w-40 whitespace-normal @[36rem]:table-cell @[44rem]:w-48",
      sortable: false,
      render: (schedule) => {
        const name = jobName(schedule);
        return name
          ? <span className="[overflow-wrap:anywhere]">{name}</span>
          : <span className="text-xs text-muted-foreground">{t(jobTemplateState === "loading" ? "loading" : "playbooks.catalog.status.unavailable")}</span>;
      },
    },
    {
      key: "cron",
      label: t("playbooks.page.schedules.when"),
      className: "hidden w-44 whitespace-normal @[36rem]:table-cell @[44rem]:w-56",
      sortable: false,
      render: when,
    },
    {
      key: "actions",
      label: "",
      excludeFromSettings: true,
      className: "w-10 pl-0 pr-2 text-right align-top",
      render: (schedule) => (
        <div className="flex items-center justify-end gap-2">
          {(canUpdate || canDelete) && (
            <RowActions label={`${t("actions")}: ${schedule.name}`}>
              {canUpdate && (
                <DropdownMenuItem onSelect={() => window.setTimeout(() => onEdit(schedule), 180)}>
                  <Pencil className="size-4" />
                  {t("edit")}
                </DropdownMenuItem>
              )}
              {canUpdate && schedule.enabled && <DropdownMenuItem disabled={togglingId === schedule.id}
                onSelect={() => onToggle(schedule, false)}>
                <Power className="size-4" />
                {t("playbooks.page.schedules.disable")}
              </DropdownMenuItem>}
              {canUpdate && canDelete && <DropdownMenuSeparator />}
              {canDelete && (
                <DropdownMenuItem data-variant="destructive" onSelect={() => window.setTimeout(() => onDelete(schedule), 180)}>
                  <Trash2 className="size-4" />
                  {t("delete")}
                </DropdownMenuItem>
              )}
            </RowActions>
          )}
        </div>
      ),
    },
  ];

  return (
    <DataTable
      className="min-h-0 flex-1"
      columns={columns}
      data={schedules}
      getRowKey={(schedule) => schedule.id}
      loading={loading}
      error={error}
      onRetry={onRetry}
      sortState={sanitizedSortState}
      onSortChange={onSortChange}
      pagination={pagination && { ...pagination, compact: true }}
      toolbar={<div className="flex w-full min-w-0 flex-wrap gap-2">
        <SearchInput
          value={search}
          onValueChange={onSearchChange}
          placeholder={t("playbooks.page.schedules.searchPlaceholder")}
          containerClassName="w-full sm:w-72"
        />
        <FormSelect aria-label={t("status")} value={filterValue}
          options={[
            { value: "all", label: t("playbooks.page.schedules.allStatuses") },
            { value: "true", label: t("enabled") },
            { value: "false", label: t("disabled") },
          ]}
          onValueChange={value => onColumnFilterChange("enabled", value === "all" ? [] : [value])} />
      </div>}
      emptyState={emptyState ?? <PageState kind="empty" title={t("playbooks.page.empty.schedules")} />}
    />
  );
}
