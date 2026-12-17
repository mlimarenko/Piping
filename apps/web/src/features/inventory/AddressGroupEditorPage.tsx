import { useState } from "react";
import { useNavigate, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Plus, Trash2 } from "lucide-react";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { useApiMutation } from "@/shared/api/hooks";
import { useDataflowEditorAccess, useDataflowEditorForm } from "./useDataflowEditorForm";
import DataflowEditorSuspended from "./DataflowEditorSuspended";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { Textarea } from "@/shared/ui-primitives/textarea";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import FormField, { FormFieldControl } from "@/shared/ui-shared/FormField";
import FormSection from "@/shared/ui-shared/FormSection";
import PageState from "@/shared/ui-shared/PageState";
import SubmissionAlert from "@/shared/ui-shared/SubmissionAlert";
import DataflowCatalogMetadataFields from "./DataflowCatalogMetadataFields";
import { customFieldDataRecord } from "./components/custom-fields/entityCustomFieldDraft";
import DataflowEndpointPicker from "./DataflowEndpointPicker";
import { DATAFLOW_CATALOG_ROUTES } from "./dataflowCatalogRoutes";
import { DATAFLOW_ENDPOINT_TYPES, dataflowEndpointError, dataflowEndpointInput, type EndpointError } from "./dataflowEndpoints";
import { inventoryErrorMessage } from "./inventoryErrors";
import { createAddressGroup, getAddressGroup, updateAddressGroup } from "./dataflowCatalog-api";
import type { AddressGroup, AddressGroupCreate } from "./dataflowCatalog-api";
import type { DataflowEndpoint } from "./dataflows-api";

const ADDRESS_GROUP_MEMBER_LIMIT = 64;
const ADDRESS_GROUP_MEMBER_TYPES = DATAFLOW_ENDPOINT_TYPES.filter(type => type !== "inventory.addressgroup" && type !== "all" && type !== "internet");

type AddressGroupDraft = {
  name: string;
  description: string;
  comments: string;
  owner_id: string | null;
  tenant_id: string | null;
  tags: string[];
  members: DataflowEndpoint[];
  custom_field_data: Record<string, unknown>;
};

const EMPTY_MEMBER: DataflowEndpoint = { object_type: "dcim.device", object_id: null, address_mode: "default", ipaddresses: [] };

const EMPTY: AddressGroupDraft = {
  name: "", description: "", comments: "", owner_id: null, tenant_id: null, tags: [], members: [EMPTY_MEMBER], custom_field_data: {},
};

function addressGroupDraft(group: AddressGroup): AddressGroupDraft {
  return {
    name: group.name ?? "",
    description: group.description ?? "",
    comments: group.comments ?? "",
    owner_id: group.owner_id ?? null,
    tenant_id: group.tenant_id ?? null,
    tags: group.tags ?? [],
    members: (group.members ?? []).map(dataflowEndpointInput),
    custom_field_data: customFieldDataRecord(group.custom_field_data),
  };
}

function AddressGroupForm({ group, retry }: Readonly<{ group?: AddressGroup; retry?: () => void }>) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { can } = usePermissions();
  const allowed = can(group ? "UPDATE" : "CREATE", "INVENTORY");
  const initial = group ? addressGroupDraft(group) : EMPTY;
  const [draft, setDraft] = useState<AddressGroupDraft>(initial);

  const memberError = (member: DataflowEndpoint): EndpointError | undefined => {
    if (member.object_type === "inventory.addressgroup") {
      return { field: "object_type", message: "dataflows.addressGroupNestedError" };
    }
    return dataflowEndpointError(member);
  };
  const setMember = (index: number, member: DataflowEndpoint) => {
    setDraft({ ...draft, members: draft.members.map((current, position) => position === index ? member : current) });
  };
  const addMember = () => {
    if (draft.members.length >= ADDRESS_GROUP_MEMBER_LIMIT) return;
    setDraft({ ...draft, members: [...draft.members, EMPTY_MEMBER] });
  };
  const removeMember = (index: number) => {
    if (draft.members.length <= 1) return;
    setDraft({ ...draft, members: draft.members.filter((_, position) => position !== index) });
  };
  const access = useDataflowEditorAccess("addressGroups");
  const { readable, navigation, onSaved } = access;
  const mutation = useApiMutation({
    mutationFn: (body: AddressGroupCreate) => group
      ? updateAddressGroup(group.id, body)
      : createAddressGroup(body),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["inventory", "catalog", "address-groups"] });
      await onSaved();
    },
  });
  const { form, trigger, showErrors, customDirty, customFieldProps } = useDataflowEditorForm(access, buildFields => {
    if (!allowed || mutation.isPending) return;
    const countInvalid = draft.members.length < 1 || draft.members.length > ADDRESS_GROUP_MEMBER_LIMIT;
    if (!draft.name.trim() || countInvalid || draft.members.some(memberError)) return false;
    const { custom_field_data, ...body } = draft;
    mutation.mutate({ ...body, name: draft.name.trim(), ...buildFields(custom_field_data) });
  });
  const dirty = (customDirty || JSON.stringify(draft) !== JSON.stringify(initial)) && !mutation.isSuccess;
  if (retry || !readable) return <DataflowEditorSuspended access={access} dirty={dirty} retry={retry} title={t("dataflows.addressGroupsTitle")} />;
  return <EntityEditorPage scope="routed" {...navigation}
    title={group ? t("dataflows.editAddressGroup", { name: group.name }) : t("dataflows.newAddressGroup")}
    description={t("dataflows.addressGroupHint")} dirty={dirty} dirtyMessage={t("editor.unsavedChanges")}
    saveFormId={allowed ? form.id : undefined} saveLabel={t(group ? "saveChanges" : "create")} cancelLabel={t("cancel")}
    saving={mutation.isPending}
    error={mutation.isError && <SubmissionAlert trigger={trigger}>{inventoryErrorMessage(t, mutation.error)}</SubmissionAlert>}>
    <form {...form} className="flex min-w-0 flex-col gap-4">
      <FormSection fieldGrid contentClassName="min-w-0 gap-4 @lg:grid-cols-2">
        <FormField label={t("name")} htmlFor="address-group-name" required error={showErrors && !draft.name.trim() && t("required")}>
          <FormFieldControl>
            <Input id="address-group-name" value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} disabled={!allowed || mutation.isPending} />
          </FormFieldControl>
        </FormField>
        <FormField label={t("description")} htmlFor="address-group-description">
          <Textarea id="address-group-description" value={draft.description} rows={2} onChange={event => setDraft({ ...draft, description: event.target.value })} disabled={!allowed || mutation.isPending} />
        </FormField>
        <FormField label={t("inventory.resources.fields.comments")} htmlFor="address-group-comments" className="@lg:col-span-2">
          <Textarea id="address-group-comments" value={draft.comments} rows={2} onChange={event => setDraft({ ...draft, comments: event.target.value })} disabled={!allowed || mutation.isPending} />
        </FormField>
      </FormSection>
      <FormSection title={t("dataflows.metadataSection")}>
        <DataflowCatalogMetadataFields draft={{ owner_id: draft.owner_id, tenant_id: draft.tenant_id, tags: draft.tags }}
          onChange={metadata => setDraft({ ...draft, owner_id: metadata.owner_id ?? null, tenant_id: metadata.tenant_id ?? null, tags: metadata.tags ?? [] })}
          disabled={!allowed || mutation.isPending}
          entityKind="inventory.addressgroup" entityId={group?.id}
          subject={{ content_type: "inventory.addressgroup" }} creating={!group}
          customFields={draft.custom_field_data} {...customFieldProps} />
      </FormSection>
      <FormSection title={t("dataflows.addressGroupMembers")} description={t("dataflows.memberLimit")}
        action={<Button type="button" variant="outline" size="sm" onClick={addMember} disabled={!allowed || mutation.isPending || draft.members.length >= ADDRESS_GROUP_MEMBER_LIMIT}>
          <Plus aria-hidden="true" className="size-4" />{t("dataflows.addMember")}
        </Button>}>
        <ul className="flex min-w-0 flex-col gap-4">
          {draft.members.map((member, index) => {
            const label = t("dataflows.addressGroupMember", { index: index + 1 });
            return <li key={index} className="flex min-w-0 flex-col gap-2 border-b border-border/60 pb-4 last:border-0 last:pb-0">
              <DataflowEndpointPicker label={label} value={member} onChange={next => setMember(index, next)} disabled={!allowed || mutation.isPending} allowedTypes={ADDRESS_GROUP_MEMBER_TYPES} error={showErrors ? memberError(member) : undefined} />
              <Button type="button" variant="ghost" size="sm" className="self-start text-destructive"
                aria-label={`${t("dataflows.removeEndpoint")}: ${label}`}
                onClick={() => removeMember(index)} disabled={!allowed || mutation.isPending || draft.members.length <= 1}>
                <Trash2 aria-hidden="true" className="size-4" />{t("dataflows.removeEndpoint")}
              </Button>
            </li>;
          })}
        </ul>
        <p className="mt-3 text-xs tabular-nums text-muted-foreground">{draft.members.length} / {ADDRESS_GROUP_MEMBER_LIMIT}</p>
      </FormSection>
    </form>
  </EntityEditorPage>;
}

export default function AddressGroupEditorPage() {
  const { t } = useTranslation();
  const { id } = useParams<{ id?: string }>();
  const navigate = useNavigate();
  const group = useQuery({
    queryKey: ["inventory", "catalog", "address-groups", id],
    queryFn: () => getAddressGroup(id as string),
    enabled: !!id,
  });
  const back = () => void navigate(DATAFLOW_CATALOG_ROUTES.addressGroups);
  if (id && !group.data) {
    return <EntityEditorPage scope="routed" title={t("dataflows.addressGroupsTitle")} onBack={back}
      backLabel={t("dataflows.addressGroupsTitle")} cancelLabel={t("cancel")}>
      {group.isPending ? <PageState kind="loading" title={t("loading")} />
        : <PageState kind="error" description={t("dataTable.errorDescription")}
          action={<Button variant="outline" onClick={() => void group.refetch()}>{t("retry")}</Button>} />}
    </EntityEditorPage>;
  }
  return <AddressGroupForm key={id ?? "new"} group={group.data} retry={group.isError ? () => void group.refetch() : undefined} />;
}
