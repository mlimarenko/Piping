import { useEffect } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import type { InventoryEntityKey } from "@/shared/api/types";
import { countInventoryResources } from "./api";
import { backgroundInventoryCount } from "./backgroundInventoryCount";
import { isPseudoInventoryRailKey, type InventoryCategory } from "./components/inventory/inventoryCategories";

type Count = number | "error" | undefined;
const countKey = (entity: InventoryEntityKey, scope: string) => ["inventory", "resources", entity, "count", scope] as const;

export function useInventoryResourceCounts(
  category: InventoryCategory,
  scope: string,
  pageOwner: InventoryEntityKey | null,
  pageCount: Count,
  pageUpdatedAt: number,
  ready: boolean,
) {
  const client = useQueryClient();
  useEffect(() => {
    // A later search or entity switch can reuse this exact, unfiltered total.
    if (pageOwner && typeof pageCount === "number") {
      const key = countKey(pageOwner, scope);
      if ((client.getQueryState(key)?.dataUpdatedAt ?? 0) <= pageUpdatedAt) {
        client.setQueryData(key, pageCount, { updatedAt: pageUpdatedAt });
      }
    }
  }, [client, scope, pageOwner, pageCount, pageUpdatedAt]);

  const entities = category.entities.filter((entity): entity is InventoryEntityKey =>
    !isPseudoInventoryRailKey(entity) && entity !== pageOwner);
  const queries = useQueries({
    queries: entities.map(entity => ({
      queryKey: countKey(entity, scope),
      enabled: ready,
      ...backgroundInventoryCount(signal => countInventoryResources(entity, signal)),
    })),
  });
  const counts = new Map<InventoryEntityKey, Count>();
  entities.forEach((entity, index) => {
    const query = queries[index];
    if (query?.isError) counts.set(entity, "error");
    else if (query?.isSuccess) counts.set(entity, query.data);
  });
  if (pageOwner) counts.set(pageOwner, pageCount);
  return counts;
}
