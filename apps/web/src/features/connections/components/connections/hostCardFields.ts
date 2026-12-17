import { useQuery } from "@tanstack/react-query";
import { inventoryInspectorFields } from "@/features/inventory/components/inventory/inventoryInspectorFields";
import { listContentTypes, listCustomFields } from "@/features/inventory/custom-fields-api";
import { customFieldContentTypeTokenFor } from "@/features/inventory/tableConfig";
import { collectAllPages } from "@/shared/api/pagination";
import type { ConnectionTarget, InventoryEntityKey, Resource } from "@/shared/api/types";
import { usePermissions } from "@/shared/auth/permissionsContext";
import type { HostCardFieldDefinition, HostCardKind } from "@/shared/settings/hostCardLayout";

type Translate = (key: string, options?: Record<string, unknown>) => string;

interface HostOverviewField {
  key: keyof ConnectionTarget;
  labelKey: string;
  idKey?: keyof ConnectionTarget;
  relatedTab?: InventoryEntityKey;
}

const commonPlacementFields: HostOverviewField[] = [
  { key: "region", idKey: "regionId", relatedTab: "Regions", labelKey: "connections.columns.region" },
  { key: "site", idKey: "siteId", relatedTab: "Sites", labelKey: "connections.columns.site" },
  { key: "tenant", idKey: "tenantId", relatedTab: "Tenants", labelKey: "connections.columns.tenant" },
];
const commonRoleFields: HostOverviewField[] = [
  { key: "role", idKey: "roleId", relatedTab: "Device Roles", labelKey: "connections.columns.role" },
  { key: "platform", idKey: "platformId", relatedTab: "Platforms", labelKey: "connections.columns.platform" },
];

export const HOST_OVERVIEW_FIELDS: Record<HostCardKind, HostOverviewField[]> = {
  device: [
    ...commonRoleFields,
    { key: "deviceType", idKey: "deviceTypeId", relatedTab: "Device Types", labelKey: "connections.columns.type" },
    ...commonPlacementFields,
  ],
  virtual_machine: [
    ...commonRoleFields,
    { key: "cluster", idKey: "clusterId", relatedTab: "Clusters", labelKey: "connections.filtersPanel.cluster" },
    ...commonPlacementFields,
  ],
};

export const HOST_DETAIL_OMIT_KEYS = new Set<keyof Resource>([
  "primaryIp",
  ...new Set(Object.values(HOST_OVERVIEW_FIELDS).flat().map(({ key }) => key as keyof Resource)),
]);

export function hostDetailEntity(kind: HostCardKind | undefined) {
  return kind === "virtual_machine" ? "Virtual Machines" : "Devices";
}

export const hostCustomFieldId = (name: string) => `custom:${name}`;

export function useHostCardCustomFieldCatalog(kind: HostCardKind) {
  const { can, scopeKey } = usePermissions();
  const canRead = can("READ", "INVENTORY");
  const token = customFieldContentTypeTokenFor(hostDetailEntity(kind));
  const types = useQuery({
    queryKey: ["inventory-content-types", scopeKey],
    queryFn: listContentTypes,
    enabled: canRead,
    retry: false,
  });
  const type = canRead && types.isSuccess ? types.data.find((item) =>
    item.token === token && item.supported_for_custom_fields && item.capabilities?.custom_fields !== false) : undefined;
  const definitions = useQuery({
    queryKey: ["custom-fields", "host-card-layout", scopeKey, type?.id],
    queryFn: async (): Promise<HostCardFieldDefinition[]> => {
      if (!type) return [];
      const entries = await collectAllPages((limit, offset) => listCustomFields({
        limit, offset, object_type_id: type.id, ui_visible: "always,if-set",
      }), 100);
      return entries
        .filter((entry) => entry.object_types.includes(type.id) && ["always", "if-set"].includes(entry.ui_visible))
        .sort((a, b) => a.weight - b.weight || a.label.localeCompare(b.label))
        .map((entry) => ({ id: hostCustomFieldId(entry.name), label: entry.label || entry.name, section: "custom-fields" }));
    },
    enabled: Boolean(type),
    retry: false,
  });
  return {
    fields: type && definitions.isSuccess ? definitions.data : [],
    pending: canRead && (types.isPending || (Boolean(type) && definitions.isPending)),
    failed: canRead && (types.isError || definitions.isError),
    retry: () => (types.isError ? types.refetch() : definitions.refetch()),
  };
}

export function hostCardFieldDefinitions(kind: HostCardKind, t: Translate): HostCardFieldDefinition[] {
  return [
    ...HOST_OVERVIEW_FIELDS[kind].map((field): HostCardFieldDefinition => ({
      id: field.key, label: t(field.labelKey), section: "overview",
    })),
    { id: "primaryIp", label: t("inventory.resources.fields.primaryIp"), section: "details" },
    ...inventoryInspectorFields(hostDetailEntity(kind))
      .filter((field) => !HOST_DETAIL_OMIT_KEYS.has(field.key))
      .map((field): HostCardFieldDefinition => ({
        id: field.key, label: t(field.label, { defaultValue: field.label }), section: "details",
      })),
  ];
}
