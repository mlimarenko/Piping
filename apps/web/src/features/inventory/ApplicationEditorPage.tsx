import { useState } from "react";
import { useNavigate, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { useDataflowEditorAccess, useDataflowEditorForm } from "./useDataflowEditorForm";
import DataflowEditorSuspended from "./DataflowEditorSuspended";
import { useApiMutation } from "@/shared/api/hooks";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { Textarea } from "@/shared/ui-primitives/textarea";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import FormField, { FormFieldControl } from "@/shared/ui-shared/FormField";
import SubmissionAlert from "@/shared/ui-shared/SubmissionAlert";
import DataflowCatalogSelect from "./DataflowCatalogSelect";
import FormSection from "@/shared/ui-shared/FormSection";
import PageState from "@/shared/ui-shared/PageState";
import DataflowCatalogMetadataFields from "./DataflowCatalogMetadataFields";
import { customFieldDataRecord } from "./components/custom-fields/entityCustomFieldDraft";
import { DATAFLOW_CATALOG_ROUTES } from "./dataflowCatalogRoutes";
import { inventoryErrorMessage } from "./inventoryErrors";
import { createApplication, getApplication, listApplicationRoles, updateApplication } from "./dataflowCatalog-api";
import type { Application, ApplicationCreate } from "./dataflowCatalog-api";

type ApplicationDraft = {
  name: string;
  role_id: string | null;
  description: string;
  comments: string;
  owner_id: string | null;
  tenant_id: string | null;
  tags: string[];
  custom_field_data: Record<string, unknown>;
};

const EMPTY: ApplicationDraft = { name: "", role_id: null, description: "", comments: "", owner_id: null, tenant_id: null, tags: [], custom_field_data: {} };

function applicationDraft(app: Application): ApplicationDraft {
  return {
    name: app.name ?? "",
    role_id: app.role_id ?? null,
    description: app.description ?? "",
    comments: app.comments ?? "",
    owner_id: app.owner_id ?? null,
    tenant_id: app.tenant_id ?? null,
    tags: app.tags ?? [],
    custom_field_data: customFieldDataRecord(app.custom_field_data),
  };
}

function ApplicationForm({ application, retry }: Readonly<{ application?: Application; retry?: () => void }>) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { can } = usePermissions();
  const allowed = can(application ? "UPDATE" : "CREATE", "INVENTORY");
  const initial = application ? applicationDraft(application) : EMPTY;
  const [draft, setDraft] = useState<ApplicationDraft>(initial);
  const access = useDataflowEditorAccess("applications");
  const { readable, accessError, navigation, onSaved } = access;
  const roles = useQuery({ queryKey: ["inventory", "catalog", "application-roles"], queryFn: () => listApplicationRoles(), enabled: readable });
  const mutation = useApiMutation({
    mutationFn: (body: ApplicationCreate) => application
      ? updateApplication(application.id, body)
      : createApplication(body),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["inventory", "catalog", "applications"] });
      await onSaved();
    },
  });
  const { form, trigger, showErrors, customDirty, customFieldProps } = useDataflowEditorForm(access, buildFields => {
    if (!allowed || mutation.isPending) return;
    if (!draft.name.trim()) return false;
    const { custom_field_data, ...body } = draft;
    mutation.mutate({ ...body, name: draft.name.trim(), ...buildFields(custom_field_data) });
  });
  const dirty = (customDirty || JSON.stringify(draft) !== JSON.stringify(initial)) && !mutation.isSuccess;
  if (retry || accessError || (application && !readable)) return <DataflowEditorSuspended access={access} dirty={dirty} retry={retry} title={t("dataflows.applicationsTitle")} />;
  return <EntityEditorPage scope="routed" {...navigation}
    title={application ? t("dataflows.editApplication", { name: application.name }) : t("dataflows.newApplication")}
    description={t("dataflows.applicationHint")} dirty={dirty} dirtyMessage={t("editor.unsavedChanges")}
    saveFormId={allowed ? form.id : undefined} saveLabel={t(application ? "saveChanges" : "create")} cancelLabel={t("cancel")}
    saving={mutation.isPending}
    error={mutation.isError && <SubmissionAlert trigger={trigger}>{inventoryErrorMessage(t, mutation.error)}</SubmissionAlert>}>
    <form {...form} className="flex min-w-0 flex-col gap-4">
      <FormSection fieldGrid contentClassName="min-w-0 gap-4 @lg:grid-cols-2">
        <FormField label={t("dataflows.applicationName")} htmlFor="application-name" required error={showErrors && !draft.name.trim() && t("required")}>
          <FormFieldControl>
            <Input id="application-name" value={draft.name} onChange={event => setDraft({ ...draft, name: event.target.value })} disabled={!allowed || mutation.isPending} />
          </FormFieldControl>
        </FormField>
        {readable && <DataflowCatalogSelect id="application-role" label={t("dataflows.applicationRole")} value={draft.role_id ?? ""}
          catalogue={roles} emptyLabel={t("dataflows.noRole")} disabled={!allowed || mutation.isPending}
          onValueChange={value => setDraft({ ...draft, role_id: value || null })}
          options={[...(roles.data ?? [])].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id))
            .map(role => ({ value: role.id, label: role.name }))} />}
        <FormField label={t("description")} htmlFor="application-description" className="@lg:col-span-2">
          <Textarea id="application-description" value={draft.description} rows={2} onChange={event => setDraft({ ...draft, description: event.target.value })} disabled={!allowed || mutation.isPending} />
        </FormField>
        <FormField label={t("inventory.resources.fields.comments")} htmlFor="application-comments" className="@lg:col-span-2">
          <Textarea id="application-comments" value={draft.comments} rows={2} onChange={event => setDraft({ ...draft, comments: event.target.value })} disabled={!allowed || mutation.isPending} />
        </FormField>
      </FormSection>
      {readable && <FormSection title={t("dataflows.metadataSection")}>
        <DataflowCatalogMetadataFields draft={{ owner_id: draft.owner_id, tenant_id: draft.tenant_id, tags: draft.tags }}
          onChange={metadata => setDraft({ ...draft, owner_id: metadata.owner_id ?? null, tenant_id: metadata.tenant_id ?? null, tags: metadata.tags ?? [] })}
          disabled={!allowed || mutation.isPending}
          entityKind="inventory.application" entityId={application?.id}
          subject={{ content_type: "inventory.application" }} creating={!application}
          customFields={draft.custom_field_data} {...customFieldProps} />
      </FormSection>}
    </form>
  </EntityEditorPage>;
}

export default function ApplicationEditorPage() {
  const { t } = useTranslation();
  const { id } = useParams<{ id?: string }>();
  const navigate = useNavigate();
  const application = useQuery({
    queryKey: ["inventory", "catalog", "applications", id],
    queryFn: () => getApplication(id as string),
    enabled: !!id,
  });
  const back = () => void navigate(DATAFLOW_CATALOG_ROUTES.applications);
  if (id && !application.data) {
    return <EntityEditorPage scope="routed" title={t("dataflows.applicationsTitle")} onBack={back}
      backLabel={t("dataflows.applicationsTitle")} cancelLabel={t("cancel")}>
      {application.isPending ? <PageState kind="loading" title={t("loading")} />
        : <PageState kind="error" description={t("dataTable.errorDescription")}
          action={<Button variant="outline" onClick={() => void application.refetch()}>{t("retry")}</Button>} />}
    </EntityEditorPage>;
  }
  return <ApplicationForm key={id ?? "new"} application={application.data} retry={application.isError ? () => void application.refetch() : undefined} />;
}
