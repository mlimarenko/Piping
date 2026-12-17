import { useState } from "react";
import { useNavigate, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { useDataflowEditorAccess, useDataflowEditorForm } from "./useDataflowEditorForm";
import DataflowEditorSuspended from "./DataflowEditorSuspended";
import { useApiMutation } from "@/shared/api/hooks";
import { ApiError } from "@/shared/api/client";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { Textarea } from "@/shared/ui-primitives/textarea";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import FormField, { FormFieldControl } from "@/shared/ui-shared/FormField";
import SubmissionAlert from "@/shared/ui-shared/SubmissionAlert";
import FormSelect from "@/shared/ui-shared/FormSelect";
import FormSection from "@/shared/ui-shared/FormSection";
import PageState from "@/shared/ui-shared/PageState";
import DataflowCatalogMetadataFields from "./DataflowCatalogMetadataFields";
import DataflowCatalogSelect from "./DataflowCatalogSelect";
import { customFieldDataRecord } from "./components/custom-fields/entityCustomFieldDraft";
import { DATAFLOW_CATALOG_ROUTES } from "./dataflowCatalogRoutes";
import { inventoryErrorMessage } from "./inventoryErrors";
import { useCatalogTagNames } from "./useCatalogRows";
import { createDataflowGroup, dataflowGroupDescendants, getDataflowGroup, listApplications, listDataflowGroups, updateDataflowGroup } from "./dataflowCatalog-api";
import type { DataflowGroup, DataflowGroupCreate } from "./dataflowCatalog-api";
import type { DataflowStatus } from "./dataflows-api";
import { FLOW_STATUSES } from "./dataflowVisualization";

type GroupDraft = {
  parent_id: string | null;
  application_id: string | null;
  name: string;
  status: DataflowStatus;
  description: string;
  comments: string;
  owner_id: string | null;
  tenant_id: string | null;
  tags: string[];
  custom_field_data: Record<string, unknown>;
};

const EMPTY: GroupDraft = {
  parent_id: null, application_id: null, name: "", status: "active", description: "", comments: "",
  owner_id: null, tenant_id: null, tags: [], custom_field_data: {},
};

function groupDraft(group: DataflowGroup): GroupDraft {
  return {
    parent_id: group.parent_id ?? null,
    application_id: group.application_id ?? null,
    name: group.name ?? "",
    status: group.status ?? "active",
    description: group.description ?? "",
    comments: group.comments ?? "",
    owner_id: group.owner_id ?? null,
    tenant_id: group.tenant_id ?? null,
    tags: group.tags ?? [],
    custom_field_data: customFieldDataRecord(group.custom_field_data),
  };
}

function GroupForm({ group, retry }: Readonly<{ group?: DataflowGroup; retry?: () => void }>) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { can } = usePermissions();
  const allowed = can(group ? "UPDATE" : "CREATE", "INVENTORY");
  const initial = group ? groupDraft(group) : EMPTY;
  const [draft, setDraft] = useState<GroupDraft>(initial);
  const access = useDataflowEditorAccess("groups");
  const { readable, accessError, navigation, onSaved } = access;
  const groups = useQuery({ queryKey: ["inventory", "catalog", "dataflow-groups"], queryFn: () => listDataflowGroups(), enabled: readable });
  const applications = useQuery({ queryKey: ["inventory", "catalog", "applications"], queryFn: () => listApplications(), enabled: readable });
  const tagNames = useCatalogTagNames();
  const currentGroups = groups.isSuccess ? groups.data : [];
  const currentApplications = applications.isSuccess ? applications.data : [];
  const descendants = group ? dataflowGroupDescendants(currentGroups, group.id) : new Set<string>();
  const parentOptions = currentGroups
    .filter(candidate => candidate.id !== group?.id && !descendants.has(candidate.id))
    .sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
  const applicationName = (id?: string | null) => id ? currentApplications.find(app => app.id === id)?.name ?? null : null;
  const siblingName = (id?: string | null) => id ? currentGroups.find(row => row.id === id)?.name ?? t("dataflows.unresolved") : null;

  const mutation = useApiMutation({
    mutationFn: (body: DataflowGroupCreate) => group
      ? updateDataflowGroup(group.id, body)
      : createDataflowGroup(body),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["inventory", "catalog", "dataflow-groups"] });
      await qc.invalidateQueries({ queryKey: ["inventory", "dataflows"] });
      await onSaved();
    },
  });
  const parent = draft.parent_id ? currentGroups.find(candidate => candidate.id === draft.parent_id) : undefined;
  const parentError = parent && descendants.has(parent.id) ? t("dataflows.cycleError")
    : parent && (parent.application_id ?? null) !== (draft.application_id ?? null) ? t("dataflows.applicationMismatch") : undefined;
  const { form, trigger, showErrors, customDirty, customFieldProps } = useDataflowEditorForm(access, buildFields => {
    if (!allowed || mutation.isPending) return;
    if (!draft.name.trim() || parentError) return false;
    const { custom_field_data, ...body } = draft;
    mutation.mutate({ ...body, name: draft.name.trim(), ...buildFields(custom_field_data) });
  });
  const dirty = (customDirty || JSON.stringify(draft) !== JSON.stringify(initial)) && !mutation.isSuccess;
  if (retry || accessError || (group && !readable)) return <DataflowEditorSuspended access={access} dirty={dirty} retry={retry} title={t("dataflows.flowGroupsTitle")} />;
  const writeError = mutation.isError
    ? (mutation.error instanceof ApiError && mutation.error.status === 409 ? t("dataflows.groupAppConflict") : inventoryErrorMessage(t, mutation.error))
    : null;
  return <EntityEditorPage scope="routed" {...navigation}
    title={group ? t("dataflows.editGroup", { name: group.name }) : t("dataflows.newGroup")}
    description={t("dataflows.groupHint")} dirty={dirty} dirtyMessage={t("editor.unsavedChanges")}
    saveFormId={allowed ? form.id : undefined} saveLabel={t(group ? "saveChanges" : "create")} cancelLabel={t("cancel")}
    saving={mutation.isPending} error={writeError && <SubmissionAlert trigger={trigger}>{writeError}</SubmissionAlert>}>
    <form {...form} className="flex min-w-0 flex-col gap-4">
      <FormSection fieldGrid contentClassName="min-w-0 gap-4 @lg:grid-cols-2">
        <FormField label={t("dataflows.groupName")} htmlFor="group-name" required error={showErrors && !draft.name.trim() && t("required")}>
          <FormFieldControl>
            <Input id="group-name" value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} disabled={!allowed || mutation.isPending} />
          </FormFieldControl>
        </FormField>
        {readable && <DataflowCatalogSelect id="group-application" label={t("dataflows.groupApplication")} value={draft.application_id ?? ""}
          catalogue={applications} emptyLabel={t("dataflows.noApplication")} disabled={!allowed || mutation.isPending}
          onValueChange={value => setDraft({ ...draft, application_id: value || null })}
          options={[...currentApplications].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
            .map(app => ({ value: app.id, label: app.name }))} />}
        {readable && <DataflowCatalogSelect id="group-parent" label={t("dataflows.groupParent")} value={draft.parent_id ?? ""} className="@lg:col-span-2"
          catalogue={groups} emptyLabel={t("dataflows.noGroup")} disabled={!allowed || mutation.isPending} error={showErrors ? parentError : undefined}
          onValueChange={value => setDraft({ ...draft, parent_id: value || null })}
          options={parentOptions.map(candidate => {
            const application = applicationName(candidate.application_id);
            return { value: candidate.id, label: application ? `${candidate.name} · ${application}` : candidate.name };
          })} />}
        <FormSelect<DataflowStatus> id="group-status" label={t("dataflows.groupStatus")} value={draft.status}
          disabled={!allowed || mutation.isPending} onValueChange={status => setDraft({ ...draft, status })}
          options={FLOW_STATUSES.map(value => ({ value, label: t(`dataflows.statuses.${value}`) }))} />
        <FormField label={t("description")} htmlFor="group-description">
          <Textarea id="group-description" value={draft.description} rows={2} onChange={event => setDraft({ ...draft, description: event.target.value })} disabled={!allowed || mutation.isPending} />
        </FormField>
        <FormField label={t("inventory.resources.fields.comments")} htmlFor="group-comments" className="@lg:col-span-2">
          <Textarea id="group-comments" value={draft.comments} rows={2} onChange={event => setDraft({ ...draft, comments: event.target.value })} disabled={!allowed || mutation.isPending} />
        </FormField>
      </FormSection>
      {readable && <FormSection title={t("dataflows.metadataSection")}>
        <DataflowCatalogMetadataFields draft={{ owner_id: draft.owner_id, tenant_id: draft.tenant_id, tags: draft.tags }}
          onChange={metadata => setDraft({ ...draft, owner_id: metadata.owner_id ?? null, tenant_id: metadata.tenant_id ?? null, tags: metadata.tags ?? [] })}
          disabled={!allowed || mutation.isPending}
          entityKind="inventory.dataflowgroup" entityId={group?.id}
          subject={{ content_type: "inventory.dataflowgroup" }} creating={!group}
          customFields={draft.custom_field_data} {...customFieldProps} />
      </FormSection>}
      {readable && group && <FormSection title={t("dataflows.effectiveStatus")} description={t("dataflows.groupHint")}>
        <dl role="group" aria-label={t("dataflows.effectiveStatus")} className="grid min-w-0 gap-3 text-sm @lg:grid-cols-2">
          <div className="flex flex-col gap-1"><dt className="text-xs text-muted-foreground">{t("dataflows.effectiveStatus")}</dt>
            <dd className="font-medium">{t(`dataflows.statuses.${group.effective_status}`)}</dd></div>
          <div className="flex flex-col gap-1"><dt className="text-xs text-muted-foreground">{t("dataflows.blockingAncestor", { defaultValue: "Blocked by" })}</dt>
            <dd className="font-medium">{group.blocked_by_group_id ? siblingName(group.blocked_by_group_id) : "—"}</dd></div>
          <div className="flex min-w-0 flex-col gap-1 @lg:col-span-2"><dt className="text-xs text-muted-foreground">{t("dataflows.inheritedTags")}</dt>
            <dd className="flex flex-wrap gap-1">{tagNames(group.inherited_tags).length
              ? tagNames(group.inherited_tags).map(name => <span key={name} className="rounded border border-border px-1.5 py-0.5 text-xs">{name}</span>)
              : <span className="text-muted-foreground">{t("dataflows.noTags")}</span>}</dd></div>
        </dl>
      </FormSection>}
    </form>
  </EntityEditorPage>;
}

export default function DataflowGroupEditorPage() {
  const { t } = useTranslation();
  const { id } = useParams<{ id?: string }>();
  const navigate = useNavigate();
  const group = useQuery({
    queryKey: ["inventory", "catalog", "dataflow-groups", id],
    queryFn: () => getDataflowGroup(id as string),
    enabled: !!id,
  });
  const back = () => void navigate(DATAFLOW_CATALOG_ROUTES.groups);
  if (id && !group.data) {
    return <EntityEditorPage scope="routed" title={t("dataflows.flowGroupsTitle")} onBack={back}
      backLabel={t("dataflows.flowGroupsTitle")} cancelLabel={t("cancel")}>
      {group.isPending ? <PageState kind="loading" title={t("loading")} />
        : <PageState kind="error" description={t("dataTable.errorDescription")}
          action={<Button variant="outline" onClick={() => void group.refetch()}>{t("retry")}</Button>} />}
    </EntityEditorPage>;
  }
  return <GroupForm key={id ?? "new"} group={group.data} retry={group.isError ? () => void group.refetch() : undefined} />;
}
