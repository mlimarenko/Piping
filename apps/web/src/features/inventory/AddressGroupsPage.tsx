import { useRef } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { Plus, Server } from "lucide-react";
import { useApiMutation } from "@/shared/api/hooks";
import { ApiError } from "@/shared/api/client";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { Button } from "@/shared/ui-primitives/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/shared/ui-primitives/dropdown-menu";
import PageChrome from "@/shared/ui-shared/PageChrome";
import RowActions from "@/shared/ui-shared/RowActions";
import SearchInput from "@/shared/ui-shared/SearchInput";
import DataTable, { type Column } from "@/shared/ui-shared/DataTable";
import { CatalogNameButton } from "@/shared/ui-shared/CatalogNameButton";
import { useCollectionPreviewFocus } from "@/shared/ui-shared/useCollectionPreviewFocus";
import ConfirmDeleteDialog from "@/shared/ui-shared/ConfirmDeleteDialog";
import { useInventoryRowActionFocus } from "./useInventoryRowActionFocus";
import DataflowCatalogNav from "./DataflowCatalogNav";
import { DATAFLOW_CATALOG_ROUTES, dataflowCatalogEditPath } from "./dataflowCatalogRoutes";
import { useDataflowCatalogParams } from "./useDataflowCatalogParams";
import { useCatalogResourceName, useCatalogRows, useCatalogTagNames } from "./useCatalogRows";
import CatalogDetailSheet, { type CatalogDetailNames, type CatalogSelection } from "./CatalogDetailSheet";
import CatalogEmptyState from "@/shared/ui-shared/CatalogEmptyState";
import { inventoryErrorMessage } from "./inventoryErrors";
import { deleteAddressGroup, listAddressGroups } from "./dataflowCatalog-api";
import type { AddressGroup } from "./dataflowCatalog-api";

const ADDRESS_GROUP_NEW_PATH = `${DATAFLOW_CATALOG_ROUTES.addressGroups}/new`;

export default function AddressGroupsPage() {
  const { t } = useTranslation();
  const { can } = usePermissions();
  const qc = useQueryClient();
  const { params, search, searchField, changeParams } = useDataflowCatalogParams();
  const searchInput = useRef<HTMLInputElement>(null);
  const previewFocus = useCollectionPreviewFocus(searchInput);
  const selectedId = params.get("selected");
  const { triggerProps, restoreFocus } = useInventoryRowActionFocus();
  const { query: groups, items, target, setTargetId } = useCatalogRows(
    ["inventory", "catalog", "address-groups"], signal => listAddressGroups(undefined, signal));
  const ownerName = useCatalogResourceName("Owners");
  const tenantName = useCatalogResourceName("Tenants");
  const tagNames = useCatalogTagNames();

  const remove = useApiMutation({
    mutationFn: deleteAddressGroup,
    onSuccess: async () => {
      setTargetId(null);
      changeParams({ selected: null }, true);
      await qc.invalidateQueries({ queryKey: ["inventory", "catalog", "address-groups"] });
    },
  });
  const query = search.trim().toLocaleLowerCase();
  const rows = items
    .filter(group => [group.name, group.description ?? "", ownerName(group.owner_id) ?? "", tenantName(group.tenant_id) ?? ""]
      .some(value => value.toLocaleLowerCase().includes(query)))
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  const selected = items.find(group => group.id === selectedId) ?? null;
  const selection: CatalogSelection | null = selected ? { kind: "addressGroup", item: selected } : null;
  const canUpdate = can("UPDATE", "INVENTORY");
  const canDelete = can("DELETE", "INVENTORY");

  const renderActions = (group: AddressGroup) => canUpdate || canDelete ? <RowActions label={`${t("actions")}: ${group.name}`} {...triggerProps(group.id)}>
    {canUpdate && <DropdownMenuItem asChild><Link to={dataflowCatalogEditPath("addressGroups", group.id)}>{t("edit")}</Link></DropdownMenuItem>}
    {canDelete && <>
      {canUpdate && <DropdownMenuSeparator />}
      <DropdownMenuItem data-variant="destructive" disabled={remove.isPending} onSelect={() => { remove.reset(); setTargetId(group.id); }}>{t("delete")}</DropdownMenuItem>
    </>}
  </RowActions> : null;

  const nameCell = (group: AddressGroup) => <CatalogNameButton aria-haspopup="dialog" ref={group.id === selectedId ? previewFocus.capture : undefined}
    aria-label={t("dataflows.inspectRecord", { name: group.name, defaultValue: "Inspect {{name}}" })}
    onClick={() => { remove.reset(); changeParams({ selected: group.id }); }}>{group.name}</CatalogNameButton>;

  const showOwner = rows.some(group => !!group.owner_id);
  const showTenant = rows.some(group => !!group.tenant_id);
  const showTags = rows.some(group => (group.tags ?? []).length > 0);
  const columns: Column<AddressGroup>[] = [
    { key: "name", label: t("name"), className: "min-w-48 whitespace-normal", render: nameCell },
    { key: "members", label: t("dataflows.addressGroupMembers"), className: "tabular-nums", render: group => (group.members ?? []).length },
    { key: "description", label: t("description"), className: "max-w-96 whitespace-normal text-muted-foreground", render: group => group.description || "—" },
    ...(showOwner ? [{ key: "owner", label: t("inventory.resources.fields.owner"), className: "text-muted-foreground", render: (group: AddressGroup) => ownerName(group.owner_id) ?? "—" }] : []),
    ...(showTenant ? [{ key: "tenant", label: t("inventory.resources.fields.tenant"), className: "text-muted-foreground", render: (group: AddressGroup) => tenantName(group.tenant_id) ?? "—" }] : []),
    ...(showTags ? [{ key: "tags", label: t("inventory.resources.fields.tags"), render: (group: AddressGroup) => {
      const names = tagNames(group.tags);
      return names.length
        ? <div className="flex flex-wrap gap-1">{names.map((name, index) => <span key={`${name}:${index}`} className="rounded border border-border px-1.5 py-0.5 text-xs">{name}</span>)}</div>
        : <span className="text-muted-foreground">—</span>;
    } }] : []),
    { key: "actions", label: t("actions"), excludeFromSettings: true, className: "text-right", render: renderActions },
  ];
  const detailNames: CatalogDetailNames = { owner: ownerName, tenant: tenantName, tags: tagNames };

  return <div className="flex min-w-0 flex-col gap-4">
    <PageChrome title={t("dataflows.addressGroupsTitle")} description={t("dataflows.addressGroupHint")} icon={Server}
      actions={can("CREATE", "INVENTORY") ? <Button asChild><Link to={ADDRESS_GROUP_NEW_PATH}><Plus aria-hidden="true" className="size-4" />{t("dataflows.newAddressGroup")}</Link></Button> : undefined} />
    <DataflowCatalogNav />
    <DataTable<AddressGroup>
      data={rows}
      columns={columns}
      tableId="inventory-address-groups-catalog"
      toolbar={<>
        <SearchInput ref={searchInput} {...searchField} placeholder={t("search")} />
        {groups.isSuccess && <output className="text-xs tabular-nums text-muted-foreground">{t("items", { count: rows.length })}</output>}
      </>}
      loading={groups.isPending}
      error={groups.error}
      onRetry={() => groups.refetch()}
      emptyState={<CatalogEmptyState filtered={!!query} emptyTitle={t("dataflows.addressGroupsEmpty")}
        onReset={() => { changeParams({ q: null }, true); searchInput.current?.focus(); }} />}
      getRowKey={group => group.id}
      selectedRow={selected}
    />
    {selectedId && !groups.isPending && !groups.isError && !selected && <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <output>{t("dataflows.selectionUnavailable")}</output>
      <Button variant="ghost" size="sm" onClick={() => changeParams({ selected: null })}>{t("close")}</Button>
    </div>}

    <CatalogDetailSheet
      selection={selection}
      names={detailNames}
      editPath={selected ? dataflowCatalogEditPath("addressGroups", selected.id) : null}
      canEdit={canUpdate}
      canDelete={canDelete}
      deletePending={remove.isPending}
      deleteErrorMessage={remove.isError ? (remove.error instanceof ApiError && remove.error.status === 409 ? t("inventory.resources.deleteBlockedToast") : inventoryErrorMessage(t, remove.error)) : null}
      onDelete={() => { if (selected && canDelete) remove.mutate(selected.id); }}
      onClose={() => { remove.reset(); changeParams({ selected: null }); }}
      onCloseAutoFocus={previewFocus.onCloseAutoFocus}
    />

    <ConfirmDeleteDialog open={!!target} onOpenChange={open => { if (!open && !remove.isPending) setTargetId(null); }}
      title={t("delete")} cancelLabel={t("cancel")} confirmLabel={t("delete")} cancelDisabled={remove.isPending}
      description={<>{target?.name}{remove.isError && <span role="alert" className="mt-2 block text-destructive">
        {remove.error instanceof ApiError && remove.error.status === 409 ? t("inventory.resources.deleteBlockedToast") : inventoryErrorMessage(t, remove.error)}
      </span>}</>}
      onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(); }}
      confirmProps={{ disabled: remove.isPending, onClick: event => { event.preventDefault(); if (target && canDelete) remove.mutate(target.id); } }} />
  </div>;
}
