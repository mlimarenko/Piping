import { useState } from "react";
import { useNavigate, useParams, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useApiMutation } from "@/shared/api/hooks";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { useDataflowEditorAccess, useDataflowEditorForm } from "./useDataflowEditorForm";
import DataflowEditorSuspended from "./DataflowEditorSuspended";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import PageState from "@/shared/ui-shared/PageState";
import SubmissionAlert from "@/shared/ui-shared/SubmissionAlert";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { Textarea } from "@/shared/ui-primitives/textarea";
import { Checkbox } from "@/shared/ui-primitives/checkbox";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/shared/ui-primitives/select";
import FormSection from "@/shared/ui-shared/FormSection";
import FormField, { FormFieldControl } from "@/shared/ui-shared/FormField";
import DataflowCatalogSelect from "./DataflowCatalogSelect";
import DataflowEndpointListEditor, { DATAFLOW_SIDE_LIMIT } from "./DataflowEndpointListEditor";
import DataflowCatalogMetadataFields from "./DataflowCatalogMetadataFields";
import { customFieldDataRecord } from "./components/custom-fields/entityCustomFieldDraft";
import { createDataflow, getDataflow, updateDataflow } from "./dataflows-api";
import type { Dataflow, DataflowCreate, DataflowEndpoint, DataflowTransport } from "./dataflows-api";
import { listApplications, listDataflowGroups } from "./dataflowCatalog-api";
import { dataflowEndpointError, dataflowEndpointInput } from "./dataflowEndpoints";
import { parseDataflowIcmpTypes, parseDataflowPorts } from "./dataflowPorts";

const TRANSPORTS: DataflowTransport[] = ["any", "tcp", "udp", "tcp_udp", "sctp", "icmp", "icmpv6"];
type ValueMode = "any" | "selected";

function defaultEndpoint(): DataflowEndpoint {
  return { object_type: "dcim.device", object_id: null, address_mode: "default", ipaddresses: [] };
}

function blankDraft(): DataflowCreate {
  return {
    name: "", description: "", comments: "", status: "draft", transport: "any",
    destination_ports: null, source_ports: null, icmp_types: null, allow_cross_vrf: false,
    application_id: null, group_id: null, owner_id: null, tenant_id: null, tags: [], custom_field_data: {},
    sources: [defaultEndpoint()], destinations: [defaultEndpoint()],
  };
}

function transportLabel(t: ReturnType<typeof useTranslation>["t"], transport: DataflowTransport): string {
  if (transport === "any") return t("dataflows.anyTransport");
  if (transport === "tcp_udp") return t("dataflows.transportTcpUdp");
  if (transport === "icmp") return t("dataflows.transportIcmp");
  if (transport === "icmpv6") return t("dataflows.transportIcmpv6");
  return transport.toUpperCase();
}

function ValueInput({ label, mode, onMode, value, onValue, icmp = false, invalid, disabled }: Readonly<{
  label: string; mode: ValueMode; onMode: (mode: ValueMode) => void; value: string; onValue: (value: string) => void;
  icmp?: boolean; invalid: boolean; disabled: boolean;
}>) {
  const { t } = useTranslation();
  return <FormField label={label} help={mode === "selected" && t(icmp ? "dataflows.icmpHint" : "dataflows.portsHint")}
    error={invalid && t(icmp ? "dataflows.icmpError" : "dataflows.portsError")}>
    <Select value={mode} onValueChange={next => { onMode(next as ValueMode); onValue(""); }} disabled={disabled}>
      <SelectTrigger wrap aria-label={icmp ? t("dataflows.icmpTypesMode") : t("dataflows.valueMode", { label })}><SelectValue /></SelectTrigger>
      <SelectContent>
        <SelectItem value="any">{t(icmp ? "dataflows.anyIcmpTypes" : "dataflows.anyPorts")}</SelectItem>
        <SelectItem value="selected">{t(icmp ? "dataflows.specificIcmpTypes" : "dataflows.specificPorts")}</SelectItem>
      </SelectContent>
    </Select>
    {mode === "selected" && <FormFieldControl>
      <Input aria-label={label} value={value} placeholder={icmp ? "0, 3, 8" : "443, 8000-8005"} disabled={disabled}
        onChange={event => onValue(event.target.value)} />
    </FormFieldControl>}
  </FormField>;
}

function DataflowForm({ flow, cloneFrom, retry }: Readonly<{ flow?: Dataflow; cloneFrom?: Dataflow; retry?: () => void }>) {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const { can } = usePermissions();
  const allowed = can(cloneFrom ? "CREATE" : flow ? "UPDATE" : "CREATE", "INVENTORY");
  const initial: DataflowCreate = cloneFrom ? {
    ...blankDraft(),
    name: t("dataflows.cloneDraftName", { name: cloneFrom.name }),
    description: cloneFrom.description ?? "",
    comments: cloneFrom.comments ?? "",
    status: "draft",
    transport: cloneFrom.transport,
    destination_ports: cloneFrom.destination_ports ?? null,
    source_ports: cloneFrom.source_ports ?? null,
    icmp_types: cloneFrom.icmp_types ?? null,
    allow_cross_vrf: cloneFrom.allow_cross_vrf,
    application_id: cloneFrom.application_id ?? null,
    group_id: cloneFrom.group_id ?? null,
    owner_id: cloneFrom.owner_id ?? null,
    tenant_id: cloneFrom.tenant_id ?? null,
    tags: [...(cloneFrom.tags ?? [])],
    custom_field_data: customFieldDataRecord(cloneFrom.custom_field_data),
    sources: cloneFrom.sources.map(dataflowEndpointInput),
    destinations: cloneFrom.destinations.map(dataflowEndpointInput),
  } : flow ? {
    name: flow.name, description: flow.description ?? "", comments: flow.comments ?? "", status: flow.status, transport: flow.transport,
    destination_ports: flow.destination_ports ?? null, source_ports: flow.source_ports ?? null, icmp_types: flow.icmp_types ?? null,
    allow_cross_vrf: flow.allow_cross_vrf, application_id: flow.application_id ?? null, group_id: flow.group_id ?? null,
    owner_id: flow.owner_id ?? null, tenant_id: flow.tenant_id ?? null, tags: [...(flow.tags ?? [])],
    custom_field_data: customFieldDataRecord(flow.custom_field_data),
    sources: flow.sources.map(dataflowEndpointInput), destinations: flow.destinations.map(dataflowEndpointInput),
  } : blankDraft();
  const initialDestinationMode: ValueMode = initial.destination_ports?.length ? "selected" : "any";
  const initialSourceMode: ValueMode = initial.source_ports?.length ? "selected" : "any";
  const initialIcmpMode: ValueMode = initial.icmp_types?.length ? "selected" : "any";
  const [draft, setDraft] = useState(initial);
  const [destinationMode, setDestinationMode] = useState<ValueMode>(initialDestinationMode);
  const [destinationPorts, setDestinationPorts] = useState(initial.destination_ports?.join(", ") ?? "");
  const [sourceMode, setSourceMode] = useState<ValueMode>(initialSourceMode);
  const [sourcePorts, setSourcePorts] = useState(initial.source_ports?.join(", ") ?? "");
  const [icmpMode, setIcmpMode] = useState<ValueMode>(initialIcmpMode);
  const [icmpTypes, setIcmpTypes] = useState(initial.icmp_types?.join(", ") ?? "");
  const portsAllowed = draft.transport !== "icmp" && draft.transport !== "icmpv6";
  const icmpAllowed = !portsAllowed;
  const destination_ports = portsAllowed && destinationMode === "selected" ? parseDataflowPorts(destinationPorts) : null;
  const source_ports = portsAllowed && sourceMode === "selected" ? parseDataflowPorts(sourcePorts) : null;
  const icmp_types = icmpAllowed && icmpMode === "selected" ? parseDataflowIcmpTypes(icmpTypes) : null;
  const invalid = {
    name: new TextEncoder().encode(draft.name?.trim() ?? "").length > 200,
    description: new TextEncoder().encode(draft.description ?? "").length > 4000,
    ports: portsAllowed && destinationMode === "selected" && !destination_ports,
    sourcePorts: portsAllowed && sourceMode === "selected" && !source_ports,
    icmp: icmpAllowed && icmpMode === "selected" && !icmp_types,
  };
  const access = useDataflowEditorAccess("flows");
  const { readable, accessError, navigation, onSaved } = access;
  const mutation = useApiMutation({
    mutationFn: (body: DataflowCreate) => flow && !cloneFrom ? updateDataflow(flow.id, body) : createDataflow(body),
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["inventory", "dataflows"] });
      qc.removeQueries({ queryKey: ["inventory", "dataflow-policy"] });
      await onSaved();
    },
  });
  const { form, trigger, showErrors, customDirty, customFieldProps } = useDataflowEditorForm(access, buildFields => {
    if (!allowed || mutation.isPending) return;
    if (Object.values(invalid).some(Boolean) || [draft.sources, draft.destinations].some(side =>
      !side.length || side.length > DATAFLOW_SIDE_LIMIT || side.some(dataflowEndpointError))) return false;
    const { custom_field_data, ...body } = draft;
    mutation.mutate({
      ...body,
      name: draft.name?.trim() || undefined,
      destination_ports,
      source_ports,
      icmp_types,
      ...buildFields(custom_field_data),
    });
  });
  const applications = useQuery({ queryKey: ["inventory", "applications", "options"], queryFn: () => listApplications(), enabled: readable, staleTime: 60_000 });
  const groups = useQuery({ queryKey: ["inventory", "dataflow-groups", "options"], queryFn: () => listDataflowGroups(), enabled: readable, staleTime: 60_000 });
  const dirty = customDirty || JSON.stringify(draft) !== JSON.stringify(initial)
    || destinationMode !== initialDestinationMode || destinationPorts !== (initial.destination_ports?.join(", ") ?? "")
    || sourceMode !== initialSourceMode || sourcePorts !== (initial.source_ports?.join(", ") ?? "")
    || icmpMode !== initialIcmpMode || icmpTypes !== (initial.icmp_types?.join(", ") ?? "");
  if (retry || accessError || ((flow || cloneFrom) && !readable)) return <DataflowEditorSuspended access={access} dirty={dirty} retry={retry} title={t("dataflows.catalogFlows")} />;
  return <EntityEditorPage scope="routed" title={flow ? t("dataflows.editTitle", { name: flow.name }) : t("dataflows.newTitle")}
    description={t("dataflows.editorHint")} {...navigation}
    dirty={dirty && !mutation.isSuccess} dirtyMessage={t("editor.unsavedChanges")} saveFormId={allowed ? form.id : undefined}
    saveLabel={t(flow ? "saveChanges" : "create")} cancelLabel={t("cancel")} saving={mutation.isPending}
    error={mutation.isError && <SubmissionAlert trigger={trigger}>{t("dataflows.saveFailed")}</SubmissionAlert>}>
    <form {...form} className="flex min-w-0 flex-col gap-4">
      <FormSection title={t("dataflows.endpointsSection")} contentClassName="grid min-w-0 gap-6 @2xl:grid-cols-2">
        <DataflowEndpointListEditor label={t("dataflows.sources")} rowLabel={t("dataflows.source")} addLabel={t("dataflows.addSource")}
          value={draft.sources} onChange={sources => setDraft({ ...draft, sources })} disabled={!allowed || mutation.isPending} showErrors={showErrors} />
        <DataflowEndpointListEditor label={t("dataflows.destinations")} rowLabel={t("dataflows.destination")} addLabel={t("dataflows.addDestination")}
          value={draft.destinations} onChange={destinations => setDraft({ ...draft, destinations })} disabled={!allowed || mutation.isPending} showErrors={showErrors} />
        <details className="@2xl:col-span-2 text-xs text-muted-foreground"><summary>{t("dataflows.addressHelp")}</summary><p className="pt-2">{t("dataflows.addressHint")}</p></details>
      </FormSection>
      <FormSection title={t("dataflows.trafficSection")} fieldGrid contentClassName="min-w-0 gap-4 @lg:grid-cols-2">
        <FormField label={t("dataflows.transport")}>
          <Select value={draft.transport ?? "any"} onValueChange={transport => setDraft({ ...draft, transport: transport as DataflowTransport })} disabled={!allowed || mutation.isPending}>
            <SelectTrigger wrap aria-label={t("dataflows.transport")}><SelectValue /></SelectTrigger>
            <SelectContent>{TRANSPORTS.map(value => <SelectItem key={value} value={value}>{transportLabel(t, value)}</SelectItem>)}</SelectContent>
          </Select>
        </FormField>
        {portsAllowed && <>
          <ValueInput label={t("dataflows.ports")} mode={destinationMode} onMode={setDestinationMode} value={destinationPorts} onValue={setDestinationPorts}
            invalid={showErrors && invalid.ports} disabled={!allowed || mutation.isPending} />
          <ValueInput label={t("dataflows.sourcePorts")} mode={sourceMode} onMode={setSourceMode} value={sourcePorts} onValue={setSourcePorts}
            invalid={showErrors && invalid.sourcePorts} disabled={!allowed || mutation.isPending} />
        </>}
        {icmpAllowed && <>
          <ValueInput icmp label={t("dataflows.icmpTypes")} mode={icmpMode} onMode={setIcmpMode} value={icmpTypes} onValue={setIcmpTypes}
            invalid={showErrors && invalid.icmp} disabled={!allowed || mutation.isPending} />
          <p className="text-xs text-muted-foreground">{t("dataflows.portsIcmpHint")}</p>
        </>}
      </FormSection>
      <FormSection title={t("dataflows.metadataSection")} fieldGrid contentClassName="min-w-0 gap-4 @lg:grid-cols-2">
        <FormField label={t("dataflows.optionalName")} htmlFor="flow-name" error={showErrors && invalid.name && t("dataflows.nameError")}>
          <FormFieldControl>
            <Input id="flow-name" value={draft.name ?? ""} placeholder={t("dataflows.namePlaceholder")} disabled={!allowed || mutation.isPending}
              onChange={event => setDraft({ ...draft, name: event.target.value })} />
          </FormFieldControl>
        </FormField>
        <FormField label={t("status")}>
          <Select value={draft.status ?? "draft"} onValueChange={status => setDraft({ ...draft, status: status as DataflowCreate["status"] })} disabled={!allowed || mutation.isPending}>
            <SelectTrigger wrap aria-label={t("status")}><SelectValue /></SelectTrigger>
            <SelectContent>{["draft", "active", "disabled"].map(value => <SelectItem key={value} value={value}>{t(`dataflows.statuses.${value}`)}</SelectItem>)}</SelectContent>
          </Select>
        </FormField>
        {readable && <DataflowCatalogSelect label={t("dataflows.applicationFilter")} value={draft.application_id ?? ""}
          catalogue={applications} emptyLabel={t("dataflows.noApplication")} disabled={!allowed || mutation.isPending}
          onValueChange={value => setDraft({ ...draft, application_id: value || null })}
          options={(applications.data ?? []).map(item => ({ value: item.id, label: item.name }))} />}
        {readable && <DataflowCatalogSelect label={t("dataflows.groupFilter")} value={draft.group_id ?? ""}
          catalogue={groups} emptyLabel={t("dataflows.noGroup")} disabled={!allowed || mutation.isPending}
          onValueChange={value => setDraft({ ...draft, group_id: value || null })}
          options={(groups.data ?? []).map(item => ({ value: item.id, label: item.name }))} />}
        <FormField label={t("inventory.resources.fields.comments")} htmlFor="flow-comments" className="@lg:col-span-2">
          <Textarea id="flow-comments" value={draft.comments ?? ""} disabled={!allowed || mutation.isPending}
            onChange={event => setDraft({ ...draft, comments: event.target.value })} />
        </FormField>
        {readable && <div className="min-w-0 @lg:col-span-2">
          <DataflowCatalogMetadataFields
            draft={{ owner_id: draft.owner_id, tenant_id: draft.tenant_id, tags: draft.tags }}
            onChange={change => setDraft({ ...draft, ...change })}
            disabled={!allowed || mutation.isPending}
            entityKind="inventory.dataflow" entityId={flow?.id}
            subject={{ content_type: "inventory.dataflow" }} creating={!flow}
            customFields={customFieldDataRecord(draft.custom_field_data)} {...customFieldProps} />
        </div>}
      </FormSection>
      <details className="border-t border-border pt-4"><summary className="text-sm font-semibold">{t("dataflows.advanced")}</summary>
        <div className="flex flex-col gap-4 py-4">
          <label className="flex cursor-pointer items-center gap-2 text-sm font-medium pointer-coarse:min-h-[44px]">
            <Checkbox checked={draft.allow_cross_vrf ?? false} disabled={!allowed || mutation.isPending}
              onCheckedChange={checked => setDraft({ ...draft, allow_cross_vrf: checked === true })} />
            {t("dataflows.crossVrf")}
          </label>
          <p className="text-xs text-muted-foreground">{t("dataflows.crossVrfHint")}</p>
          <FormField htmlFor="flow-description" label={t("description")} error={showErrors && invalid.description && t("dataflows.descriptionError")}>
            <FormFieldControl>
              <Textarea id="flow-description" value={draft.description ?? ""} disabled={!allowed || mutation.isPending}
                onChange={event => setDraft({ ...draft, description: event.target.value })} />
            </FormFieldControl>
          </FormField>
        </div>
      </details>
    </form>
  </EntityEditorPage>;
}

export default function DataflowEditorPage() {
  const { id } = useParams();
  const [searchParams] = useSearchParams();
  const { t } = useTranslation();
  const navigate = useNavigate();
  const cloneId = id ? null : searchParams.get("clone");
  const loadId = cloneId ?? id;
  const flow = useQuery({ queryKey: ["inventory", "dataflows", loadId], queryFn: () => getDataflow(loadId!), enabled: !!loadId });
  if (!loadId) return <DataflowForm />;
  if (!flow.data) return (
    <EntityEditorPage scope="routed" title={t("dataflows.editTitle", { name: "" })}
      description={t("dataflows.editorHint")} onBack={() => void navigate("/inventory/dataflows")}
      backLabel={t("dataflows.back")} cancelLabel={t("cancel")}>
      {flow.isPending ? <PageState kind="loading" title={t("loading")} /> : (
        <PageState kind="error" title={t("dataflows.loadFailed")}
          action={<Button variant="outline" onClick={() => void flow.refetch()}>{t("retry")}</Button>} />
      )}
    </EntityEditorPage>
  );
  return <DataflowForm key={`${cloneId ? "clone" : "edit"}:${flow.data.id}`}
    cloneFrom={cloneId ? flow.data : undefined} flow={cloneId ? undefined : flow.data}
    retry={flow.isError ? () => void flow.refetch() : undefined} />;
}
