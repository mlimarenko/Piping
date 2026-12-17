import { cleanup, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";

import { render } from "@/test/pageChrome";
import {
  PermissionsContext,
  type PermissionsValue,
} from "@/shared/auth/permissionsContext";
import type * as RunnersApi from "./runners-api";
import SiteRunnersPage from "./SiteRunnersPage";

const api = vi.hoisted(() => ({ listOutboundRunners: vi.fn(), listSiteOptions: vi.fn() }));

vi.mock("./runners-api", async (original) => ({
  ...(await original<typeof RunnersApi>()),
  listOutboundRunners: api.listOutboundRunners,
  listSiteOptions: api.listSiteOptions,
}));

function permissions(canManage: boolean): PermissionsValue {
  const can = (action: string, resourceType: string, scope?: string) => {
    if (scope === "entry") {
      if (action === "READ" && resourceType === "SETTINGS") return true;
      if (!canManage) return false;
      return (
        (action === "UPDATE" && resourceType === "SETTINGS") ||
        (action === "SECRET" && resourceType === "SECRET_VARIABLE")
      );
    }
    return action === "READ" && resourceType === "INVENTORY";
  };
  return {
    roles: [],
    userId: null,
    scopeKey: `test:site-runners:${canManage}`,
    isAdmin: false,
    can,
    canAny: (resourceType: string, actions: readonly string[], scope?: string) =>
      actions.some((action) => can(action, resourceType, scope)),
    hasRole: () => false,
  };
}

function renderPage(canManage = true) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <PermissionsContext.Provider value={permissions(canManage)}>
        <SiteRunnersPage />
      </PermissionsContext.Provider>
    </QueryClientProvider>,
  );
}

afterEach(cleanup);

describe("site runners page", () => {
  it("offers one connect action and restores it after cancelling", async () => {
    api.listOutboundRunners.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
    api.listSiteOptions.mockResolvedValue([]);
    renderPage();

    expect(await screen.findByText("No site runners")).toBeVisible();
    const open = screen.getByRole("button", { name: "Connect runner" });
    open.focus();
    fireEvent.click(open);
    const dialog = await screen.findByRole("dialog", { name: "Connect site runner" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(open).toHaveFocus());
  });

  it("lists the site and the actual enrollment and heartbeat state", async () => {
    api.listOutboundRunners.mockResolvedValue({
      items: [
        {
          runner_id: "00000000-0000-4000-8000-000000000001",
          name: "Clinic runner",
          generation: 1,
          site_id: "00000000-0000-4000-8000-000000000101",
          site_name: "Clinic",
          site_slug: "clinic",
          status: "pending_enrollment",
          last_seen_at: null,
          revoked_at: null,
          created_at: "2026-12-11T00:00:00Z",
          updated_at: "2026-12-11T00:00:00Z",
        },
        {
          runner_id: "00000000-0000-4000-8000-000000000002",
          name: "Warehouse runner",
          generation: 2,
          site_id: "00000000-0000-4000-8000-000000000102",
          site_name: "Warehouse",
          site_slug: "warehouse",
          status: "online",
          last_seen_at: "2026-12-11T00:01:00Z",
          revoked_at: null,
          created_at: "2026-12-11T00:00:00Z",
          updated_at: "2026-12-11T00:00:00Z",
        },
      ],
      total: 2,
      limit: 100,
      offset: 0,
    });

    renderPage();

    await waitFor(() => expect(api.listOutboundRunners).toHaveBeenCalled());
    expect(await screen.findByText("Clinic runner")).toBeVisible();
    expect(screen.getByText("Warehouse runner")).toBeVisible();
    expect(screen.getByText("Clinic · clinic")).toBeVisible();
    expect(screen.getByText("Awaiting enrollment")).toBeVisible();
    expect(screen.getByText("Online")).toBeVisible();
    expect(screen.getByText("Unavailable for current generation")).toBeVisible();
    expect(screen.queryByText("Never")).toBeNull();
    const warehouseRow = screen.getByText("Warehouse runner").closest("tr");
    expect(warehouseRow).not.toBeNull();
    expect(within(warehouseRow as HTMLElement).getByText(/2026/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Connect runner" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Replace access for Clinic runner at Clinic" })).toBeVisible();
  });

  it("does not admit rotate or revoke without the secret authority", async () => {
    api.listOutboundRunners.mockResolvedValue({
      items: [
        {
          runner_id: "00000000-0000-4000-8000-000000000003",
          name: "Depot runner",
          generation: 1,
          site_id: "00000000-0000-4000-8000-000000000103",
          site_name: "Depot",
          site_slug: "depot",
          status: "offline",
          last_seen_at: null,
          revoked_at: null,
          created_at: "2026-12-11T00:00:00Z",
          updated_at: "2026-12-11T00:00:00Z",
        },
      ],
      total: 1,
      limit: 100,
      offset: 0,
    });

    renderPage(false);

    expect(await screen.findByText("Depot runner")).toBeVisible();
    await waitFor(() =>
      expect(screen.queryByRole("button", { name: "Connect runner" })).toBeNull(),
    );
    expect(
      screen.queryByRole("button", { name: "Replace access for Depot runner at Depot" }),
    ).toBeNull();
  });
});
