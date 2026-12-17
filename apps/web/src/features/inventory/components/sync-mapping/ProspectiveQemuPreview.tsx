import { useId } from "react";
import { useQuery } from "@tanstack/react-query";
import { Button } from "@/shared/ui-primitives/button";
import { useTranslation } from "react-i18next";
import type { MappingConfiguration } from "@/shared/api/types";
import { usePermissions } from "@/shared/auth/permissionsContext";
import DefinitionGrid from "@/shared/ui-shared/DefinitionGrid";
import { previewProspectiveQemu } from "../../sync-mapping-api";
import { syncProviderQuery } from "../../syncSections";
import { useSavedMappingPreview } from "./useSavedMappingPreview";

const QEMU = "pve.qemu-vms";

function selectedVmid(config: MappingConfiguration): string | undefined {
  const filters = config.selection?.filters;
  if (config.absence_policy !== "retain_and_report" || !filters || Object.keys(filters).length !== 1) return;
  const enabled = config.entity_mappings.filter(entity => entity.enabled);
  const vm = enabled[0];
  if (!vm || enabled.length !== 1 || vm.source_entity !== QEMU || vm.target_entity !== "piping.inventory.virtualmachine" ||
    config.entity_mappings.some(entity => entity !== vm && entity.field_mappings.length > 0)) return;
  const rule = filters[QEMU];
  if (!rule || !Array.isArray(rule.include_ids) || rule.include_ids.length !== 1 ||
    [rule.include, rule.exclude, rule.exclude_ids].some(items => items !== undefined && !(Array.isArray(items) && !items.length))) return;
  const [id] = rule.include_ids;
  // Only this PVE route addresses a canonical u64. Never round a VMID through Number.
  return typeof id === "string" && /^[1-9]\d{0,19}$/.test(id) && BigInt(id) <= 0xffffffffffffffffn ? id : undefined;
}

export default function ProspectiveQemuPreview({ config }: Readonly<{ config: MappingConfiguration }>) {
  const vmid = selectedVmid(config);
  return vmid ? <SourcePlan key={`${config.id}/${config.provider_id}/${vmid}`}
    mappingId={config.id} providerId={config.provider_id} vmid={vmid} /> : null;
}

function SourcePlan({ mappingId, providerId, vmid }: Readonly<{ mappingId: string; providerId: string; vmid: string }>) {
  const { scopeKey } = usePermissions();
  const provider = useQuery(syncProviderQuery(providerId, scopeKey));
  if (!provider.isSuccess || provider.fetchStatus !== "idle" || provider.data.id !== providerId ||
    provider.data.providerId !== "proxmox") return null;
  return <QemuPlan key={scopeKey} mappingId={mappingId} vmid={vmid} />;
}

function QemuPlan({ mappingId, vmid }: Readonly<{ mappingId: string; vmid: string }>) {
  const { t } = useTranslation();
  const heading = useId();
  const { state, load } = useSavedMappingPreview(
    (_: void, signal) => previewProspectiveQemu(mappingId, vmid, signal),
  );
  const result = state.kind === "ready" ? state.value : undefined;
  const fields = result?.action === "create" ? result.fields : undefined;
  return <section aria-labelledby={heading} className="min-w-0 space-y-3">
    <div className="space-y-1">
      <h2 id={heading} className="text-sm font-medium">{t("sync.mapping.newVm.title", { vmid })}</h2>
      <p className="text-sm text-muted-foreground">{t("sync.mapping.newVm.scope")}</p>
    </div>
    <Button type="button" size="sm" variant="outline" aria-disabled={state.kind === "loading"}
      onClick={() => { if (state.kind !== "loading") void load(); }}>
      {t("sync.mapping.newVm.load")}
    </Button>
    {state.kind === "loading" && <p role="status">{t("loading")}</p>}
    {state.kind === "failure" && <p role="status" className="text-sm text-muted-foreground">
      {state.reason === "stale" ? t("sync.mapping.newVm.unavailable") : t(`sync.mapping.boundPreview.${state.reason}`)}
    </p>}
    {result && <div className="min-w-0 space-y-2" aria-live="polite">
      <p className="text-sm font-medium">{t(result.action === "create" ? "sync.mapping.newVm.proposed" : "sync.mapping.newVm.blocked")}</p>
      <DefinitionGrid fields={[
        { label: t("sync.mapping.newVm.domain"), value: <span className="break-all font-mono text-xs">{result.domainId}</span> },
        ...(fields?.name !== undefined ? [{ label: t("sync.mapping.newVm.name"), value: fields.name }] : []),
        ...(fields?.vcpus !== undefined ? [{ label: "vCPU", value: String(fields.vcpus) }] : []),
        ...(fields?.memory !== undefined ? [{ label: t("sync.mapping.newVm.memory"), value: String(fields.memory) }] : []),
      ]} />
      {result.action === "blocked" && <ul className="list-disc space-y-1 pl-5 text-sm">
        {result.blockers.map(({ code, field }, i) => <li key={`${code}/${field ?? ""}/${i}`}>
          {t(code === "field_mapping_missing" && field ? "sync.mapping.newVm.missingField"
            : code === "custom_field_blocked" ? "sync.mapping.newVm.customField"
            : "sync.mapping.newVm.checkMapping")}{field && <> <code className="break-all">{field}</code></>}
        </li>)}
      </ul>}
    </div>}
  </section>;
}
