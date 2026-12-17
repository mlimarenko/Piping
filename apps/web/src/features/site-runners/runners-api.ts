import { apiClient, unwrap } from "@/shared/api/client";
import type { components } from "@/shared/api/schema.gen";

export type OutboundRunnerStatus = components["schemas"]["OutboundRunnerStatus"];
export type OutboundRunnerRegistration = components["schemas"]["OutboundRunnerRegistration"];
export type OutboundRunnerListResponse = components["schemas"]["OutboundRunnerListResponse"];
export type GrantOutboundRunnerRequest = components["schemas"]["GrantOutboundRunnerRequest"];
export type RotateOutboundRunnerRequest = components["schemas"]["RotateOutboundRunnerRequest"];
export type RevokeOutboundRunnerRequest = components["schemas"]["RevokeOutboundRunnerRequest"];
export type OutboundRunnerIdentity = components["schemas"]["OutboundRunnerIdentity"];
export type RevokedOutboundRunner = components["schemas"]["RevokedOutboundRunner"];

export async function listOutboundRunners(
  params: { limit?: number; offset?: number } = {},
): Promise<OutboundRunnerListResponse> {
  return unwrap(
    await apiClient.GET("/api/v1/admin/playbook-runners", {
      params: {
        query: { limit: params.limit ?? 100, offset: params.offset ?? 0 },
      },
    }),
  );
}

export async function grantOutboundRunner(
  body: GrantOutboundRunnerRequest,
): Promise<OutboundRunnerIdentity> {
  return unwrap(await apiClient.POST("/api/v1/admin/playbook-runners", { body }));
}

export async function rotateOutboundRunner(
  runnerId: string,
  body: RotateOutboundRunnerRequest,
): Promise<OutboundRunnerIdentity> {
  return unwrap(
    await apiClient.POST("/api/v1/admin/playbook-runners/{id}/rotate", {
      params: { path: { id: runnerId } },
      body,
    }),
  );
}

export async function revokeOutboundRunner(
  runnerId: string,
  body: RevokeOutboundRunnerRequest,
): Promise<RevokedOutboundRunner> {
  return unwrap(
    await apiClient.POST("/api/v1/admin/playbook-runners/{id}/revoke", {
      params: { path: { id: runnerId } },
      body,
    }),
  );
}

/** A site option for the grant form; only the stable id is submitted. */
export interface SiteOption {
  id: string;
  name: string;
}

export async function listSiteOptions(
  search: string,
  signal?: AbortSignal,
): Promise<SiteOption[]> {
  const trimmed = search.trim();
  const raw = unwrap(
    await apiClient.GET("/api/v1/inventory/sites", {
      params: {
        query: {
          limit: 50,
          offset: 0,
          ...(trimmed ? { search: trimmed } : {}),
        },
      },
      signal,
    }),
  );
  return raw.items.map((site) => ({ id: site.id, name: site.name }));
}
