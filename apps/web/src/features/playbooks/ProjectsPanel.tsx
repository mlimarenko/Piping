import { useTranslation } from "react-i18next";
import type { ReactNode } from "react";
import { Link } from "react-router";

import { CatalogNameButton } from "@/shared/ui-shared/CatalogNameButton";
import DataTable, { type Column } from "@/shared/ui-shared/DataTable";
import type { Project } from "@/features/playbooks/api";

import { formatDateTime } from "./playbookPageFormat";
import PageState from "@/shared/ui-shared/PageState";
import { projectFilesHref } from "./projectRoutes";

export function ProjectsPanel({
  projects,
  loading,
  error,
  onRetry,
  emptyState,
}: Readonly<{
  projects: Project[];
  loading: boolean;
  error: unknown;
  onRetry: () => void;
  emptyState?: ReactNode;
}>) {
  const { t } = useTranslation();
  const columns: Column<Project>[] = [
    {
      key: "name",
      label: t("name"),
      getSortValue: (project) => project.name,
      render: (project) => (
        <div className="max-w-[var(--table-name-width)] whitespace-normal [overflow-wrap:anywhere]">
          <CatalogNameButton asChild>
            <Link to={projectFilesHref(project.id)}>{project.name}</Link>
          </CatalogNameButton>
          {project.description && <p className="mt-0.5 text-xs text-muted-foreground">{project.description}</p>}
        </div>
      ),
    },
    {
      key: "source",
      label: t("playbooks.page.projects.source"),
      getSortValue: (project) => project.source.kind === "git" ? project.source.url : project.source.kind,
      render: (project) => (
        <div className="max-w-[min(28rem,var(--table-name-width))] whitespace-normal text-xs text-muted-foreground [overflow-wrap:anywhere]">
          {project.source.kind === "git" ? project.source.url
            : project.source.kind === "system" ? t("playbooks.catalog.source.system")
            : t("playbooks.page.projects.manualSource")}
        </div>
      ),
    },
    {
      key: "updated_at",
      label: t("playbooks.page.fields.updated"),
      getSortValue: (project) => project.updated_at,
      render: (project) => (
        <span className="text-xs text-muted-foreground">
          {formatDateTime(project.updated_at)}
        </span>
      ),
    },
  ];

  return (
    <section tabIndex={-1} aria-label={t("playbooks.page.projects.title")} className="flex min-h-0 flex-1 flex-col rounded-md focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
    <DataTable
      tableId="playbooks.projects"
      className="min-h-0 flex-1"
      columns={columns}
      data={projects}
      getRowKey={(project) => project.id}
      nonHideableKeys={["name"]}
      loading={loading}
      error={error}
      onRetry={onRetry}
      emptyState={emptyState ?? <PageState kind="empty" title={t("playbooks.page.empty.projects")} />}
    />
    </section>
  );
}
