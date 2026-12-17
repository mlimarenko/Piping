import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/shared/i18n";
import i18n from "@/shared/i18n";
import { listAuditLogs } from "@/features/audit/api";
import { formatAuditTimestamp } from "@/features/audit/lib/auditTime";
import { PermissionsContext, type PermissionsValue } from "@/shared/auth/permissionsContext";
import type { AuditEntry } from "@/shared/api/types";
import HostActivitySection, { HOST_ACTIVITY_SECTION_KEY } from "./HostActivitySection";

vi.mock("@/features/audit/api", () => ({ listAuditLogs: vi.fn() }));

const readAuditLogs = vi.mocked(listAuditLogs);

function entry(overrides: Partial<AuditEntry> = {}): AuditEntry {
  return {
    id: "event-1",
    timestamp: "2026-06-16T09:20:41Z",
    actor: "alice",
    actorKind: "user",
    action: "widget.opened",
    resourceType: "connection_target",
    resourceId: "host-1",
    context: { outcome: "succeeded", correlation: {}, display: {} },
    ...overrides,
  };
}

function permissions(scopeKey: string, allowed: boolean): PermissionsValue {
  return {
    roles: [],
    userId: scopeKey,
    scopeKey,
    isAdmin: false,
    can: (_action, _resource, scope) => allowed && scope === "entry",
    canAny: () => false,
    hasRole: () => false,
  };
}

function renderSection(initialExpanded: string[] = [], options: {
  allowed?: boolean;
  scopeKey?: string;
  seed?: (client: QueryClient) => void;
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  options.seed?.(client);
  const onToggle = vi.fn();
  const grant = permissions(options.scopeKey ?? "test:scope", options.allowed ?? true);
  const ui = (expanded: string[]) => (
    <PermissionsContext.Provider value={grant}>
      <QueryClientProvider client={client}>
        <HostActivitySection hostId="host-1" expanded={expanded} onToggle={onToggle} />
      </QueryClientProvider>
    </PermissionsContext.Provider>
  );
  const view = render(ui(initialExpanded));
  return { client, onToggle, update: (expanded: string[]) => view.rerender(ui(expanded)) };
}

describe("HostActivitySection", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    readAuditLogs.mockResolvedValue({ items: [], total: 0, limit: 20, offset: 0 });
  });

  it("keeps the audit feed idle until the section is expanded", async () => {
    const first = entry();
    readAuditLogs.mockResolvedValue({ items: [first], total: 1, limit: 20, offset: 0 });
    const { update } = renderSection();

    expect(readAuditLogs).not.toHaveBeenCalled();

    update([HOST_ACTIVITY_SECTION_KEY]);

    await waitFor(() => expect(readAuditLogs).toHaveBeenCalledWith({ targetIds: ["host-1"], limit: 20 }));
    expect(await screen.findByText("Widget opened")).toBeInTheDocument();
    const timestamp = formatAuditTimestamp(first.timestamp, i18n.resolvedLanguage ?? i18n.language);
    expect(screen.getByText(`alice · ${timestamp}`)).toBeInTheDocument();
  });

  it("shows the empty state only after a successful empty read", async () => {
    renderSection([HOST_ACTIVITY_SECTION_KEY]);

    expect(await screen.findByText("No audit entries")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("reports a failed read and retries it through the shared query", async () => {
    readAuditLogs
      .mockRejectedValueOnce(new Error("unavailable"))
      .mockResolvedValueOnce({ items: [entry()], total: 1, limit: 20, offset: 0 });
    const { update } = renderSection();

    update([HOST_ACTIVITY_SECTION_KEY]);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load audit events.");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));

    expect(await screen.findByText("Widget opened")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(readAuditLogs).toHaveBeenCalledTimes(2);
  });

  it("hides the section and never requests audit without VIEW_AUDIT", () => {
    renderSection([HOST_ACTIVITY_SECTION_KEY], { allowed: false });

    expect(screen.queryByRole("button", { name: "Events" })).not.toBeInTheDocument();
    expect(readAuditLogs).not.toHaveBeenCalled();
  });

  it("does not show a cached feed from another authorization scope", async () => {
    let resolveRead: (value: Awaited<ReturnType<typeof listAuditLogs>>) => void = () => {};
    readAuditLogs.mockReturnValue(new Promise(resolve => { resolveRead = resolve; }));
    renderSection([HOST_ACTIVITY_SECTION_KEY], {
      scopeKey: "scope-b",
      seed: client => client.setQueryData(["audit", "host", "scope-a", "host-1"], {
        items: [entry({ action: "old.scope.event" })],
        total: 1,
        limit: 20,
        offset: 0,
      }),
    });

    await waitFor(() => expect(readAuditLogs).toHaveBeenCalledWith({ targetIds: ["host-1"], limit: 20 }));
    expect(screen.queryByText("Old scope event")).not.toBeInTheDocument();

    resolveRead({ items: [], total: 0, limit: 20, offset: 0 });
    expect(await screen.findByText("No audit entries")).toBeInTheDocument();
  });
});
