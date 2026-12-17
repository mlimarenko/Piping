import { useRef, useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useQueryClient, type UseQueryResult } from "@tanstack/react-query";
import { Boxes, Plus } from "lucide-react";
import { useApiMutation } from "@/shared/api/hooks";
import { ApiError } from "@/shared/api/client";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { Textarea } from "@/shared/ui-primitives/textarea";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/shared/ui-primitives/dropdown-menu";
import { Badge } from "@/shared/ui-primitives/badge";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogFooter } from "@/shared/ui-primitives/dialog";
import PageChrome from "@/shared/ui-shared/PageChrome";
import PageState from "@/shared/ui-shared/PageState";
import RowActions from "@/shared/ui-shared/RowActions";
import SearchInput from "@/shared/ui-shared/SearchInput";
import SurfaceCard, { SurfaceCardContent, SurfaceCardHeader } from "@/shared/ui-shared/SurfaceCard";
import ConfirmDeleteDialog from "@/shared/ui-shared/ConfirmDeleteDialog";
import FormField from "@/shared/ui-shared/FormField";
import DataTable, { type Column } from "@/shared/ui-shared/DataTable";
import { CatalogNameButton } from "@/shared/ui-shared/CatalogNameButton";
import { useCollectionPreviewFocus } from "@/shared/ui-shared/useCollectionPreviewFocus";
import { useInventoryRowActionFocus } from "./useInventoryRowActionFocus";
import DataflowCatalogNav from "./DataflowCatalogNav";
import { DATAFLOW_CATALOG_ROUTES, dataflowCatalogEditPath } from "./dataflowCatalogRoutes";
import { useDataflowCatalogParams } from "./useDataflowCatalogParams";
import { useCatalogResourceName, useCatalogRows, useCatalogTagNames } from "./useCatalogRows";
import CatalogDetailSheet, { type CatalogDetailNames, type CatalogSelection } from "./CatalogDetailSheet";
import CatalogEmptyState from "@/shared/ui-shared/CatalogEmptyState";
import { inventoryErrorMessage } from "./inventoryErrors";
import { ResourceRelation } from "./DataflowCatalogMetadataFields";
import CatalogRetry from "./CatalogRetry";
import {
  createApplicationRole,
  deleteApplication,
  deleteApplicationRole,
  listApplicationRoles,
  listApplications,
  updateApplicationRole,
} from "./dataflowCatalog-api";
import type { Application, ApplicationRole } from "./dataflowCatalog-api";

const APPLICATIONS_NEW_PATH = `${DATAFLOW_CATALOG_ROUTES.applications}/new`;

type RoleFormState = {
  id?: string;
  name: string;
  description: string;
  comments: string;
  owner_id: string | null;
};

const EMPTY_ROLE: RoleFormState = { name: "", description: "", comments: "", owner_id: null };

function roleForm(role: ApplicationRole): RoleFormState {
  return {
    id: role.id,
    name: role.name ?? "",
    description: role.description ?? "",
    comments: role.comments ?? "",
    owner_id: role.owner_id ?? null,
  };
}

type Translate = (key: string, opts?: Record<string, unknown>) => string;

/** A role write is blocked while applications still reference it. */
function roleErrorMessage(t: Translate, error: unknown): string {
  return error instanceof ApiError && error.status === 409 ? t("dataflows.roleInUse") : inventoryErrorMessage(t, error);
}

function applicationErrorMessage(t: Translate, error: unknown): string {
  return error instanceof ApiError && error.status === 409 ? t("inventory.resources.deleteBlockedToast") : inventoryErrorMessage(t, error);
}

function RoleDialog({ draft, roles, onDraft, onClose, restoreFocus }: Readonly<{
  draft: RoleFormState;
  roles: UseQueryResult<ApplicationRole[]>;
  onDraft: (draft: RoleFormState) => void;
  onClose: () => void;
  restoreFocus: () => void;
}>) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const [nameError, setNameError] = useState<string | null>(null);
  const unavailable = !!draft.id && (!roles.isSuccess || !roles.data.some(role => role.id === draft.id));
  const save = useApiMutation({
    mutationFn: (body: RoleFormState) => body.id
      ? updateApplicationRole(body.id, { name: body.name, description: body.description, comments: body.comments, owner_id: body.owner_id })
      : createApplicationRole({ name: body.name, description: body.description, comments: body.comments, owner_id: body.owner_id }),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["inventory", "catalog", "application-roles"] });
      await qc.invalidateQueries({ queryKey: ["inventory", "catalog", "applications"] });
      setNameError(null);
      save.reset();
      onClose();
    },
  });
  const submit = () => {
    if (save.isPending || unavailable) return;
    if (!draft.name.trim()) { setNameError(t("required")); return; }
    setNameError(null);
    save.mutate({ ...draft, name: draft.name.trim() });
  };
  return <Dialog open onOpenChange={open => { if (!open && !save.isPending) { save.reset(); onClose(); } }}>
    <DialogContent className="sm:max-w-lg" closeDisabled={save.isPending} onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(); }}>
      <DialogHeader>
        <DialogTitle>{draft.id ? t("dataflows.editRole", { name: draft.name }) : t("dataflows.newRole")}</DialogTitle>
      </DialogHeader>
      <form className="flex min-w-0 flex-col gap-4" noValidate onSubmit={event => { event.preventDefault(); submit(); }}>
        {unavailable && <p role="alert" className="text-sm text-status-negative">
          {t(roles.isError ? "dataTable.errorDescription" : "dataflows.selectionUnavailable")}
        </p>}
        {draft.id && <CatalogRetry catalogue={roles} controlId="role-name" />}
        <FormField label={t("dataflows.roleName")} htmlFor="role-name" required error={nameError}>
          <Input id="role-name" value={draft.name} onChange={event => onDraft({ ...draft, name: event.target.value })} disabled={save.isPending} />
        </FormField>
        <FormField label={t("dataflows.roleDescription")} htmlFor="role-description">
          <Textarea id="role-description" value={draft.description} rows={2} onChange={event => onDraft({ ...draft, description: event.target.value })} disabled={save.isPending} />
        </FormField>
        <FormField label={t("inventory.resources.fields.comments")} htmlFor="role-comments">
          <Textarea id="role-comments" value={draft.comments} rows={2} onChange={event => onDraft({ ...draft, comments: event.target.value })} disabled={save.isPending} />
        </FormField>
        <ResourceRelation entity="Owners" label={t("inventory.resources.fields.owner")}
          value={draft.owner_id} onChange={owner_id => onDraft({ ...draft, owner_id })} disabled={save.isPending} />
        {save.isError && <p role="alert" className="text-sm text-destructive">{roleErrorMessage(t, save.error)}</p>}
        <DialogFooter>
          <Button type="button" variant="outline" onClick={onClose} disabled={save.isPending}>{t("cancel")}</Button>
          <Button type="submit" disabled={save.isPending || unavailable}>{t(draft.id ? "saveChanges" : "create")}</Button>
        </DialogFooter>
      </form>
    </DialogContent>
  </Dialog>;
}

export default function ApplicationsPage() {
  const { t } = useTranslation();
  const { can } = usePermissions();
  const qc = useQueryClient();
  const { params, search, searchField, changeParams } = useDataflowCatalogParams();
  const searchInput = useRef<HTMLInputElement>(null);
  const previewFocus = useCollectionPreviewFocus(searchInput);
  const selectedId = params.get("selected");
  const { triggerProps, restoreFocus } = useInventoryRowActionFocus();
  const roleActions = useInventoryRowActionFocus();
  const newRole = useRef<HTMLButtonElement>(null);
  const [roleDraft, setRoleDraft] = useState<RoleFormState | null>(null);

  const { query: applications, items, target, setTargetId } = useCatalogRows(
    ["inventory", "catalog", "applications"], signal => listApplications(undefined, signal));
  const { query: roles, items: roleItems, target: roleTarget, setTargetId: setRoleTargetId } = useCatalogRows(
    ["inventory", "catalog", "application-roles"], signal => listApplicationRoles(undefined, signal));
  const ownerName = useCatalogResourceName("Owners");
  const tenantName = useCatalogResourceName("Tenants");
  const tagNames = useCatalogTagNames();

  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["inventory", "catalog", "applications"] });
    await qc.invalidateQueries({ queryKey: ["inventory", "catalog", "application-roles"] });
  };
  const remove = useApiMutation({
    mutationFn: deleteApplication,
    onSuccess: async () => { setTargetId(null); changeParams({ selected: null }, true); await refresh(); },
  });
  const removeRole = useApiMutation({
    mutationFn: deleteApplicationRole,
    onSuccess: async () => { setRoleTargetId(null); await refresh(); },
  });

  const roleName = (id?: string | null) => id ? roleItems.find(role => role.id === id)?.name ?? t("dataflows.unresolved") : t("dataflows.noRole");
  const query = search.trim().toLocaleLowerCase();
  const rows = items
    .filter(app => [app.name, app.description ?? "", roleName(app.role_id), ownerName(app.owner_id) ?? "", tenantName(app.tenant_id) ?? ""]
      .some(value => value.toLocaleLowerCase().includes(query)))
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  const selected = items.find(app => app.id === selectedId) ?? null;
  const selection: CatalogSelection | null = selected ? { kind: "application", item: selected } : null;
  const canUpdate = can("UPDATE", "INVENTORY");
  const canDelete = can("DELETE", "INVENTORY");

  const renderActions = (app: Application) => canUpdate || canDelete ? <RowActions label={`${t("actions")}: ${app.name}`} {...triggerProps(app.id)}>
    {canUpdate && <DropdownMenuItem asChild><Link to={dataflowCatalogEditPath("applications", app.id)}>{t("edit")}</Link></DropdownMenuItem>}
    {canDelete && <>
      {canUpdate && <DropdownMenuSeparator />}
      <DropdownMenuItem data-variant="destructive" disabled={remove.isPending} onSelect={() => { remove.reset(); setTargetId(app.id); }}>{t("delete")}</DropdownMenuItem>
    </>}
  </RowActions> : null;

  const nameCell = (app: Application) => <CatalogNameButton aria-haspopup="dialog" ref={app.id === selectedId ? previewFocus.capture : undefined}
    aria-label={t("dataflows.inspectRecord", { name: app.name, defaultValue: "Inspect {{name}}" })}
    onClick={() => { remove.reset(); changeParams({ selected: app.id }); }}>{app.name}</CatalogNameButton>;

  const showOwner = rows.some(app => !!app.owner_id);
  const showTenant = rows.some(app => !!app.tenant_id);
  const showTags = rows.some(app => (app.tags ?? []).length > 0);
  const columns: Column<Application>[] = [
    { key: "name", label: t("name"), className: "min-w-48 whitespace-normal", render: nameCell },
    { key: "role", label: t("dataflows.applicationRole"), render: app => app.role_id ? roleName(app.role_id) : t("dataflows.noRole") },
    { key: "description", label: t("description"), className: "max-w-80 whitespace-normal text-muted-foreground", render: app => app.description || "—" },
    ...(showOwner ? [{ key: "owner", label: t("inventory.resources.fields.owner"), className: "text-muted-foreground", render: (app: Application) => ownerName(app.owner_id) ?? "—" }] : []),
    ...(showTenant ? [{ key: "tenant", label: t("inventory.resources.fields.tenant"), className: "text-muted-foreground", render: (app: Application) => tenantName(app.tenant_id) ?? "—" }] : []),
    ...(showTags ? [{ key: "tags", label: t("inventory.resources.fields.tags"), render: (app: Application) => {
      const names = tagNames(app.tags);
      return names.length
        ? <div className="flex flex-wrap gap-1">{names.map((name, index) => <Badge key={`${name}:${index}`} variant="secondary">{name}</Badge>)}</div>
        : <span className="text-muted-foreground">—</span>;
    } }] : []),
    { key: "actions", label: t("actions"), excludeFromSettings: true, className: "text-right", render: renderActions },
  ];

  const detailNames: CatalogDetailNames = { role: roleName, owner: ownerName, tenant: tenantName, tags: tagNames };

  return <div className="flex min-w-0 flex-col gap-4">
    <PageChrome title={t("dataflows.applicationsTitle")} description={t("dataflows.applicationHint")} icon={Boxes}
      actions={can("CREATE", "INVENTORY") ? <Button asChild><Link to={APPLICATIONS_NEW_PATH}><Plus aria-hidden="true" className="size-4" />{t("dataflows.newApplication")}</Link></Button> : undefined} />
    <DataflowCatalogNav />
    <DataTable<Application>
      data={rows}
      columns={columns}
      tableId="inventory-applications-catalog"
      toolbar={<>
        <SearchInput ref={searchInput} {...searchField} placeholder={t("search")} />
        {applications.isSuccess && <output className="text-xs tabular-nums text-muted-foreground">{t("items", { count: rows.length })}</output>}
      </>}
      loading={applications.isPending}
      error={applications.error}
      onRetry={() => applications.refetch()}
      emptyState={<CatalogEmptyState filtered={!!query} emptyTitle={t("dataflows.applicationsEmpty")}
        onReset={() => { changeParams({ q: null }, true); searchInput.current?.focus(); }} />}
      getRowKey={app => app.id}
      selectedRow={selected}
    />
    {selectedId && !applications.isPending && !applications.isError && !selected && <div className="flex items-center gap-2 text-sm text-muted-foreground">
      <output>{t("dataflows.selectionUnavailable")}</output>
      <Button variant="ghost" size="sm" onClick={() => changeParams({ selected: null })}>{t("close")}</Button>
    </div>}

    <SurfaceCard role="region" aria-label={t("dataflows.applicationRoles")}>
      <SurfaceCardHeader title={t("dataflows.applicationRoles")} description={t("dataflows.applicationHint")}
        actions={can("CREATE", "INVENTORY") ? <Button ref={newRole} type="button" variant="outline" onClick={() => setRoleDraft(EMPTY_ROLE)}><Plus aria-hidden="true" className="size-4" />{t("dataflows.newRole")}</Button> : undefined} />
      <SurfaceCardContent>
        {roles.isPending ? <PageState kind="loading" title={t("loading")} />
          : roles.isError ? <PageState kind="error" description={t("dataTable.errorDescription")}
            action={<Button variant="outline" onClick={() => void roles.refetch()}>{t("retry")}</Button>} />
          : !roleItems.length ? <p className="text-sm text-muted-foreground">{t("dataflows.rolesEmpty")}</p>
          : <ul className="flex flex-col divide-y divide-border">
            {[...roleItems].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)).map(role => <li key={role.id} className="flex items-start justify-between gap-3 py-3 first:pt-0 last:pb-0">
              <div className="min-w-0 [overflow-wrap:anywhere]">
                <p className="font-medium">{role.name}</p>
                {role.description && <p className="text-sm text-muted-foreground">{role.description}</p>}
                {role.comments && <p className="text-xs text-muted-foreground">{role.comments}</p>}
              </div>
              {(canUpdate || canDelete) && <RowActions label={`${t("actions")}: ${role.name}`} {...roleActions.triggerProps(role.id)}>
                {canUpdate && <DropdownMenuItem onSelect={() => setRoleDraft(roleForm(role))}>{t("edit")}</DropdownMenuItem>}
                {canUpdate && canDelete && <DropdownMenuSeparator />}
                {canDelete && <DropdownMenuItem data-variant="destructive" onSelect={() => { removeRole.reset(); setRoleTargetId(role.id); }}>{t("delete")}</DropdownMenuItem>}
              </RowActions>}
            </li>)}
          </ul>}
      </SurfaceCardContent>
    </SurfaceCard>

    <CatalogDetailSheet
      selection={selection}
      names={detailNames}
      editPath={selected ? dataflowCatalogEditPath("applications", selected.id) : null}
      canEdit={canUpdate}
      canDelete={canDelete}
      deletePending={remove.isPending}
      deleteErrorMessage={remove.isError ? applicationErrorMessage(t, remove.error) : null}
      onDelete={() => { if (selected && canDelete) remove.mutate(selected.id); }}
      onClose={() => { remove.reset(); changeParams({ selected: null }); }}
      onCloseAutoFocus={previewFocus.onCloseAutoFocus}
    />

    <ConfirmDeleteDialog open={!!target} onOpenChange={open => { if (!open && !remove.isPending) setTargetId(null); }}
      title={t("delete")} description={<>{target?.name}{remove.isError && <span role="alert" className="mt-2 block text-destructive">{applicationErrorMessage(t, remove.error)}</span>}</>}
      cancelLabel={t("cancel")} confirmLabel={t("delete")} cancelDisabled={remove.isPending}
      onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(); }}
      confirmProps={{ disabled: remove.isPending, onClick: event => { event.preventDefault(); if (target && canDelete) remove.mutate(target.id); } }} />

    {roleDraft && <RoleDialog draft={roleDraft} roles={roles} onDraft={setRoleDraft} onClose={() => setRoleDraft(null)}
      restoreFocus={roleDraft.id ? roleActions.restoreFocus : () => newRole.current?.focus()} />}

    <ConfirmDeleteDialog open={!!roleTarget} onOpenChange={open => { if (!open && !removeRole.isPending) setRoleTargetId(null); }}
      title={t("delete")} description={<>{roleTarget?.name}{removeRole.isError && <span role="alert" className="mt-2 block text-destructive">{roleErrorMessage(t, removeRole.error)}</span>}</>}
      cancelLabel={t("cancel")} confirmLabel={t("delete")} cancelDisabled={removeRole.isPending}
      onCloseAutoFocus={event => { event.preventDefault(); roleActions.restoreFocus(); }}
      confirmProps={{ disabled: removeRole.isPending, onClick: event => { event.preventDefault(); if (roleTarget && canDelete) removeRole.mutate(roleTarget.id); } }} />
  </div>;
}
