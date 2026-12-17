import { useMemo } from "react";
import { useQueries, useQuery, useQueryClient } from "@tanstack/react-query";
import { usePermissions } from "@/shared/auth/permissionsContext";
import {
  countInventoryResources,
  getResourceWithRaw,
  listDeviceInterfaces,
  listInventoryRelationPage,
  listIpAddressesForDevice,
  listIpAddressesForVirtualMachine,
  listResources,
  listVmInterfaces,
} from "@/features/inventory/api";
import { backgroundInventoryCount } from "@/features/inventory/backgroundInventoryCount";
import { contentTypeIdForToken } from "@/features/inventory/custom-fields-api";
import { inventoryInspectorFields } from "@/features/inventory/components/inventory/inventoryInspectorFields";
import type { InventoryEntityKey, Resource } from "@/shared/api/types";
import type { TreeNodeType } from "./TreeNodeInspector";

/**
 * Data layer for the connections TreeNodeInspector. Every hook is gated by an
 * `enabled` flag so nothing fetches until a node is selected and (for group
 * nodes) its entity UUID is resolved. Lists are cached aggressively because the
 * same name→id maps and contact rosters are reused across node selections.
 */

const FIVE_MINUTES = 5 * 60 * 1000;

/** Group node type → the inventory entity whose detail/list backs it. */
export const GROUP_ENTITY: Record<Exclude<TreeNodeType, "host">, InventoryEntityKey> = {
  site: "Sites",
  region: "Regions",
  tenant: "Tenants",
  role: "Device Roles",
  platform: "Platforms",
  deviceType: "Device Types",
  cluster: "Clusters",
};

/**
 * Tree node types whose backing entity is a NetBox-contactable model.
 * NetBox attaches contacts to Site/SiteGroup/Region/Location/Rack/Manufacturer/
 * Device/VirtualDeviceContext/PowerPanel/Tenant/Cluster/ClusterGroup/
 * VirtualMachine/Circuit/Provider/ProviderAccount/ProviderNetwork. Of those,
 * only the models that surface as tree node types here are eligible: host
 * (Device/VirtualMachine), site, region, tenant, cluster. The remaining node
 * types — role (DeviceRole), platform (Platform), deviceType (DeviceType) — are
 * not contactable models, so they are intentionally excluded.
 */
const CONTACT_CAPABLE: ReadonlySet<TreeNodeType> = new Set<TreeNodeType>([
  "host",
  "site",
  "region",
  "tenant",
  "cluster",
]);

export function entitySupportsContacts(type: TreeNodeType): boolean {
  return CONTACT_CAPABLE.has(type);
}

/** Cached full list for a single inventory entity (used for name→id + detail). */
export function useEntityList(entity: InventoryEntityKey | null) {
  const { scopeKey } = usePermissions();
  return useQuery({
    queryKey: ["inspector", "entityList", entity, scopeKey],
    queryFn: () => listResources(entity as InventoryEntityKey),
    enabled: entity != null,
    staleTime: FIVE_MINUTES,
  });
}

/**
 * id → display-name map across the cached lists of an entity's related FK tabs.
 *
 * Group-node detail responses (`GET /:id`) carry only the FK *ids* (region_id,
 * tenant_id, site_group_id, …), never resolved names, so the curated `related`
 * inspector rows would otherwise render empty and collapse under "show empty
 * fields". This resolves those names from the same `["inspector","entityList",
 * tab]` lists used elsewhere (shared cache — no extra fetch), keyed by the
 * globally-unique entity UUID. `omitKeys` skips related fields the caller renders
 * elsewhere (e.g. the host overview), so no list is fetched for a tab that is
 * never displayed. Returns an empty map until the lists resolve; rows fill in
 * progressively as each cached list lands.
 */
export function useRelatedEntityNames(
  entity: InventoryEntityKey | null,
  omitKeys: ReadonlySet<keyof Resource> | undefined,
  enabled: boolean,
): Map<string, string> {
  const relatedTabs = useMemo<InventoryEntityKey[]>(() => {
    if (!entity) return [];
    const tabs = new Set<InventoryEntityKey>();
    for (const field of inventoryInspectorFields(entity)) {
      if (field.kind !== "related" || !field.relatedTab || !field.idKey) continue;
      if (omitKeys?.has(field.key)) continue;
      tabs.add(field.relatedTab);
    }
    return [...tabs];
  }, [entity, omitKeys]);

  const { scopeKey } = usePermissions();
  const results = useQueries({
    queries: relatedTabs.map((tab) => ({
      queryKey: ["inspector", "entityList", tab, scopeKey],
      queryFn: () => listResources(tab),
      enabled: enabled && entity != null,
      staleTime: FIVE_MINUTES,
    })),
  });

  return useMemo(() => {
    const nameById = new Map<string, string>();
    for (const result of results) {
      for (const item of result.data?.items ?? []) {
        nameById.set(item.id, item.name);
      }
    }
    return nameById;
  }, [results]);
}

/**
 * Single entity detail by UUID (e.g. a host's device or a resolved group).
 * Returns BOTH the mapped `Resource` (curated rows, resolved FK names) and the
 * raw backend record (the inspector's full-field completeness pass) in one fetch.
 */
export function useEntityDetail(
  entity: InventoryEntityKey | null,
  id: string | undefined,
  enabled = true,
) {
  const { scopeKey } = usePermissions();
  return useQuery({
    queryKey: ["inspector", "entityDetail", entity, id, scopeKey],
    queryFn: ({ signal }) => getResourceWithRaw(entity as InventoryEntityKey, id as string, signal),
    enabled: enabled && entity != null && Boolean(id),
    staleTime: FIVE_MINUTES,
  });
}

/**
 * Resolve a group node's entity UUID. Prefers an FK id already carried by one of
 * the grouped hosts (cheap, exact); otherwise falls back to a name→id lookup in
 * the cached entity list. Returns `undefined` when ambiguous/unavailable so the
 * caller degrades gracefully (skip the detail section).
 */
export function useResolvedGroupId(
  type: Exclude<TreeNodeType, "host">,
  name: string,
  fkIdFromHost: string | undefined,
  enabled: boolean,
): { id: string | undefined; loading: boolean } {
  const needsList = enabled && !fkIdFromHost;
  const listQuery = useEntityList(needsList ? GROUP_ENTITY[type] : null);

  const id = useMemo(() => {
    if (!enabled) return undefined;
    if (fkIdFromHost) return fkIdFromHost;
    const items = listQuery.data?.items;
    if (!items) return undefined;
    const matches = items.filter((r: Resource) => r.name === name);
    // Only resolve when the name maps to exactly one entity; ambiguous → skip.
    const [only] = matches;
    return matches.length === 1 && only ? only.id : undefined;
  }, [enabled, fkIdFromHost, listQuery.data, name]);

  return { id, loading: needsList && listQuery.isLoading };
}

export interface InspectorContact {
  /** The contact-assignment UUID (this row's identity; NOT a link target). */
  id: string;
  name: string;
  role?: string;
  title?: string;
  email?: string;
  phone?: string;
  address?: string;
  link?: string;
  description?: string;
  groupName?: string;
  priority?: string;
  /** The assigned Contact's UUID — link target for the contact name. */
  contactId?: string;
  /** The assigned Contact Role's UUID — link target for the role label. */
  roleId?: string;
}

function useContactCatalog(
  enabled: boolean,
): { contacts: Resource[]; roles: Resource[]; loading: boolean; error: Error | null } {
  const contactsQuery = useEntityList(enabled ? "Contacts" : null);
  const rolesQuery = useEntityList(enabled ? "Contact Roles" : null);

  return {
    contacts: contactsQuery.data?.items ?? [],
    roles: rolesQuery.data?.items ?? [],
    loading: enabled && (contactsQuery.isLoading || rolesQuery.isLoading),
    error: contactsQuery.error ?? rolesQuery.error,
  };
}

export interface EntityContactsResult {
  contacts: InspectorContact[];
  loading: boolean;
  error: Error | null;
  /** Assignment count for the badge (`undefined` until the query resolves). */
  count: number | undefined;
  /** True while an enabled count is still unresolved. */
  countLoading: boolean;
}

/** Resolve contact display fields only when the roster is open. */
export function useEntityContacts(
  objectType: string | undefined,
  entityUuid: string | undefined,
  listEnabled: boolean,
): EntityContactsResult {
  const listActive = listEnabled && Boolean(objectType && entityUuid);
  const assignments = useInspectorRelation("contacts", objectType ? entityUuid : undefined, listActive, objectType);
  const catalog = useContactCatalog(listActive && assignments.items.length > 0);

  const contacts = useMemo<InspectorContact[]>(() => {
    if (!entityUuid) return [];
    const contactById = new Map(
      catalog.contacts.map((c) => [c.id, c]),
    );
    const roleNameById = new Map(
      catalog.roles.map((r) => [r.id, r.name]),
    );
    return assignments.items
      .map((a) => {
        const contact = a.contactId ? contactById.get(a.contactId) : undefined;
        return {
          id: a.id,
          name: contact?.name ?? a.contactName ?? a.contactId ?? a.id,
          role: a.roleId ? roleNameById.get(a.roleId) : undefined,
          title: contact?.title,
          email: contact?.email,
          phone: contact?.phone,
          address: contact?.address,
          link: contact?.link,
          description: contact?.description,
          groupName: contact?.groupName,
          priority: a.priority ?? undefined,
          contactId: a.contactId,
          roleId: a.roleId,
        };
      });
  }, [entityUuid, assignments.items, catalog.contacts, catalog.roles]);

  return {
    contacts,
    error: assignments.error ?? (listActive ? catalog.error : null),
    loading: listActive && (assignments.loading || catalog.loading),
    count: assignments.count,
    countLoading: assignments.countLoading,
  };
}

/**
 * A host's network interfaces and IP addresses, fetched when enabled by the
 * visible section and grouped by interface.
 *
 * `interfacesLoaded` / `addressesLoaded` are data-presence flags (NOT `isLoading`)
 * so the count badges show a placeholder instead of a premature "0".
 */
export function useHostNetworkInterfaces(
  targetKind: "device" | "virtual_machine" | undefined,
  entityId: string | undefined,
  enabled: boolean,
): {
  interfaces: Resource[];
  addressesByInterfaceId: Map<string, Resource[]>;
  loading: boolean;
  interfacesLoaded: boolean;
  addressesLoaded: boolean;
  error: Error | null;
} {
  const active = enabled && Boolean(targetKind) && Boolean(entityId);
  const { scopeKey } = usePermissions();
  const interfacesQuery = useQuery({
    queryKey: ["inspector", "networkInterfaces", targetKind, entityId, scopeKey],
    queryFn: ({ signal }) =>
      targetKind === "virtual_machine"
        ? listVmInterfaces(entityId as string, signal)
        : listDeviceInterfaces(entityId as string, signal),
    enabled: active,
    staleTime: FIVE_MINUTES,
  });
  const addressesQuery = useQuery({
    queryKey: ["inspector", "networkAddresses", targetKind, entityId, scopeKey],
    queryFn: ({ signal }) =>
      targetKind === "virtual_machine"
        ? listIpAddressesForVirtualMachine(entityId as string, signal)
        : listIpAddressesForDevice(entityId as string, signal),
    enabled: active,
    staleTime: FIVE_MINUTES,
  });

  const addressesByInterfaceId = useMemo(() => {
    const grouped = new Map<string, Resource[]>();
    for (const address of addressesQuery.data ?? []) {
      const ref = address.assignedObject;
      if (!ref || !["dcim.interface", "virtualization.vminterface"].includes(ref.objectType)) continue;
      const next = grouped.get(ref.objectId) ?? [];
      next.push(address);
      grouped.set(ref.objectId, next);
    }
    return grouped;
  }, [addressesQuery.data]);

  return {
    interfaces: interfacesQuery.data ?? [],
    addressesByInterfaceId,
    loading: active && (interfacesQuery.isLoading || addressesQuery.isLoading),
    error: interfacesQuery.error ?? addressesQuery.error,
    interfacesLoaded: interfacesQuery.data !== undefined,
    addressesLoaded: addressesQuery.data !== undefined,
  };
}

const RELATIONS = {
  contacts: ["Contact Assignments", "object_id"],
  "site-devices": ["Devices", "site_id"],
  "site-racks": ["Racks", "site_id"],
  "site-locations": ["Locations", "site_id"],
  "region-sites": ["Sites", "region_id"],
  "tenant-devices": ["Devices", "tenant_id"],
  "tenant-vms": ["Virtual Machines", "tenant_id"],
  "cluster-devices": ["Devices", "cluster_id"],
  "cluster-vms": ["Virtual Machines", "cluster_id"],
} as const satisfies Record<string, readonly [InventoryEntityKey, string]>;

export function useInspectorRelation(relation: keyof typeof RELATIONS, parentId: string | undefined, expanded: boolean, objectType?: string) {
  const { scopeKey } = usePermissions();
  const client = useQueryClient();
  const [entity, field] = RELATIONS[relation];
  const key = ["inspector", "relation", relation, objectType, parentId, scopeKey];
  const countKey = [...key, "count"];
  const filters = async (id: string, signal: AbortSignal, priority: RequestPriority) => {
    const result: Record<string, string> = { [field]: id };
    if (relation === "contacts") {
      // UUIDs are unique within each native table, not across Site, Region, VM, etc.
      if (!objectType) throw new Error("Missing contact assignment target type");
      const typeKey = ["inventory", "contentTypeId", objectType, scopeKey];
      let typeId = client.getQueryData<string>(typeKey);
      if (!typeId) {
        typeId = await contentTypeIdForToken(objectType, { signal, priority });
        signal.throwIfAborted();
        client.setQueryData(typeKey, typeId);
      }
      result.content_type = typeId;
    }
    return result;
  };
  const pages = parentId && expanded ? [{
    queryKey: [...key, "page"],
    staleTime: FIVE_MINUTES,
    queryFn: async ({ signal }: { signal: AbortSignal }) => {
      const result = await listInventoryRelationPage(entity, await filters(parentId, signal, "auto"), signal);
      signal.throwIfAborted();
      client.setQueryData(countKey, result.total);
      return result;
    },
  }] : [];
  // Removing this observer aborts an obsolete count when the operator opens the rows.
  const badges = parentId && !expanded ? [{
    queryKey: countKey,
    ...backgroundInventoryCount(async signal => countInventoryResources(entity, signal, await filters(parentId, signal, "low"))),
  }] : [];
  const [page] = useQueries({ queries: pages });
  const [badge] = useQueries({ queries: badges });
  const count = expanded ? client.getQueryData<number>(countKey) ?? page?.data?.total : badge?.data;
  const error = (expanded ? page?.error : badge?.error) ?? null;
  return {
    items: page?.data?.rows ?? [],
    loading: page?.isLoading ?? false,
    error,
    count,
    countLoading: Boolean(parentId) && count === undefined && !error,
  };
}
