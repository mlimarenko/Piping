import { useQueries } from "@tanstack/react-query";
import type { InventoryEntityKey } from "@/shared/api/types";
import { listResources } from "@/features/inventory/api";
import { CONNCONF_SCOPE_TYPES, type ConnConfScopeType } from "./api";

/**
 * Maps each scope layer to the inventory entity it targets. `global` has no
 * target (applies to everything). All other layers resolve their `scope_id`
 * against the listed inventory entity.
 */
export const SCOPE_ENTITY: Record<
  Exclude<ConnConfScopeType, "global">,
  InventoryEntityKey
> = {
  region: "Regions",
  site_group: "Site Groups",
  site: "Sites",
  location: "Locations",
  rack: "Racks",
  tenant: "Tenants",
  cluster: "Clusters",
  role: "Device Roles",
  device_type: "Device Types",
  platform: "Platforms",
  device: "Devices",
  vm: "Virtual Machines",
};

/** i18n key suffix for each scope label, under `connectionConfig.scope.*`. */
export const SCOPE_I18N_KEY: Record<ConnConfScopeType, string> = {
  global: "global",
  region: "region",
  site_group: "siteGroup",
  site: "site",
  location: "location",
  rack: "rack",
  tenant: "tenant",
  cluster: "cluster",
  role: "role",
  device_type: "deviceType",
  platform: "platform",
  device: "device",
  vm: "vm",
};

export const TARGETABLE_SCOPES = CONNCONF_SCOPE_TYPES.filter(scope => scope !== "global");

export function scopeTargetsQuery(scope: keyof typeof SCOPE_ENTITY) {
  const entity = SCOPE_ENTITY[scope];
  return {
    queryKey: ["inventory", "connconf-scope", entity],
    queryFn: () => listResources(entity, { limit: 1000, offset: 0 }),
    staleTime: 60_000,
  };
}

export function useAssignmentTargets(enabled = true) {
  const results = useQueries({
    queries: TARGETABLE_SCOPES.map(scope => ({ ...scopeTargetsQuery(scope), enabled })),
  });
  return Object.fromEntries(TARGETABLE_SCOPES.map((scope, index) => [
    scope, results[index]?.data?.items ?? [],
  ]));
}
