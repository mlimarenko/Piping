import { useQuery } from "@tanstack/react-query";

import { apiClient, unwrap } from "@/shared/api/client";
import type { components } from "@/shared/api/schema.gen";
import { usePermissions } from "@/shared/auth/permissionsContext";

export type SelectableSiteRunnerStatus = components["schemas"]["OutboundRunnerStatus"];
export type SelectableSiteRunner = components["schemas"]["SelectableSiteRunner"];
export type SelectableSiteRunnerList = components["schemas"]["SelectableSiteRunnerList"];

/** Only the identity and generation are persisted or sent back. */
export interface SiteRunnerSelection {
  runner_id: string;
  generation: number;
}

/** `ExecuteNative × SITE_RUNNER` filtering is applied by the server. */
export async function listSelectableSiteRunners(
  signal?: AbortSignal,
): Promise<SelectableSiteRunner[]> {
  const raw = unwrap(
    await apiClient.GET("/api/v1/playbooks/site-runners", { signal }),
  );
  return raw.items;
}

/**
 * The single permissions-scoped choices read for every operator surface.
 * Permission scope is part of the key so a different principal never reuses
 * another caller's filtered list.
 */
export function useSelectableSiteRunners(enabled = true) {
  const { scopeKey } = usePermissions();
  return useQuery({
    queryKey: ["site-runners", "selectable", scopeKey],
    queryFn: ({ signal }) => listSelectableSiteRunners(signal),
    enabled,
    retry: false,
    gcTime: 0,
  });
}
