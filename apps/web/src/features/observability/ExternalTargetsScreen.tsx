import { useMemo, useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Link2, Pencil, Plus, Trash2 } from "lucide-react";

import { useApiMutation } from "@/shared/api/hooks";
import { usePermissions } from "@/shared/auth/permissionsContext";
import DataTable, { type Column } from "@/shared/ui-shared/DataTable";
import { CatalogNameButton } from "@/shared/ui-shared/CatalogNameButton";
import EmptyState from "@/shared/ui-shared/EmptyState";
import RowActions from "@/shared/ui-shared/RowActions";
import ConfirmDeleteDialog from "@/shared/ui-shared/ConfirmDeleteDialog";
import SearchInput from "@/shared/ui-shared/SearchInput";
import { DropdownMenuItem } from "@/shared/ui-primitives/dropdown-menu";
import { Button } from "@/shared/ui-primitives/button";
import { Badge } from "@/shared/ui-primitives/badge";
import {
  deleteStaticTargetGroup,
  listAllStaticTargetGroups,
  type StaticTargetGroupItem,
} from "@/features/observability/api";
import { STATIC_TARGET_GROUPS_KEY, SERVICE_DISCOVERY_PREVIEW_KEY } from "./keys";
import {
  OBSERVABILITY_ENTITY_ROUTES,
  observabilityEditHref,
  observabilityNewHref,
  observabilityRecordHref,
} from "./observabilityRoutes";

const { base } = OBSERVABILITY_ENTITY_ROUTES.externalTargets;

/**
 * "External targets" — hand-written Prometheus endpoints emitted next to the
 * inventory-derived scrape targets. Nothing on this screen resolves an address
 * against the inventory: a group carries its own exporter profile, scheme, path
 * and labels, and host labels are never added.
 */
const ExternalTargetsScreen = () => {
  const { t } = useTranslation();
  const { can } = usePermissions();
  const qc = useQueryClient();
  const query = useQuery({
    queryKey: STATIC_TARGET_GROUPS_KEY,
    queryFn: () => listAllStaticTargetGroups(),
  });
  const [search, setSearch] = useState("");
  const [filters, setFilters] = useState<Record<string, string[]>>({});
  const [deleting, setDeleting] = useState<StaticTargetGroupItem | null>(null);

  const groups = useMemo(() => query.data ?? [], [query.data]);
  const term = search.trim().toLocaleLowerCase();
  const rows = useMemo(
    () =>
      groups.filter((group) => {
        if (
          term &&
          ![group.name, group.slug, group.exporter_name, group.exporter_slug, group.owner]
            .some((value) => value?.toLocaleLowerCase().includes(term))
        ) {
          return false;
        }
        return Object.entries(filters).every(([key, selected]) => {
          if (!selected.length) return true;
          if (key === "enabled") return selected.includes(String(group.enabled));
          if (key === "exporter") return selected.includes(group.exporter_id);
          return true;
        });
      }),
    [groups, term, filters],
  );

  const exporterOptions = useMemo(
    () =>
      Array.from(
        new Map(
          groups.map((group) => [
            group.exporter_id,
            { value: group.exporter_id, label: group.exporter_name },
          ]),
        ).values(),
      ),
    [groups],
  );

  const mutation = useApiMutation({
    mutationFn: (id: string) => deleteStaticTargetGroup(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: STATIC_TARGET_GROUPS_KEY });
      void qc.invalidateQueries({ queryKey: SERVICE_DISCOVERY_PREVIEW_KEY });
      setDeleting(null);
    },
  });

  const columns: Column<StaticTargetGroupItem>[] = [
    {
      key: "name",
      label: t("observability.externalTargets.name", { defaultValue: "Target group" }),
      className: "whitespace-normal",
      render: (row) => (
        <CatalogNameButton asChild className="flex-col items-start gap-0">
          <Link to={observabilityRecordHref(base, row.id)} aria-label={row.name}>
            {row.name}
            <span className="font-mono text-xs font-normal text-muted-foreground">{row.slug}</span>
          </Link>
        </CatalogNameButton>
      ),
    },
    {
      key: "exporter",
      label: t("observability.sd.exporter", { defaultValue: "Exporter" }),
      filterOptions: exporterOptions,
      render: (row) => (
        <div className="whitespace-normal break-words">
          {row.exporter_name}
          <div className="text-xs text-muted-foreground">{row.exporter_slug}</div>
        </div>
      ),
    },
    {
      key: "endpoint",
      label: t("observability.externalTargets.endpoint", { defaultValue: "Scheme and path" }),
      className: "hidden md:table-cell",
      render: (row) => (
        <span className="whitespace-normal break-all font-mono text-xs text-muted-foreground">
          {row.scheme}://{row.metrics_path}
          {row.default_port != null ? ` · :${row.default_port}` : ""}
        </span>
      ),
    },
    {
      key: "targets_count",
      label: t("observability.targets", { defaultValue: "Targets" }),
      width: "110px",
      getSortValue: (row) => row.targets_count,
      render: (row) => (
        <Badge variant="secondary" className="rounded-md text-xs tabular-nums">
          {row.targets_count}
        </Badge>
      ),
    },
    {
      key: "enabled",
      label: t("observability.sd.enabled", { defaultValue: "Enabled" }),
      width: "110px",
      filterOptions: [
        { value: "true", label: t("enabled", { defaultValue: "Enabled" }) },
        { value: "false", label: t("disabled", { defaultValue: "Disabled" }) },
      ],
      getSortValue: (row) => (row.enabled ? "1" : "0"),
      render: (row) => (
        <Badge
          variant={row.enabled ? "status-active" : "outline"}
          className="rounded-md text-xs"
        >
          {row.enabled
            ? t("observability.on", { defaultValue: "On" })
            : t("observability.off", { defaultValue: "Off" })}
        </Badge>
      ),
    },
    {
      key: "actions",
      label: "",
      width: "78px",
      excludeFromSettings: true,
      sortable: false,
      render: (row) => (
        <RowActions label={`${t("actions")}: ${row.name}`}>
          <DropdownMenuItem asChild>
            <Link to={observabilityRecordHref(base, row.id)}>
              <Link2 className="size-4" />
              {t("observability.workflow.details", { defaultValue: "Details" })}
            </Link>
          </DropdownMenuItem>
          {can("UPDATE", "MONITORING") && (
            <DropdownMenuItem asChild>
              <Link to={observabilityEditHref(base, row.id)}>
                <Pencil className="size-4" />
                {t("edit")}
              </Link>
            </DropdownMenuItem>
          )}
          {can("DELETE", "MONITORING") && (
            <DropdownMenuItem
              data-variant="destructive"
              disabled={mutation.isPending}
              onSelect={() => setDeleting(row)}
            >
              <Trash2 className="size-4" />
              {t("delete")}
            </DropdownMenuItem>
          )}
        </RowActions>
      ),
    },
  ];

  return (
    <div className="flex min-h-0 min-w-0 flex-col gap-3">
      <p className="text-sm text-muted-foreground">{t("observability.externalTargets.inventoryCallout")}</p>
      <DataTable<StaticTargetGroupItem>
        tableId="observability.external_targets"
        columns={columns}
        data={rows}
        getRowKey={(row) => row.id}
        loading={query.isPending}
        error={query.error ?? undefined}
        onRetry={() => query.refetch()}
        columnFilters={filters}
        onColumnFilterChange={(key, values) =>
          setFilters((current) => ({ ...current, [key]: values }))
        }
        toolbar={
          <>
            <SearchInput
              placeholder={t("search")}
              value={search}
              onValueChange={setSearch}
            />
            {can("CREATE", "MONITORING") && (
              <Button asChild className="gap-1.5">
                <Link to={observabilityNewHref(base)}>
                  <Plus className="size-4" />
                  {t("observability.externalTargets.add", { defaultValue: "New target group" })}
                </Link>
              </Button>
            )}
          </>
        }
        emptyState={
          <EmptyState
            icon={Link2}
            title={t("observability.externalTargets.empty", {
              defaultValue: "No external target groups",
            })}
            description={t("observability.externalTargets.emptyHint")}
          />
        }
      />
      <ConfirmDeleteDialog
        open={!!deleting}
        onOpenChange={(open) => {
          if (!open && !mutation.isPending) setDeleting(null);
        }}
        title={t("delete")}
        description={
          <>
            {deleting?.name} ({deleting?.slug})
            {mutation.isError && (
              <span role="alert" className="block text-destructive">
                {mutation.error.message}
              </span>
            )}
          </>
        }
        cancelLabel={t("cancel")}
        confirmLabel={t("delete")}
        cancelDisabled={mutation.isPending}
        confirmProps={{
          disabled: mutation.isPending || !can("DELETE", "MONITORING"),
          "aria-busy": mutation.isPending,
          onClick: (event) => {
            event.preventDefault();
            if (deleting && !mutation.isPending && can("DELETE", "MONITORING")) {
              mutation.mutate(deleting.id);
            }
          },
        }}
      />
    </div>
  );
};

export default ExternalTargetsScreen;
