import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/shared/i18n";
import { testUuid } from "@/test/ids";
import type * as InventoryApi from "@/features/inventory/api";
import type * as CustomFieldsApi from "@/features/inventory/custom-fields-api";
import TreeNodeInspector from "./TreeNodeInspector";

const inventory = vi.hoisted(() => ({ listResources: vi.fn(), listInventoryRelationPage: vi.fn(), countInventoryResources: vi.fn(), listDeviceInterfaces: vi.fn(), listIpAddressesForDevice: vi.fn() }));
vi.mock("@/features/inventory/api", async (importOriginal) => ({
  ...await importOriginal<typeof InventoryApi>(),
  listResources: inventory.listResources,
  listInventoryRelationPage: inventory.listInventoryRelationPage,
  countInventoryResources: inventory.countInventoryResources,
  listDeviceInterfaces: inventory.listDeviceInterfaces,
  listIpAddressesForDevice: inventory.listIpAddressesForDevice,
}));
vi.mock("@/shared/auth/permissionsContext", () => ({
  usePermissions: () => ({ can: () => true, canAny: () => true, isAdmin: true, roles: [], scopeKey: "operator" }),
}));
vi.mock("@/features/inventory/custom-fields-api", async (importOriginal) => ({
  ...await importOriginal<typeof CustomFieldsApi>(),
  contentTypeIdForToken: (type: string) => Promise.resolve(testUuid(type)),
}));

describe("group inspector relation identity", () => {
  beforeEach(() => {
    window.localStorage.clear();
    inventory.listResources.mockReset();
    inventory.listInventoryRelationPage.mockReset();
    inventory.countInventoryResources.mockReset();
    inventory.countInventoryResources.mockResolvedValue(1);
    inventory.listDeviceInterfaces.mockReset();
    inventory.listIpAddressesForDevice.mockReset();
    inventory.listDeviceInterfaces.mockResolvedValue([]);
    inventory.listIpAddressesForDevice.mockResolvedValue([]);
    inventory.listInventoryRelationPage.mockResolvedValue({ rows: [{ id: "device-1", name: "server-1" }], total: 1 });
  });

  it.each([true, false])("loads a site relation without opening details (host FK: %s)", async (withFk) => {
    const siteId = testUuid("site-1");
    inventory.listResources.mockResolvedValue({ items: [{ id: siteId, name: "Datacenter" }], total: 1, limit: 1000, offset: 0 });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter><TreeNodeInspector
      node={{ type: "site", id: "site-node", name: "Datacenter", hosts: [{ id: testUuid("host-1"), name: "host", targetKind: "device", ...(withFk ? { siteId } : {}) }] }}
      onClose={() => {}}
    /></MemoryRouter></QueryClientProvider>);

    expect(inventory.listInventoryRelationPage).not.toHaveBeenCalled();
    const devices = screen.getByRole("button", { name: /^Devices/ });
    fireEvent.click(devices);
    await waitFor(() => expect(inventory.listInventoryRelationPage).toHaveBeenCalledWith("Devices", { site_id: siteId }, expect.any(AbortSignal)));
    expect(await screen.findByText("server-1")).toBeInTheDocument();
    await waitFor(() => expect(devices).toHaveTextContent("1"));
    if (withFk) expect(inventory.listResources).not.toHaveBeenCalled();
    else expect(inventory.listResources).toHaveBeenCalledWith("Sites");
    expect(screen.getByRole("button", { name: "Details" })).toHaveAttribute("aria-expanded", "false");
    expect(screen.getByRole("button", { name: /^Contacts/ })).toHaveAttribute("aria-expanded", "false");
  });

  it("does not show an empty collection while parent identity is resolving", async () => {
    let finishLookup!: (value: { items: { id: string; name: string }[]; total: number; limit: number; offset: number }) => void;
    inventory.listResources.mockImplementation(() => new Promise((resolve) => { finishLookup = resolve; }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter><TreeNodeInspector
      node={{ type: "site", id: "site-node", name: "Datacenter", hosts: [] }} onClose={() => {}}
    /></MemoryRouter></QueryClientProvider>);
    fireEvent.click(screen.getByRole("button", { name: /^Devices/ }));
    expect(inventory.listInventoryRelationPage).not.toHaveBeenCalled();
    expect(screen.queryByText("No devices")).not.toBeInTheDocument();
    finishLookup({ items: [{ id: "site-1", name: "Datacenter" }], total: 1, limit: 1000, offset: 0 });
    expect(await screen.findByText("server-1")).toBeInTheDocument();
  });

  it("hides a confirmed empty relation without requiring expansion", async () => {
    inventory.listInventoryRelationPage.mockResolvedValue({ rows: [], total: 0 });
    inventory.countInventoryResources.mockResolvedValue(0);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter><TreeNodeInspector
      node={{ type: "site", id: "site-node", name: "Datacenter", hosts: [{ id: testUuid("host-1"), name: "host", targetKind: "device", siteId: testUuid("site-1") }] }} onClose={() => {}}
    /></MemoryRouter></QueryClientProvider>);
    const devices = screen.getByRole("button", { name: /^Devices/ });
    expect(devices).not.toHaveTextContent("0");
    await waitFor(() => expect(screen.queryByRole("button", { name: /^Devices/ })).not.toBeInTheDocument());
    expect(inventory.countInventoryResources).toHaveBeenCalledWith("Devices", expect.any(AbortSignal), { site_id: testUuid("site-1") });
    expect(inventory.listInventoryRelationPage).not.toHaveBeenCalled();
  });

  it("uses the contact assignment total rather than the visible page length", async () => {
    const siteId = testUuid("site-1");
    inventory.countInventoryResources.mockImplementation((entity) => Promise.resolve(entity === "Contact Assignments" ? 73 : 0));
    inventory.listInventoryRelationPage.mockResolvedValue({
      rows: [{ id: testUuid("assignment"), contactName: "Night shift" }], total: 74,
    });
    inventory.listResources.mockResolvedValue({ items: [] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    render(<QueryClientProvider client={client}><MemoryRouter><TreeNodeInspector
      node={{ type: "site", id: "site", name: "Datacenter", hosts: [{ id: testUuid("host"), name: "host", targetKind: "device", siteId }] }}
      onClose={() => {}}
    /></MemoryRouter></QueryClientProvider>);

    const contacts = screen.getByRole("button", { name: /^Contacts/ });
    await waitFor(() => expect(contacts).toHaveTextContent("73"));
    const filter = { object_id: siteId, content_type: testUuid("dcim.site") };
    expect(inventory.countInventoryResources).toHaveBeenCalledWith("Contact Assignments", expect.any(AbortSignal), filter);
    expect(inventory.listInventoryRelationPage).not.toHaveBeenCalled();
    expect(inventory.listResources).not.toHaveBeenCalled();

    fireEvent.click(contacts);
    expect(await screen.findByText("Night shift")).toBeInTheDocument();
    expect(contacts).toHaveTextContent("74");
    expect(inventory.listInventoryRelationPage).toHaveBeenCalledWith("Contact Assignments", filter, expect.any(AbortSignal));
    fireEvent.click(contacts);
    expect(contacts).toHaveTextContent("74");
  });

  it("does not reuse a Site's contacts for a Region with the same UUID", async () => {
    const id = testUuid("shared");
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    inventory.countInventoryResources.mockImplementation((_entity, _signal, filters: Record<string, string>) =>
      Promise.resolve(filters.content_type === testUuid("dcim.site") ? 73 : 0));
    const card = (type: "site" | "region") => <QueryClientProvider client={client}><MemoryRouter><TreeNodeInspector
      node={{ type, id: type, name: type, hosts: [{ id: testUuid("host"), name: "host", targetKind: "device", siteId: id, regionId: id }] }}
      onClose={() => {}}
    /></MemoryRouter></QueryClientProvider>;
    const view = render(card("site"));
    await waitFor(() => expect(screen.getByRole("button", { name: /^Contacts/ })).toHaveTextContent("73"));
    view.rerender(card("region"));
    expect(screen.getByRole("button", { name: /^Contacts/ })).not.toHaveTextContent("73");
    await waitFor(() => expect(screen.getByRole("button", { name: /^Contacts/ })).toHaveTextContent("0"));
    expect(inventory.countInventoryResources).toHaveBeenCalledWith("Contact Assignments", expect.any(AbortSignal), {
      object_id: id, content_type: testUuid("dcim.region"),
    });
  });

  it("can open rows even when the background count failed", async () => {
    inventory.countInventoryResources.mockRejectedValue(new Error("unavailable"));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><MemoryRouter><TreeNodeInspector
      node={{ type: "site", id: "site", name: "Datacenter", hosts: [{ id: testUuid("host"), name: "host", targetKind: "device", siteId: testUuid("site") }] }}
      onClose={() => {}}
    /></MemoryRouter></QueryClientProvider>);
    const devices = screen.getByRole("button", { name: /^Devices/ });
    await waitFor(() => expect(devices.querySelector('[role="img"]')).not.toBeNull());
    fireEvent.click(devices);
    expect(await screen.findByText("server-1")).toBeInTheDocument();
    expect(devices.querySelector('[role="img"]')).toBeNull();
  });

  it("leaves the collapsed interface count unknown until its response", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const host = { id: testUuid("host-1"), name: "host", targetKind: "device" as const, deviceId: testUuid("device-1") };
    render(<QueryClientProvider client={client}><MemoryRouter><TreeNodeInspector
      node={{ type: "host", id: host.id, name: host.name, host, hosts: [host] }} onClose={() => {}}
    /></MemoryRouter></QueryClientProvider>);
    const interfaces = screen.getByRole("button", { name: /^Interfaces/ });
    expect(interfaces).not.toHaveTextContent("0");
    expect(inventory.listDeviceInterfaces).not.toHaveBeenCalled();
    expect(inventory.listIpAddressesForDevice).not.toHaveBeenCalled();
    fireEvent.click(interfaces);
    await waitFor(() => expect(screen.getByRole("button", { name: /^Interfaces/ })).toHaveTextContent("0"));
    expect(inventory.listDeviceInterfaces).toHaveBeenCalledTimes(1);
    expect(inventory.listIpAddressesForDevice).toHaveBeenCalledTimes(1);
  });
});
