import { useContext } from "react";
import { useQuery } from "@tanstack/react-query";
import { PermissionsContext } from "@/shared/auth/permissionsContext";
import { getObjectConflictLink } from "./sync-api";
import { isSyncId, syncConflictHref } from "./syncSections";

const normalizeId = (value: string) => value.trim().toLowerCase();

/**
 * Addresses of recorded discrepancies for an inventory object.
 *
 * Keyed by the current authorization scope, object type and object id, the read
 * has no freshness window, is aborted with the observer and confirms nothing
 * from cache: a retained pair, a check still running, a denial and a failed
 * read all resolve to an empty list. The card therefore never shows a link for a
 * previous scope, a previous object, or a discrepancy the server no longer
 * reports. Only a confirmed object row reaches this hook, so a list or a hover
 * cannot trigger the request.
 */
export function useObjectConflictHref(
  objectType: string | null,
  objectId: string | null,
): { providerId: string; providerName: string; conflictId: string; href: string }[] {
  const permissions = useContext(PermissionsContext);
  const scopeKey = permissions?.scopeKey ?? null;
  const readable = scopeKey !== null && (permissions?.can("READ", "INVENTORY") ?? false);
  const normalizedId = objectId ? normalizeId(objectId) : null;
  const usable = readable && !!objectType && !!normalizedId && isSyncId(normalizedId);
  const queryKey = ["inventory", "object-conflict", scopeKey, objectType, normalizedId] as const;
  const result = useQuery({
    queryKey,
    queryFn: ({ signal }) => {
      if (!objectType || !normalizedId) throw new Error("object conflict link requires a type and id");
      return getObjectConflictLink(objectType, normalizedId, signal);
    },
    enabled: usable,
    // A key change on an existing observer uses staleness, never a retained entry.
    staleTime: 0,
    refetchOnMount: "always",
    retry: false,
  });
  const checking = result.fetchStatus !== "idle";
  const isError = usable && result.isError && !checking;
  const isPending = usable && !isError && (result.isPending || checking || !result.isFetchedAfterMount);
  const links = usable && result.isSuccess && !isPending ? result.data : [];
  return links.filter(link => isSyncId(link.provider_id) && isSyncId(link.conflict_id))
    .map(link => ({
      providerId: link.provider_id,
      providerName: link.provider_name,
      conflictId: link.conflict_id,
      href: syncConflictHref(link.provider_id, link.conflict_id),
    }));
}
