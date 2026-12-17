import { useRef } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Network, Plus } from "lucide-react";
import { useApiMutation } from "@/shared/api/hooks";
import { ApiError } from "@/shared/api/client";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { Button } from "@/shared/ui-primitives/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/shared/ui-primitives/dropdown-menu";
import PageChrome from "@/shared/ui-shared/PageChrome";
import RowActions from "@/shared/ui-shared/RowActions";
import SearchInput from "@/shared/ui-shared/SearchInput";
import FilterSelect from "@/shared/ui-shared/FilterSelect";
import DataTable, { type Column } from "@/shared/ui-shared/DataTable";
import { CatalogNameButton } from "@/shared/ui-shared/CatalogNameButton";
import { useCollectionPreviewFocus } from "@/shared/ui-shared/useCollectionPreviewFocus";
import ConfirmDeleteDialog from "@/shared/ui-shared/ConfirmDeleteDialog";
import { useInventoryRowActionFocus } from "./useInventoryRowActionFocus";
import DataflowCatalogNav from "./DataflowCatalogNav";
import { DATAFLOW_CATALOG_ROUTES, dataflowCatalogEditPath } from "./dataflowCatalogRoutes";
import { useDataflowCatalogParams } from "./useDataflowCatalogParams";
import { useCatalogRows, useCatalogTagNames } from "./useCatalogRows";
import CatalogDetailSheet, { type CatalogDetailNames, type CatalogSelection } from "./CatalogDetailSheet";
import CatalogEmptyState from "@/shared/ui-shared/CatalogEmptyState";
import { inventoryErrorMessage } from "./inventoryErrors";
import { deleteDataflowGroup, listApplications, listDataflowGroups } from "./dataflowCatalog-api";
import type { DataflowGroup } from "./dataflowCatalog-api";

const GROUP_NEW_PATH = `${DATAFLOW_CATALOG_ROUTES.groups}/new`;
/** `parent=root` selects root groups; any other value is an exact parent id. */
const ROOT_PARENT = "root";

type TreeRow = { group: DataflowGroup; depth: number };

/** Deterministic name,id pre-order walk; unknown parents stay deliberately unrooted. */
function dataflowGroupTree(groups: DataflowGroup[]): TreeRow[] {
  const ids = new Set(groups.map(group => group.id));
  const children = new Map<string | null, DataflowGroup[]>();
  for (const group of groups) {
    const parent = group.parent_id && ids.has(group.parent_id) ? group.parent_id : null;
    const bucket = children.get(parent) ?? [];
    bucket.push(group);
    children.set(parent, bucket);
  }
  for (const bucket of children.values()) bucket.sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  const rows: TreeRow[] = [];
  const visited = new Set<string>();
  const walk = (parent: string | null, depth: number) => {
    for (const group of children.get(parent) ?? []) {
      if (visited.has(group.id)) continue;
      visited.add(group.id);
      rows.push({ group, depth });
      walk(group.id, depth + 1);
    }
  };
  walk(null, 0);
  for (const group of [...groups].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))) {
    if (visited.has(group.id)) continue;
    visited.add(group.id);
    rows.push({ group, depth: 0 });
  }
  return rows;
}

export default function DataflowGroupsPage() {
  const { t } = useTranslation();
  const { can } = usePermissions();
  const qc = useQueryClient();
  const { params, search, searchField, changeParams } = useDataflowCatalogParams();
  const searchInput = useRef<HTMLInputElement>(null);
  const previewFocus = useCollectionPreviewFocus(searchInput);
  const applicationFilter = params.get("application") ?? "";
  const parentFilter = params.get("parent") ?? "";
  const selectedId = params.get("selected");
  const { triggerProps, restoreFocus } = useInventoryRowActionFocus();
  const { query: groups, items, target, setTargetId } = useCatalogRows(
    ["inventory", "catalog", "dataflow-groups"], signal => listDataflowGroups(undefined, signal));
  const applications = useQuery({ queryKey: ["inventory", "catalog", "applications"], queryFn: () => listApplications() });
  const availableApplications = applications.isSuccess ? applications.data : [];
  const tagNames = useCatalogTagNames();

  const remove = useApiMutation({
    mutationFn: deleteDataflowGroup,
    onSuccess: async () => {
      setTargetId(null);
      changeParams({ selected: null }, true);
      await qc.invalidateQueries({ queryKey: ["inventory", "catalog", "dataflow-groups"] });
    },
  });
  const applicationName = (id?: string | null) => id ? availableApplications.find(app => app.id === id)?.name ?? t("dataflows.unresolved") : t("dataflows.noApplication");
  const groupName = (id?: string | null) => id ? items.find(group => group.id === id)?.name ?? t("dataflows.unresolved") : null;
  const statusLabel = (status?: string | null) => status ? t(`dataflows.statuses.${status}`, { defaultValue: status }) : "—";
  const tree = dataflowGroupTree(items);
  const query = search.trim().toLocaleLowerCase();
  const rows = tree.filter(({ group, depth }) =>
    (!applicationFilter || group.application_id === applicationFilter) &&
    (!parentFilter || (parentFilter === ROOT_PARENT ? depth === 0 : group.parent_id === parentFilter)) &&
    [group.name, applicationName(group.application_id), groupName(group.parent_id) ?? ""]
      .some(value => value.toLocaleLowerCase().includes(query)));
  const selectedRow = selectedId ? tree.find(row => row.group.id === selectedId) ?? null : null;
  const selection: CatalogSelection | null = selectedRow ? { kind: "group", item: selectedRow.group } : null;
  const canUpdate = can("UPDATE", "INVENTORY");
  const canDelete = can("DELETE", "INVENTORY");

  /** Ancestor names keep the hierarchy readable when a filtered row loses its parent row. */
  const parentChain = (group: DataflowGroup) => {
    const chain: string[] = [];
    const byId = new Map(items.map(item => [item.id, item]));
    const seen = new Set<string>();
    let parentId = group.parent_id;
    while (parentId && !seen.has(parentId)) {
      seen.add(parentId);
      const parent = byId.get(parentId);
      if (!parent) break;
      chain.unshift(parent.name);
      parentId = parent.parent_id;
    }
    return chain;
  };

  const renderActions = (group: DataflowGroup) => canUpdate || canDelete ? <RowActions label={`${t("actions")}: ${group.name}`} {...triggerProps(group.id)}>
    {canUpdate && <DropdownMenuItem asChild><Link to={dataflowCatalogEditPath("groups", group.id)}>{t("edit")}</Link></DropdownMenuItem>}
    {canDelete && <>
      {canUpdate && <DropdownMenuSeparator />}
      <DropdownMenuItem data-variant="destructive" disabled={remove.isPending} onSelect={() => { remove.reset(); setTargetId(group.id); }}>{t("delete")}</DropdownMenuItem>
    </>}
  </RowActions> : null;

  const nameCell = (row: TreeRow) => <div style={{ paddingInlineStart: `${row.depth * 1.25}rem` }} className="flex min-w-0 flex-col gap-0.5">
    <CatalogNameButton aria-haspopup="dialog" ref={row.group.id === selectedId ? previewFocus.capture : undefined}
      aria-label={t("dataflows.inspectRecord", { name: row.group.name, defaultValue: "Inspect {{name}}" })}
      onClick={() => { remove.reset(); changeParams({ selected: row.group.id }); }}>{row.group.name}</CatalogNameButton>
    {parentChain(row.group).length > 0 && <span className="break-words text-xs text-muted-foreground">{parentChain(row.group).join(" / ")}</span>}
  </div>;

  const tagsCell = (group: DataflowGroup) => {
    const names = tagNames(group.effective_tags);
    const inherited = new Set(tagNames(group.inherited_tags));
    if (!names.length) return <span className="text-muted-foreground">—</span>;
    return <div className="flex flex-wrap gap-1">{names.map((name, index) =>
      <span key={`${name}:${index}`} className="rounded border border-border px-1.5 py-0.5 text-xs">{name}
        {inherited.has(name) && <span className="sr-only"> ({t("dataflows.inheritedTags")})</span>}
      </span>)}</div>;
  };

  const showBlocked = rows.some(row => !!row.group.blocked_by_group_id);
  const showTags = rows.some(row => (row.group.effective_tags ?? []).length > 0);
  const columns: Column<TreeRow>[] = [
    { key: "name", label: t("dataflows.groupName"), className: "min-w-56 whitespace-normal", render: nameCell },
    { key: "application", label: t("dataflows.groupApplication"), className: "text-muted-foreground", render: row => applicationName(row.group.application_id) },
    { key: "status", label: t("dataflows.groupStatus"), className: "text-muted-foreground", render: row => statusLabel(row.group.status) },
    { key: "effective_status", label: t("dataflows.effectiveStatus"), render: row => statusLabel(row.group.effective_status) },
    ...(showBlocked ? [{ key: "blocked_by", label: t("dataflows.blockingAncestor", { defaultValue: "Blocked by" }), className: "text-muted-foreground", render: (row: TreeRow) => row.group.blocked_by_group_id ? groupName(row.group.blocked_by_group_id) : "—" }] : []),
    ...(showTags ? [{ key: "tags", label: t("inventory.resources.fields.tags"), render: (row: TreeRow) => tagsCell(row.group) }] : []),
    { key: "actions", label: t("actions"), excludeFromSettings: true, className: "text-right", render: row => renderActions(row.group) },
  ];
  const detailNames: CatalogDetailNames = { application: applicationName, group: groupName, tags: tagNames };

  return <div className="flex min-w-0 flex-col gap-4">
    <PageChrome title={t("dataflows.flowGroupsTitle")} description={t("dataflows.groupHint")} icon={Network}
      actions={can("CREATE", "INVENTORY") ? <Button asChild><Link to={GROUP_NEW_PATH}><Plus aria-hidden="true" className="size-4" />{t("dataflows.newGroup")}</Link></Button> : undefined} />
    <DataflowCatalogNav />
    <DataTable<TreeRow>
      data={rows}
      columns={columns}
      tableId="inventory-dataflow-groups-catalog"
      toolbar={<>
        <SearchInput ref={searchInput} {...searchField} placeholder={t("search")} />
        <FilterSelect compact label={t("dataflows.applicationFilter")} value={applicationFilter} onChange={value => changeParams({ application: value || null }, true)}
          emptyLabel={t("dataflows.allApplications")} options={availableApplications.map(app => ({ value: app.id, label: app.name }))} />
        <FilterSelect compact label={t("dataflows.groupParent")} value={parentFilter} onChange={value => changeParams({ parent: value || null }, true)}
          emptyLabel={t("dataflows.allGroups")} options={[
            { value: ROOT_PARENT, label: t("dataflows.rootGroups") },
            ...tree.map(({ group, depth }) => ({ value: group.id, label: `${"— ".repeat(depth)}${group.name}` })),
          ]} />
        {groups.isSuccess && <output className="text-xs tabular-nums text-muted-foreground">{t("items", { count: rows.length })}</output>}
      </>}
      loading={groups.isPending}
      error={groups.error}
      onRetry={() => groups.refetch()}
      emptyState={<CatalogEmptyState filtered={!!(query || applicationFilter || parentFilter)} emptyTitle={t("dataflows.flowGroupsEmpty")}
        onReset={() => { changeParams({ q: null, application: null, parent: null }, true); searchInput.current?.focus(); }} />}
      getRowKey={row => row.group.id}
      selectedRow={selectedRow}
    />
    {selectedId && !groups.isPending && !groups.isError && !selectedRow && <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <output>{t("dataflows.selectionUnavailable")}</output>
      <Button variant="ghost" size="sm" onClick={() => changeParams({ selected: null })}>{t("close")}</Button>
    </div>}

    <CatalogDetailSheet
      selection={selection}
      names={detailNames}
      editPath={selectedRow ? dataflowCatalogEditPath("groups", selectedRow.group.id) : null}
      canEdit={canUpdate}
      canDelete={canDelete}
      deletePending={remove.isPending}
      deleteErrorMessage={remove.isError ? (remove.error instanceof ApiError && remove.error.status === 409 ? t("dataflows.groupAppConflict") : inventoryErrorMessage(t, remove.error)) : null}
      onDelete={() => { if (selectedRow && canDelete) remove.mutate(selectedRow.group.id); }}
      onClose={() => { remove.reset(); changeParams({ selected: null }); }}
      onCloseAutoFocus={previewFocus.onCloseAutoFocus}
    />

    <ConfirmDeleteDialog open={!!target} onOpenChange={open => { if (!open && !remove.isPending) setTargetId(null); }}
      title={t("delete")} cancelLabel={t("cancel")} confirmLabel={t("delete")} cancelDisabled={remove.isPending}
      description={<>{target?.name}{remove.isError && <span role="alert" className="mt-2 block text-destructive">
        {remove.error instanceof ApiError && remove.error.status === 409 ? t("dataflows.groupAppConflict") : inventoryErrorMessage(t, remove.error)}
      </span>}</>}
      onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(); }}
      confirmProps={{ disabled: remove.isPending, onClick: event => { event.preventDefault(); if (target && canDelete) remove.mutate(target.id); } }} />
  </div>;
}
