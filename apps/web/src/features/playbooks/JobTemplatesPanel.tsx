import { useTranslation } from "react-i18next";
import type { ReactNode } from "react";
import { GitBranch } from "lucide-react";

import DataTable, { type Column } from "@/shared/ui-shared/DataTable";
import SearchInput from "@/shared/ui-shared/SearchInput";
import { Badge } from "@/shared/ui-primitives/badge";
import { Button } from "@/shared/ui-primitives/button";
import EntityRef from "@/shared/ui-shared/EntityRef";
import { usePermissions } from "@/shared/auth/permissionsContext";
import type {
  PlaybookExecutionEnvironment,
  JobTemplate,
  Project,
  PlaybookTargetSet,
} from "@/features/playbooks/api";

import { jsonObjectSize } from "./playbookPageFormat";
import PageState from "@/shared/ui-shared/PageState";

function hasProjectEntrypoint(template: JobTemplate): boolean {
  return Boolean(template.project_id && template.playbook_paths.some((path) => path.trim()));
}

export function JobTemplatesPanel({
  jobTemplates,
  loading,
  error,
  onRetry,
  projectById,
  targetSetById,
  executionEnvironmentById,
  onPrepare,
  runPending,
  search,
  onSearchChange,
  emptyState,
  onEdit,
}: Readonly<{
  jobTemplates: JobTemplate[];
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  projectById: Map<string, Project>;
  targetSetById: Map<string, PlaybookTargetSet>;
  executionEnvironmentById: Map<string, PlaybookExecutionEnvironment>;
  onPrepare: (template: JobTemplate) => void;
  runPending: boolean;
  search: string;
  onSearchChange: (value: string) => void;
  emptyState?: ReactNode;
  onEdit?: (template: JobTemplate) => void;
}>) {
  const { t } = useTranslation();
  const { can } = usePermissions();
  const canExecute = can("EXECUTE", "PLAYBOOK_JOB_TEMPLATE") && can("EXECUTE_NATIVE", "PLAYBOOK_JOB_TEMPLATE");
  const columns: Column<JobTemplate>[] = [
    {
      key: "name",
      label: t("name"),
      className: "whitespace-normal [overflow-wrap:anywhere] @max-[52rem]:pb-1",
      getSortValue: (template) => template.name,
      render: (template) => (
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-2">
            <span className="font-medium text-sm text-foreground">{template.name}</span>
            {!hasProjectEntrypoint(template) && <Badge variant="status-neutral" className="rounded-md">{t("playbooks.jobDraft.incomplete", { defaultValue: "Unavailable: project or entrypoint missing" })}</Badge>}
            {!template.enabled && <Badge variant="status-neutral" className="rounded-md">{t("disabled")}</Badge>}
          </div>
        </div>
      ),
    },
    {
      key: "launch_plan",
      label: t("playbooks.launchDraft.project"),
      className: "whitespace-normal [overflow-wrap:anywhere] @max-[52rem]:py-1",
      getSortValue: (template) => {
        if (template.project_id) {
          return projectById.get(template.project_id)?.name ?? template.project_id;
        }
        return "";
      },
      render: (template) => {
        const project = projectById.get(template.project_id);
        const targetSetId = template.inventory.kind === "managed" ? template.inventory.target_set_id : null;
        const targetSet = targetSetId
          ? targetSetById.get(targetSetId)
          : undefined;
        const extraVars = jsonObjectSize(template.options.extra_vars);
        const source = template.project_id ? (
          <span className="flex min-w-0 flex-wrap items-baseline gap-x-1.5">
            <EntityRef name={project?.name} id={template.project_id} icon={GitBranch} className="[&>span]:whitespace-normal" />
            {template.playbook_paths.length ? (
              <span className="min-w-0 font-mono text-xs text-muted-foreground">
                /{template.playbook_paths.join(", ")}
              </span>
            ) : null}
          </span>
        ) : (
          <span className="text-xs text-muted-foreground">—</span>
        );
        return (
          <div className="flex min-w-0 flex-col gap-1 text-xs text-muted-foreground">
            <div className="min-w-0 text-foreground">{source}</div>
            {project?.source.kind === "git" && <span>{template.revision.kind === "fixed" ? t("playbooks.gitSource.pin") : `${t("playbooks.gitSource.follow")}: ${project.source.reference}`}</span>}
            <div>
              {targetSetId ? targetSet?.name ?? t("playbooks.catalog.status.unavailable") : t("playbooks.jobDraft.nativeInventory")}
              {extraVars > 0 && <> · {t("playbooks.page.jobTemplates.extraVarsCount", { count: extraVars })}</>}
            </div>
          </div>
        );
      },
    },
    {
      key: "execution_environment",
      label: t("playbooks.page.jobTemplates.environment"),
      className: "whitespace-normal [overflow-wrap:anywhere] @max-[52rem]:py-0 @max-[52rem]:text-xs",
      getSortValue: (template) =>
        template.execution_environment_id
          ? executionEnvironmentById.get(template.execution_environment_id)?.name ??
            template.execution_environment_id
          : "",
      render: (template) => (
        <div className="text-muted-foreground">
          <span className="@[52rem]:hidden">{t("playbooks.page.fields.executionEnvironment")}: </span>
          {template.execution_environment_id ? <EntityRef
            className="[&>span]:whitespace-normal"
            name={executionEnvironmentById.get(template.execution_environment_id)?.name}
            id={template.execution_environment_id}
          /> : t("playbooks.catalog.status.unavailable")}
        </div>
      ),
    },
    {
      key: "actions",
      label: "",
      excludeFromSettings: true,
      className: "whitespace-normal empty:pb-0 @[52rem]:text-right",
      render: (template) =>
        !template.enabled && onEdit && can("UPDATE", "PLAYBOOK_JOB_TEMPLATE") ? (
          <Button variant="outline" size="sm" onClick={() => onEdit(template)}>
            {t("playbooks.connectionReadiness.configure", { defaultValue: "Check and configure" })}
          </Button>
        ) : canExecute ? (
          <Button
            variant="outline"
            size="sm"
            aria-haspopup="dialog"
            aria-label={`${t("playbooks.catalog.prepare")}: ${template.name}`}
            disabled={runPending || !template.enabled || !hasProjectEntrypoint(template)}
            onClick={() => onPrepare(template)}
          >
            {t("playbooks.catalog.prepare")}
          </Button>
        ) : null,
    },
  ];

  return (
    <DataTable
      tableId="playbooks.jobTemplates"
      className="min-h-0 flex-1 @max-[52rem]:[&_table]:table-fixed @max-[52rem]:[&_thead]:static
        @max-[52rem]:[&_th]:inline-block @max-[52rem]:[&_th]:border-0 @max-[52rem]:[&_th:last-child]:hidden
        @max-[52rem]:[&_td:not([colspan])]:block @max-[52rem]:[&_td:not(:last-child)]:border-0"
      columns={columns}
      data={jobTemplates}
      getRowKey={(template) => template.id}
      loading={loading}
      error={error}
      onRetry={onRetry}
      toolbar={
        <SearchInput
          value={search}
          onValueChange={onSearchChange}
          placeholder={t("playbooks.page.jobTemplates.searchPlaceholder")}
        />
      }
      emptyState={emptyState ?? <PageState kind="empty" title={t("playbooks.page.empty.jobTemplates")} />}
    />
  );
}
