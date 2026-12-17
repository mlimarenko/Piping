import { useId, useMemo, useState } from "react";
import { useQuery, type QueryKey } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { inventoryResourceOptionsQuery } from "./resourceOptions";

/** Rows, their inspectors and delete confirmations must use the same successful list read. */
export function useCatalogRows<T extends { id: string }>(prefix: QueryKey, read: (signal: AbortSignal) => Promise<T[]>) {
  const { scopeKey } = usePermissions();
  const reader = useId();
  // Back must confirm the list again, even if a previous visit is still fetching.
  const query = useQuery({
    queryKey: [...prefix, scopeKey, reader],
    queryFn: ({ signal }) => read(signal),
    gcTime: 0,
  });
  const [targetId, setTargetId] = useState<string | null>(null);
  const items = query.isSuccess ? query.data : [];
  const target = targetId ? items.find(row => row.id === targetId) : undefined;
  if (targetId && !target) setTargetId(null);
  return { query, items, target, setTargetId };
}

export function useCatalogResourceName(entity: "Owners" | "Tenants" | "Tags") {
  const { t } = useTranslation();
  const readable = usePermissions().can("READ", "INVENTORY");
  const query = useQuery({ ...inventoryResourceOptionsQuery(entity), enabled: readable });
  const items = readable && query.isSuccess ? query.data.items : undefined;
  const names = useMemo(() => new Map(items?.map(row => [row.id, row.name])), [items]);
  return (id?: string | null) => id ? names.get(id) ?? t("dataflows.unresolved") : null;
}

export function useCatalogTagNames() {
  const tagName = useCatalogResourceName("Tags");
  return (ids?: string[] | null) => (ids ?? []).map(tagName).filter((name): name is string => !!name);
}
