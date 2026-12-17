import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { render } from "@/test/pageChrome";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useNavigate } from "react-router";
import type { ReactElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/shared/i18n";
import InventoryResources from "./InventoryResources";
import type * as InventoryApi from "@/features/inventory/api";
import { ApiError } from "@/shared/api/client";
import { CATEGORIZED_ENTITIES } from "@/features/inventory/components/inventory/inventoryCategories";
import { AllPermissions } from "@/test/permissions";
import en from "@/shared/i18n/locales/en";
import { PermissionsContext } from "@/shared/auth/permissionsContext";
import { RequireCapability } from "@/shared/auth/permissions";
import { useLocation } from "react-router";
import { TooltipProvider } from "@/shared/ui-primitives/tooltip";

const apiMocks = vi.hoisted(() => ({
  listResources: vi.fn(),
  listAllResources: vi.fn(),
  listResourcesForTable: vi.fn(),
  countInventoryResources: vi.fn(),
  getResource: vi.fn(),
  updateResource: vi.fn(),
  createResource: vi.fn(),
  deleteResource: vi.fn(),
  bulkUpdateResources: vi.fn(),
  listContentTypes: vi.fn(),
  listCustomFields: vi.fn(),
  listFields: vi.fn(),
}));

beforeEach(() => {
  apiMocks.countInventoryResources.mockReset();
  apiMocks.countInventoryResources.mockResolvedValue(0);
  apiMocks.listAllResources.mockResolvedValue([]);
  apiMocks.listContentTypes.mockResolvedValue([]);
  apiMocks.listCustomFields.mockResolvedValue({ items: [] });
  apiMocks.listFields.mockImplementation((context: string) => Promise.resolve({ context, fields: ["name", "status"].map((field) => ({ field, label_key: field, label: field, value_type: "string", category_entity: null, sortable: true, filterable: true, searchable: true })), ordering: [{ field: "name", direction: "asc" }] }));
});

vi.mock("@/features/inventory/list-fields-api", () => ({ listInventoryFields: apiMocks.listFields }));

vi.mock("@/features/inventory/custom-fields-api", async (original) => ({
  ...(await original()),
  listContentTypes: apiMocks.listContentTypes,
  listCustomFields: apiMocks.listCustomFields,
}));

vi.mock("@/features/inventory/api", async (importOriginal) => {
  const actual = await importOriginal<typeof InventoryApi>();
  return {
    ...actual,
    listResources: apiMocks.listResources,
    listAllResources: apiMocks.listAllResources,
    listResourcesForTable: apiMocks.listResourcesForTable,
    countInventoryResources: apiMocks.countInventoryResources,
    getResource: apiMocks.getResource,
    updateResource: apiMocks.updateResource,
    createResource: apiMocks.createResource,
    deleteResource: apiMocks.deleteResource,
    bulkUpdateResources: apiMocks.bulkUpdateResources,
  };
});

vi.mock("@/shared/hooks/useTablePageSize", () => ({
  useTablePageSize: () => ({ value: 25, setValue: vi.fn() }),
}));

vi.mock("@/shared/forms/EntityCreateEditor", () => ({
  default: ({ open }: { open: boolean }) =>
    open ? <div role="dialog">Create resource</div> : null,
}));

vi.mock("@/features/inventory/components/inventory/BulkEditDialog", () => ({
  default: ({ open, onApply }: { open: boolean; onApply: (patch: Record<string, string>) => void }) =>
    open ? (
      <div role="dialog">
        <button type="button" onClick={() => onApply({ status: "active" })}>
          Apply bulk edit
        </button>
      </div>
    ) : null,
}));

vi.mock("@/features/inventory/components/cabling-workstation/CablingWorkstation", () => ({
  default: () => <div>Cabling workstation pane</div>,
}));

function renderWithClient(ui: ReactElement, suppliedClient?: QueryClient) {
  const client = suppliedClient ?? new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return render(
    <QueryClientProvider client={client}>
      <TooltipProvider><AllPermissions>{ui}</AllPermissions></TooltipProvider>
    </QueryClientProvider>,
  );
}

function CurrentBookmark() {
  const location = useLocation();
  return <output aria-label="Bookmark">{location.search}</output>;
}

function HistoryControls() {
  const navigate = useNavigate();
  return <>
    <button onClick={() => void navigate(-1)}>Back</button>
    <button onClick={() => void navigate(1)}>Forward</button>
  </>;
}

function CurrentPath() {
  return <output aria-label="Current route">{useLocation().pathname}</output>;
}

describe("scoped contact assignments", () => {
  const objectId = "00000000-0000-4000-8000-000000000211";
  const bookmark = `/inventory/resources?entity=Contact+Assignments&content_type=inventory.application&object_id=${objectId}`;

  beforeEach(() => {
    vi.clearAllMocks();
    apiMocks.listResources.mockResolvedValue({ items: [], total: 0 });
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 });
  });

  it("waits for typed scope, filters on the server, and restores scope with Back", async () => {
    let resolveTypes!: (types: unknown[]) => void;
    apiMocks.listContentTypes.mockReturnValue(new Promise(resolve => { resolveTypes = resolve; }));
    renderWithClient(<MemoryRouter initialEntries={[bookmark]}><InventoryResources /><CurrentBookmark /><HistoryControls /></MemoryRouter>);
    await waitFor(() => expect(apiMocks.listContentTypes).toHaveBeenCalled());
    expect(apiMocks.listResourcesForTable).not.toHaveBeenCalled();
    resolveTypes([{ id: "type-app", token: "inventory.application", app_label: "inventory", model: "application", label: "Application" }]);
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith("Contact Assignments", expect.objectContaining({ filters: { content_type: ["type-app"], object_id: [objectId] } })));
    fireEvent.click(screen.getByRole("button", { name: "Show all contact assignments" }));
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith("Contact Assignments", expect.objectContaining({ filters: {} })));
    expect(screen.getByLabelText("Bookmark")).not.toHaveTextContent("object_id");
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    await waitFor(() => expect(screen.getByLabelText("Bookmark")).toHaveTextContent(`object_id=${objectId}`));
    expect(screen.getByText("Contact assignments for this object")).toBeInTheDocument();
  });

  it("never substitutes an unfiltered list for an unknown content type", async () => {
    renderWithClient(<MemoryRouter initialEntries={[bookmark]}><InventoryResources /></MemoryRouter>);
    await screen.findAllByText("Contact assignments for an unknown object");
    expect(apiMocks.listResourcesForTable).not.toHaveBeenCalled();
  });
});

function collectVisibleHeaderNames(): string[] {
  return screen
    .getAllByRole("columnheader")
    .map((header) => header.textContent?.trim())
    .filter((value): value is string => Boolean(value));
}

function collectCheckedColumnSettingNames(dialog: HTMLElement): string[] {
  return within(dialog)
    .getAllByRole("checkbox", { checked: true })
    .map((entry) => entry.querySelector('[data-slot="column-label"]')?.textContent?.trim())
    .filter((value): value is string => Boolean(value));
}

function expectUnique(values: string[], scope: string) {
  expect(values.length, `${scope}: values`).toBeGreaterThan(0);
  expect(new Set(values).size, `${scope}: ${values.join(", ")}`).toBe(values.length);
}

/** Rail counts use the dedicated endpoint, never the table list request. */
function countInventoryResourceCalls(entity?: string) {
  return apiMocks.countInventoryResources.mock.calls.filter(
    ([called]) => entity === undefined || called === entity,
  );
}

function recordCountCalls(
  implementation: (entity: string, signal: AbortSignal) => Promise<number> = () => Promise.resolve(0),
) {
  const calls: Array<{ entity: string; at: number; signal: AbortSignal }> = [];
  apiMocks.countInventoryResources.mockImplementation((entity: string, signal: AbortSignal) => {
    calls.push({ entity, at: performance.now(), signal });
    return implementation(entity, signal);
  });
  return calls;
}

/** The list query for an entity; the count query shares the same key prefix. */
function pageQueryFor(client: QueryClient, entity: string) {
  return client
    .getQueryCache()
    .findAll({ queryKey: ["inventory", "resources", entity] })
    .find((query) => typeof query.queryKey[3] === "object");
}

/** Mirrors the fixed principal in `AllPermissions`; counts are scoped per principal. */
const COUNT_SCOPE_KEY = "test:allow-all";

function countKey(entity: string) {
  return ["inventory", "resources", entity, "count", COUNT_SCOPE_KEY] as const;
}

/** Mirrors the app QueryClient policy (`app/App.tsx`) for freshness tests. */
function freshnessClient() {
  return new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
}

describe("InventoryResources list", () => {
  it("uses the custom field name for an empty label in headers and column settings", async () => {
    apiMocks.listContentTypes.mockResolvedValue([{ id: "site-type", token: "dcim.site" }]);
    apiMocks.listCustomFields.mockResolvedValue({ items: [{ name: "rack_capacity", label: "", field_type: "boolean", ui_visible: "visible", filter_logic: "exact", is_secret: false }] });
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [{ id: "site-1", name: "Main site", type: "site", customFields: { rack_capacity: true } }], total: 1, limit: 25, offset: 0 });
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Sites"]}><InventoryResources /></MemoryRouter>);
    expect(await screen.findByRole("columnheader", { name: /rack_capacity/i })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /filter: rack_capacity/i })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^columns$/i }));
    expect(within(await screen.findByRole("dialog")).getByRole("checkbox", { name: /rack_capacity/i })).toBeInTheDocument();
  });
  it("keeps a multi-key override across pages and promotes a header without losing its tail", async () => {
    apiMocks.listResources.mockResolvedValue({ items: [], total: 0 });
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [{ id: "device-1", name: "Device 1", type: "device", status: "active" }], total: 60, limit: 25, offset: 0 });
    const ordering = [{ field: "name", direction: "asc" }, { field: "status", direction: "desc" }];
    const url = `/inventory/resources?entity=Devices&ordering=${encodeURIComponent(JSON.stringify(ordering))}`;
    renderWithClient(<MemoryRouter initialEntries={[url]}><InventoryResources /></MemoryRouter>);
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith("Devices", expect.objectContaining({ offset: 0, ordering })));
    await screen.findByRole("cell", { name: "Device 1" });
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith("Devices", expect.objectContaining({ offset: 25, ordering })));
    fireEvent.click(within(screen.getByRole("columnheader", { name: /status/i })).getByRole("button", { name: "Status" }));
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith("Devices", expect.objectContaining({ offset: 0, ordering: [{ field: "status", direction: "asc" }, { field: "name", direction: "asc" }] })));
  });

  it("honors explicit empty ordering and does not request rows before matching metadata", async () => {
    apiMocks.listResources.mockResolvedValue({ items: [], total: 0 });
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 });
    let resolve!: (value: unknown) => void;
    apiMocks.listFields.mockReturnValue(new Promise((done) => { resolve = done; }));
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Devices&ordering=%5B%5D"]}><InventoryResources /></MemoryRouter>);
    expect(apiMocks.listResourcesForTable).not.toHaveBeenCalled();
    resolve({ context: "dcim.device", fields: [], ordering: [{ field: "name", direction: "asc" }] });
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith("Devices", expect.objectContaining({ ordering: [] })));
  });
  it("does not use metadata from a different context", async () => {
    apiMocks.listResources.mockResolvedValue({ items: [], total: 0 });
    apiMocks.listFields.mockResolvedValue({ context: "dcim.site", fields: [], ordering: [] });
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Devices"]}><InventoryResources /></MemoryRouter>);
    await waitFor(() => expect(apiMocks.listFields).toHaveBeenCalledWith("dcim.device"));
    fireEvent.keyDown(screen.getByRole("button", { name: "List actions" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Ordering" }));
    expect(screen.getByRole("combobox", { name: "Add ordering key" })).toBeDisabled();
    expect(apiMocks.listResourcesForTable).not.toHaveBeenCalled();
  });
  it("reports failed ordering metadata as an error and recovers on retry", async () => {
    let metadataCalls = 0;
    apiMocks.listFields.mockImplementation((context: string) => {
      metadataCalls += 1;
      if (metadataCalls === 1) return Promise.reject(new Error("Ordering metadata unavailable"));
      return Promise.resolve({ context, fields: [{ field: "name", label_key: "name", label: "name", value_type: "string", category_entity: null, sortable: true, filterable: true, searchable: true }], ordering: [{ field: "name", direction: "asc" }] });
    });
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [], total: 4, limit: 25, offset: 0 });
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Devices"]}><InventoryResources /></MemoryRouter>);
    expect(await screen.findByRole("link", { name: "Devices Count unavailable" })).toBeVisible();
    // Without its metadata the page query stays idle, so no row request exists
    // and the failed metadata state must reach the table's error branch.
    expect(apiMocks.listResourcesForTable).not.toHaveBeenCalledWith("Devices", expect.objectContaining({ limit: 25 }));
    expect(screen.getByRole("button", { name: "Retry" })).toBeVisible();
    const categories = screen.getByRole("navigation", { name: "Inventory Resources" });
    expect(within(categories).getByRole("link", { name: "DCIM Count unavailable" })).toBeVisible();
    // An idle page cannot seed or gate a background count for its own entity.
    expect(apiMocks.countInventoryResources).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("link", { name: "Devices 4" })).toBeVisible();
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith("Devices", expect.objectContaining({ limit: 25 })));
    expect(within(categories).queryByRole("link", { name: "DCIM Count unavailable" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  });
  it("uses the server preference without sending an explicit override", async () => {
    apiMocks.listResources.mockResolvedValue({ items: [], total: 0 });
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [{ id: "device-1", name: "Device 1", type: "device" }], total: 1, limit: 25, offset: 0 });
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Devices"]}><InventoryResources /></MemoryRouter>);
    await screen.findByRole("cell", { name: "Device 1" });
    expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith("Devices", expect.objectContaining({ ordering: undefined }));
    expect(screen.getByRole("columnheader", { name: /name/i })).toHaveAttribute("aria-sort", "ascending");
  });
  it("hydrates a wireless group cell without inventing an unsupported FK filter", async () => {
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [{ id: "lan", name: "Campus Staff", ssid: "Campus Staff", type: "wireless_lan", groupId: "group-uuid" }], total: 1, limit: 25, offset: 0 });
    apiMocks.listAllResources.mockImplementation((entity: string) => Promise.resolve(entity === "Wireless LAN Groups" ? [{ id: "group-uuid", name: "Campus Wi-Fi", type: "wireless_lan_group" }] : []));
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Wireless%20LANs"]}><InventoryResources /></MemoryRouter>);
    expect(await screen.findByRole("cell", { name: "Campus Wi-Fi" })).toBeInTheDocument();
    expect(screen.queryByRole("cell", { name: "group-uuid" })).not.toBeInTheDocument();
    expect(apiMocks.listAllResources).toHaveBeenCalledWith("Wireless LAN Groups");
  });
  it("renders an unnamed FHRP group label without mutating its actual name", async () => {
    const group = Object.freeze({ id: "fhrp-unnamed", name: "", type: "fhrp_group", protocol: "vrrp3", fhrpGroupNumber: "10" });
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [group], total: 1, limit: 25, offset: 0 });
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=FHRP%20Groups"]}><InventoryResources /></MemoryRouter>);
    expect(await screen.findByText("vrrp3 10")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Actions: vrrp3 10" })).toBeInTheDocument();
    expect(group.name).toBe("");
  });
  it.each([false, true])("PWA-116 target repair gives permission-aware empty guidance (create=%s)", async create => {
    const permissions = { roles: [], userId: null, scopeKey: "test-fixture", isAdmin: false, can: (action: string) => action === "READ" || (create && action === "CREATE"), canAny: () => false, hasRole: () => false };
    renderWithClient(<PermissionsContext.Provider value={permissions}><MemoryRouter initialEntries={["/inventory/resources?entity=Devices"]}><InventoryResources /><CurrentPath /></MemoryRouter></PermissionsContext.Provider>);
    await screen.findByText("No Devices");
    if (create) {
      expect(screen.getByText("Create your first Device entry")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Add Device" }));
      await waitFor(() => expect(screen.getByLabelText("Current route")).toHaveTextContent(/\/inventory\/resources\/.*\/new$/));
    } else {
      expect(screen.queryByText("Create your first Device entry")).not.toBeInTheDocument();
      expect(screen.getByText("No records are available in this view.")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Add Device" })).not.toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Create" })).not.toBeInTheDocument();
    }
  });

  it("PWA-116 target repair preserves the existing READ route guard", () => {
    const permissions = { roles: [], userId: null, scopeKey: "test-fixture", isAdmin: false, can: () => false, canAny: () => false, hasRole: () => false };
    renderWithClient(<PermissionsContext.Provider value={permissions}><MemoryRouter><RequireCapability check={p => p.can("READ", "INVENTORY")}><InventoryResources /></RequireCapability></MemoryRouter></PermissionsContext.Provider>);
    expect(screen.queryByRole("heading", { name: "Sites" })).not.toBeInTheDocument();
    expect(apiMocks.listResourcesForTable).not.toHaveBeenCalled();
  });

  it("PWA-116 target repair returns reset focus to the surviving search control", async () => {
    apiMocks.listResourcesForTable.mockImplementation((_entity, query) => Promise.resolve({ items: query.search ? [] : [{ id: "fixture-device", name: "Fixture device", type: "device" }], total: query.search ? 0 : 1 }));
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Devices"]}><InventoryResources /></MemoryRouter>);
    const search = await screen.findByPlaceholderText("Search Devices...");
    fireEvent.change(search, { target: { value: "no-match" } });
    const reset = await screen.findByRole("button", { name: "Reset search and filters" });
    reset.focus();
    fireEvent.click(reset);
    await screen.findByText("Fixture device");
    await waitFor(() => expect(search).toHaveFocus());
    expect(search).toHaveValue("");
    expect(screen.queryByRole("button", { name: "Reset search and filters" })).not.toBeInTheDocument();
    expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith("Devices", expect.objectContaining({ search: undefined, filters: {}, offset: 0 }));
  });

  it("PWA-116 target repair resets a nonzero page but retains sort, size and columns", async () => {
    apiMocks.listResourcesForTable.mockImplementation((_entity, query) => Promise.resolve({ items: query.search ? [] : [{ id: "fixture-device", name: "Fixture device", type: "device" }], total: 60, limit: query.limit, offset: query.offset }));
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Devices"]}><InventoryResources /></MemoryRouter>);
    await screen.findByText("Fixture device");
    fireEvent.click(screen.getByRole("button", { name: "Name" }));
    const headers = collectVisibleHeaderNames();
    const search = screen.getByPlaceholderText("Search Devices...");
    fireEvent.change(search, { target: { value: "no-match" } });
    await screen.findByRole("button", { name: "Reset search and filters" });
    fireEvent.click(screen.getByRole("button", { name: "Next page" }));
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith("Devices", expect.objectContaining({ offset: 25, ordering: [{ field: "name", direction: "desc" }], limit: 25 })));
    fireEvent.click(await screen.findByRole("button", { name: "Reset search and filters" }));
    await screen.findByText("Fixture device");
    await waitFor(() => expect(search).toHaveFocus());
    expect(collectVisibleHeaderNames()).toEqual(headers);
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith("Devices", expect.objectContaining({ offset: 0, ordering: [{ field: "name", direction: "desc" }], limit: 25, search: undefined, filters: {} })));
  });
  beforeEach(() => {
    apiMocks.listResources.mockResolvedValue({ items: [], total: 0 });
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 });
    apiMocks.updateResource.mockResolvedValue({ id: "site-a", name: "Site A" });
    apiMocks.createResource.mockResolvedValue({ id: "created", name: "Created" });
    apiMocks.deleteResource.mockResolvedValue(undefined);
    apiMocks.bulkUpdateResources.mockResolvedValue({ updated: [], failed: [] });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("names the active entity in the heading and keeps categories accessible", async () => {
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Devices"]}>
        <InventoryResources />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("heading", { level: 1, name: "Devices" })).toBeInTheDocument();
    const navigation = screen.getByRole("navigation", { name: "Inventory Resources" });
    expect(within(navigation).getByRole("link", { name: /^DCIM/ })).toHaveAttribute("aria-current", "page");
    fireEvent.click(within(navigation).getByRole("link", { name: /^Virtualization/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Clusters" })).toBeInTheDocument();
  });

  // Rail counts describe the unfiltered size of each collection. The open page
  // seeds its own total; the other real entities of the category are counted
  // automatically, one request at a time, behind foreground reads and writes.
  it("seeds the active unfiltered page total as its own count", async () => {
    const client = freshnessClient();
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [], total: 5, limit: 25, offset: 0 });
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Tenants"]}>
        <InventoryResources />
      </MemoryRouter>,
      client,
    );
    expect(await screen.findByRole("link", { name: "Tenants 5" })).toHaveAttribute("aria-current", "page");
    await waitFor(() => expect(countInventoryResourceCalls()).not.toHaveLength(0));
    // The page envelope already answers the active entity: it is never counted twice.
    expect(countInventoryResourceCalls("Tenants")).toHaveLength(0);
    const page = pageQueryFor(client, "Tenants");
    expect(page).toBeDefined();
    await waitFor(() => expect(client.getQueryState(countKey("Tenants"))?.data).toBe(5));
    // The seed keeps the page's own observation time instead of looking fresher.
    expect(client.getQueryState(countKey("Tenants"))?.dataUpdatedAt).toBe(page?.state.dataUpdatedAt);
  });

  it("counts the rest of the category automatically, one request at a time", async () => {
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [], total: 5, limit: 25, offset: 0 });
    const pending = new Map<string, (count: number) => void>();
    const calls = recordCountCalls((entity, signal) => new Promise<number>((resolve, reject) => {
      pending.set(entity, resolve);
      signal.addEventListener("abort", () => reject(new Error("count request aborted")), { once: true });
    }));
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Tenants"]}><InventoryResources /></MemoryRouter>);
    expect(await screen.findByRole("link", { name: "Tenants 5" })).toBeVisible();
    await waitFor(() => expect(calls).toHaveLength(1));
    const first = calls[0];
    expect(first?.entity).toBe("Tenant Groups");
    // An unread background count carries no badge; it is never rendered as zero.
    expect(screen.getByRole("link", { name: "Tenant Groups" })).toBeVisible();
    // No second request may start while the first one is still open.
    expect(calls).toHaveLength(1);
    pending.get("Tenant Groups")?.(3);
    expect(await screen.findByRole("link", { name: "Tenant Groups 3" })).toBeVisible();
    await waitFor(() => expect(calls).toHaveLength(2));
    const second = calls[1];
    expect(second?.entity).toBe("Contacts");
    expect((second?.at ?? 0) - (first?.at ?? 0)).toBeGreaterThanOrEqual(150);
  });

  it("shows an unavailable count separately from a confirmed zero", async () => {
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [], total: 5, limit: 25, offset: 0 });
    apiMocks.countInventoryResources.mockImplementation((entity: string) =>
      entity === "Tenant Groups" ? Promise.reject(new Error("count failed")) : Promise.resolve(0));
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Tenants"]}><InventoryResources /></MemoryRouter>);
    expect(await screen.findByRole("link", { name: "Tenant Groups Count unavailable" }, { timeout: 2000 })).toBeVisible();
    expect(await screen.findByRole("link", { name: "Contacts 0" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Tenant Groups 0" })).not.toBeInTheDocument();
    const categories = screen.getByRole("navigation", { name: "Inventory Resources" });
    expect(within(categories).getByRole("link", { name: "Tenancy & Contacts Count unavailable" })).toBeVisible();
  });

  it("does not publish a narrowed page total as the collection count", async () => {
    const client = freshnessClient();
    let resolveFiltered!: (page: { items: []; total: number; limit: number; offset: number }) => void;
    apiMocks.listResourcesForTable.mockImplementation((_entity, query) =>
      query.search
        ? new Promise((resolve) => { resolveFiltered = resolve; })
        : Promise.resolve({ items: [], total: 5, limit: 25, offset: 0 }));
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Tenants"]}><InventoryResources /></MemoryRouter>, client);
    expect(await screen.findByRole("link", { name: "Tenants 5" })).toBeVisible();
    fireEvent.change(screen.getByPlaceholderText("Search Tenants..."), { target: { value: "acme" } });
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith("Tenants", expect.objectContaining({ search: "acme" })));
    resolveFiltered({ items: [], total: 1, limit: 25, offset: 0 });
    await waitFor(() => {
      const filtered = client.getQueryCache()
        .findAll({ queryKey: ["inventory", "resources", "Tenants"] })
        .find((query) => (query.queryKey[3] as { search?: string } | undefined)?.search === "acme");
      expect((filtered?.state.data as { total?: number } | undefined)?.total).toBe(1);
    });
    expect(screen.queryByRole("link", { name: "Tenants 1" })).not.toBeInTheDocument();
    // The fresh collection count stays visible while the page is narrowed.
    expect(screen.getByRole("link", { name: "Tenants 5" })).toBeVisible();
  });

  it("counts a contact-scoped collection without filters", async () => {
    const objectId = "00000000-0000-4000-8000-000000000212";
    apiMocks.listContentTypes.mockResolvedValue([{ id: "type-app", token: "inventory.application", app_label: "inventory", model: "application", label: "Application", supported_for_custom_fields: false }]);
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [], total: 2, limit: 25, offset: 0 });
    apiMocks.countInventoryResources.mockImplementation((entity: string) =>
      Promise.resolve(entity === "Contact Assignments" ? 1 : 0));
    renderWithClient(
      <MemoryRouter initialEntries={[`/inventory/resources?entity=Contact+Assignments&content_type=inventory.application&object_id=${objectId}`]}>
        <InventoryResources />
      </MemoryRouter>,
    );
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith("Contact Assignments", expect.objectContaining({ filters: { content_type: ["type-app"], object_id: [objectId] } })));
    // The scoped page total describes the filter, not the whole collection.
    expect(screen.queryByRole("link", { name: "Contact Assignments 2" })).not.toBeInTheDocument();
    expect(await screen.findByRole("link", { name: "Contact Assignments 1" }, { timeout: 3000 })).toBeVisible();
    expect(countInventoryResourceCalls("Contact Assignments")).toHaveLength(1);
  });

  it("keeps confirmed counts visible until the refresh resolves", async () => {
    let pageCalls = 0;
    let resolvePage!: (page: { items: []; total: number; limit: number; offset: number }) => void;
    apiMocks.listResourcesForTable.mockImplementation(() => {
      pageCalls += 1;
      if (pageCalls === 1) return Promise.resolve({ items: [], total: 5, limit: 25, offset: 0 });
      return new Promise((resolve) => { resolvePage = resolve; });
    });
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Tenants"]}><InventoryResources /></MemoryRouter>);
    expect(await screen.findByRole("link", { name: "Tenants 5" })).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(pageCalls).toBe(2));
    expect(screen.getByRole("link", { name: "Tenants 5" })).toBeVisible();
    expect(countInventoryResourceCalls("Tenants")).toHaveLength(0);
    resolvePage({ items: [], total: 3, limit: 25, offset: 0 });
    expect(await screen.findByRole("link", { name: "Tenants 3" })).toBeVisible();
  });

  it("reuses fresh counts when returning to a category and refetches only an aged one", async () => {
    const client = freshnessClient();
    apiMocks.listResourcesForTable.mockImplementation((entity: string) =>
      Promise.resolve({ items: [], total: entity === "Clusters" ? 7 : 5, limit: 25, offset: 0 }));
    const calls = recordCountCalls();
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Tenants"]}><InventoryResources /></MemoryRouter>, client);
    expect(await screen.findByRole("link", { name: "Tenancy & Contacts 5" }, { timeout: 3000 })).toBeVisible();
    const callsBeforeLeaving = calls.length;
    expect(callsBeforeLeaving).toBe(7);
    // One member outlived the app's 30 s window; the others are still fresh.
    client.setQueryData(countKey("Tenant Groups"), 0, { updatedAt: Date.now() - 31_000 });
    fireEvent.click(screen.getByRole("link", { name: /^Virtualization/ }));
    await screen.findByRole("heading", { level: 1, name: "Clusters" });
    fireEvent.click(screen.getByRole("link", { name: /^Tenancy & Contacts/ }));
    expect(await screen.findByRole("link", { name: "Tenant Groups 0" }, { timeout: 3000 })).toBeVisible();
    await waitFor(() => expect(calls.length).toBe(callsBeforeLeaving + 1));
    expect(calls.at(-1)?.entity).toBe("Tenant Groups");
  });

  it("re-evaluates the category counts serially on Refresh instead of fanning out", async () => {
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [], total: 5, limit: 25, offset: 0 });
    const calls = recordCountCalls();
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Tenants"]}><InventoryResources /></MemoryRouter>);
    expect(await screen.findByRole("link", { name: "Tenancy & Contacts 5" }, { timeout: 3000 })).toBeVisible();
    const before = calls.length;
    expect(before).toBe(7);
    fireEvent.click(screen.getByRole("button", { name: "Refresh" }));
    await waitFor(() => expect(calls.length).toBeGreaterThanOrEqual(before + 3), { timeout: 3000 });
    expect(screen.getByRole("link", { name: "Tenancy & Contacts 5" })).toBeVisible();
    const refreshed = calls.slice(before, before + 3);
    expect(new Set(refreshed.map((call) => call.entity)).size).toBe(3);
    for (const [index, call] of refreshed.entries()) {
      const previous = refreshed[index - 1];
      if (previous) expect(call.at - previous.at).toBeGreaterThanOrEqual(150);
    }
  });

  it("holds background counts while a foreground write is running", async () => {
    let resolveDelete!: (value: unknown) => void;
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [{ id: "tenant-a", name: "Tenant A", type: "tenant" }], total: 4, limit: 25, offset: 0 });
    apiMocks.deleteResource.mockReturnValue(new Promise((resolve) => { resolveDelete = resolve; }));
    const calls = recordCountCalls();
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Tenants"]}><InventoryResources /></MemoryRouter>);
    expect(await screen.findByRole("link", { name: "Tenants 4" })).toBeVisible();
    await waitFor(() => expect(calls).toHaveLength(7), { timeout: 3000 });
    fireEvent.keyDown(screen.getByRole("button", { name: "Actions: Tenant A" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(apiMocks.deleteResource).toHaveBeenCalled());
    const beforeRefresh = calls.length;
    // The dialog hides the page from the accessibility tree, but its toolbar is still mounted.
    fireEvent.click(screen.getByRole("button", { name: "Refresh", hidden: true }));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(calls).toHaveLength(beforeRefresh);
    resolveDelete(undefined);
    await waitFor(() => expect(calls.length).toBeGreaterThan(beforeRefresh), { timeout: 3000 });
  });

  it("does not attach an abandoned count to another category", async () => {
    apiMocks.listResourcesForTable.mockImplementation((entity: string) =>
      Promise.resolve({ items: [], total: entity === "Clusters" ? 7 : 5, limit: 25, offset: 0 }));
    const pending: Array<{ entity: string; signal: AbortSignal; resolve: (count: number) => void }> = [];
    apiMocks.countInventoryResources.mockImplementation((entity: string, signal: AbortSignal) =>
      new Promise<number>((resolve, reject) => {
        pending.push({ entity, signal, resolve });
        signal.addEventListener("abort", () => reject(new Error("count request aborted")), { once: true });
      }));
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Tenants"]}><InventoryResources /></MemoryRouter>);
    expect(await screen.findByRole("link", { name: "Tenants 5" })).toBeVisible();
    await waitFor(() => expect(pending).toHaveLength(1));
    const abandoned = pending[0];
    expect(abandoned?.entity).toBe("Tenant Groups");
    fireEvent.click(screen.getByRole("link", { name: /^Virtualization/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Clusters" })).toBeInTheDocument();
    await waitFor(() => expect(abandoned?.signal.aborted).toBe(true));
    // A value that lands after the operator left must not label the new category.
    abandoned?.resolve(3);
    expect(await screen.findByRole("link", { name: "Clusters 7" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Clusters 3" })).not.toBeInTheDocument();
  });

  it("refreshes the active count from the envelope after a delete", async () => {
    let total = 4;
    apiMocks.listResourcesForTable.mockImplementation(() =>
      Promise.resolve({ items: total > 3 ? [{ id: "tenant-a", name: "Tenant A", type: "tenant" }] : [], total, limit: 25, offset: 0 }));
    apiMocks.deleteResource.mockImplementation(() => { total = 3; return Promise.resolve(undefined); });
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Tenants"]}>
        <InventoryResources />
      </MemoryRouter>,
    );
    expect(await screen.findByRole("link", { name: "Tenants 4" })).toBeVisible();
    fireEvent.keyDown(await screen.findByRole("button", { name: "Actions: Tenant A" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByRole("link", { name: "Tenants 3" })).toBeVisible();
    expect(screen.queryByRole("link", { name: "Tenants 4" })).not.toBeInTheDocument();
  });

  it("keeps both navigation levels and search visible while updating the bookmark and history", async () => {
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Sites&offset=50#old"]}><InventoryResources /><CurrentBookmark /><HistoryControls /></MemoryRouter>);
    const toolbar = screen.getByRole("group", { name: "Inventory Resources" });
    fireEvent.click(within(toolbar).getByRole("link", { name: /^Virtualization/ }));
    expect(screen.getByLabelText("Bookmark")).toHaveTextContent("entity=Clusters");
    fireEvent.click(screen.getByRole("link", { name: /^Virtual Machines/ }));
    expect(screen.getByLabelText("Bookmark")).toHaveTextContent(/^\?entity=Virtual\+Machines$/);
    fireEvent.change(screen.getByPlaceholderText("Search Virtual Machines..."), { target: { value: "vm-edge" } });
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith("Virtual Machines", expect.objectContaining({ search: "vm-edge" })));
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByLabelText("Bookmark")).toHaveTextContent("entity=Clusters");
    expect(screen.getByPlaceholderText("Search Clusters...")).toHaveValue("");
    fireEvent.click(screen.getByRole("button", { name: "Forward" }));
    expect(screen.getByRole("link", { name: /^Virtual Machines/ })).toHaveAttribute("aria-current", "page");
    expect(screen.getByPlaceholderText("Search Virtual Machines...")).toHaveValue("");
  });

  it("names a bookmarked pseudo-entity without exposing generic resource actions", async () => {
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=cabling-workstation"]}><InventoryResources /></MemoryRouter>);
    expect(await screen.findByRole("heading", { level: 1, name: "Cabling Workstation" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Create" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Refresh" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Edit fields|Delete \(/ })).not.toBeInTheDocument();
  });

  it("selects a pseudo workspace through the same entity picker and preserves history", async () => {
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Cables&offset=50#old"]}><InventoryResources /><CurrentBookmark /><HistoryControls /></MemoryRouter>);
    fireEvent.click(screen.getByRole("link", { name: "Cabling Workstation" }));
    expect(await screen.findByText("Cabling workstation pane")).toBeInTheDocument();
    expect(screen.getByLabelText("Bookmark")).toHaveTextContent(/^\?entity=cabling-workstation$/);
    expect(screen.getByRole("link", { name: "Cabling Workstation" })).toHaveAttribute("aria-current", "page");
    expect(apiMocks.listResourcesForTable).not.toHaveBeenCalledWith("cabling-workstation", expect.anything());
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByPlaceholderText("Search Cables...")).toBeVisible();
    expect(screen.getByRole("link", { name: /^Cables/ })).toHaveAttribute("aria-current", "page");
  });

  it("returns focus to the named row menu after cancelling delete without mutating", async () => {
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [{ id: "site-a", name: "Site A", type: "site" }], total: 1 });
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Sites"]}><InventoryResources /></MemoryRouter>);
    const trigger = await screen.findByRole("button", { name: "Actions: Site A" });
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Delete" }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(apiMocks.deleteResource).not.toHaveBeenCalled();
  });

  it("withholds resource data and row actions when READ is denied", async () => {
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [{ id: "site-a", name: "Site A", type: "site" }], total: 1 });
    const permissions = { roles: [], userId: null, scopeKey: "test-fixture", isAdmin: false, can: () => false, canAny: () => false, hasRole: () => false };
    renderWithClient(<PermissionsContext.Provider value={permissions}><MemoryRouter initialEntries={["/inventory/resources?entity=Sites"]}><InventoryResources /></MemoryRouter></PermissionsContext.Provider>);
    await screen.findByText(en.accessDenied.body);
    expect(apiMocks.listResourcesForTable).not.toHaveBeenCalled();
    expect(apiMocks.countInventoryResources).not.toHaveBeenCalled();
    expect(screen.queryByText("Site A")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Actions: Site A" })).not.toBeInTheDocument();
  });

  it("retains the selected entity explanation after choosing it in the picker", async () => {
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Sites"]}><InventoryResources /></MemoryRouter>);
    fireEvent.click(screen.getByRole("link", { name: /^Locations/ }));
    expect(await screen.findByRole("heading", { level: 1, name: "Locations" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: text => text.includes("DCIM / Locations:") && text.includes(en.inventory.resources.hints.entities.Locations) }));
    expect(await screen.findByText(text => text.includes("DCIM / Locations:") && text.includes(en.inventory.resources.hints.entities.Locations))).toBeInTheDocument();
  });

  it("does not expose service binding UUIDs as a table column", async () => {
    apiMocks.listResourcesForTable.mockResolvedValue({ total: 1, items: [{ id: "service-1", name: "HTTPS", type: "service", portMappings: ["tcp/443"], serviceIpAddressIds: ["binding-ip-id"] }] });
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Services"]}><InventoryResources /></MemoryRouter>);
    expect(await screen.findByText("HTTPS")).toBeInTheDocument();
    expect(screen.queryByRole("columnheader", { name: en.dataflows.serviceAddresses })).not.toBeInTheDocument();
    expect(screen.queryByText("binding-ip-id")).not.toBeInTheDocument();
  });
});

describe("InventoryResources column filters", () => {
  it("PWA-116 distinguishes filtered empty and resets the query without changing entity", async () => {
    renderWithClient(<MemoryRouter initialEntries={["/inventory/resources?entity=Devices"]}><InventoryResources /></MemoryRouter>);
    fireEvent.click(await screen.findByRole("button", { name: /filter:?\s*status/i }));
    fireEvent.click(await screen.findByRole("checkbox", { name: /^planned$/i }));
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith("Devices", expect.objectContaining({ filters: { status: ["planned"] } })));
    fireEvent.keyDown(document.body, { key: "Escape" });
    expect(await screen.findByText("No results found", {}, { timeout: 1000 })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reset search and filters" }));
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith("Devices", expect.objectContaining({ filters: {}, search: undefined, offset: 0 })));
    expect(screen.getByRole("heading", { level: 1, name: "Devices" })).toBeInTheDocument();
  });
  beforeEach(() => {
    apiMocks.listResources.mockResolvedValue({ items: [], total: 0 });
    apiMocks.listResourcesForTable.mockResolvedValue({ items: [], total: 0, limit: 25, offset: 0 });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  // BUG 1 regression: selecting a column-filter value must trigger a refetch
  // whose params carry the active filter (the funnel was updating the badge but
  // the table query previously dropped the selected values for non-devices
  // entities — and the wiring contract must stay intact for devices too).
  it("refetches with the selected status filter when a funnel value is checked", async () => {
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Devices"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    // Initial load (no filter) resolves first.
    await waitFor(() => {
      expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith(
        "Devices",
        expect.objectContaining({ filters: {} }),
      );
    });
    apiMocks.listResourcesForTable.mockClear();

    // Open the Status column funnel (aria-label "Filter: Status") and check the
    // "Planned" value.
    const statusFunnel = await screen.findByRole("button", { name: /filter:?\s*status/i });
    fireEvent.click(statusFunnel);

    const planned = await screen.findByRole("checkbox", { name: /^planned$/i });
    fireEvent.click(planned);

    await waitFor(() => {
      expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith(
        "Devices",
        expect.objectContaining({ filters: { status: ["planned"] } }),
      );
    });
  });

  // BUG 2: every entity attribute is a column, so the column-settings picker
  // lists the full set while the long-tail defaults to hidden (per the
  // `table.column_visibility` default-hidden policy). `tenant`/`serial` were
  // sliced off the old 4-column window; they must now be reachable in the picker.
  it("exposes the full device attribute set in the column-settings picker", async () => {
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Devices"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(apiMocks.listResourcesForTable).toHaveBeenCalled();
    });

    const columnsButton = await screen.findByRole("button", { name: /^columns$/i });
    fireEvent.click(columnsButton);

    const picker = await screen.findByRole("dialog").catch(() => null);
    const scope = picker ? within(picker) : screen;
    // `serial` and `tenant` live beyond the old slice(0,4) window; their labels
    // must appear as toggleable picker entries now that the cap is gone.
    expect(await scope.findByText(/serial/i)).toBeInTheDocument();
  });

  it("renders no occupancy number or meter when scoped list rows omit it", async () => {
    // Row shape after the mapper: the backend sends utilized/usable/percent null
    // for scoped reads and `toResource` drops them. `mark_utilized` must not
    // become a 100% bar.
    apiMocks.listResourcesForTable.mockResolvedValue({
      items: [{
        id: "prefix-1",
        name: "10.0.0.0/24",
        type: "prefix",
        prefix: "10.0.0.0/24",
        status: "active",
        markUtilized: "true",
      }],
      total: 1,
      limit: 25,
      offset: 0,
    });
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Prefixes"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    expect(await screen.findAllByText("10.0.0.0/24")).not.toHaveLength(0);
    const header = await screen.findByRole("columnheader", { name: /^Utilization$/i });
    expect(within(header).queryByRole("button")).toBeNull();
    expect(header).not.toHaveAttribute("aria-sort");

    expect(screen.getByText("Marked utilized")).toBeInTheDocument();
    expect(screen.queryByText("0%")).toBeNull();
    expect(screen.queryByText("100%")).toBeNull();
    expect(screen.queryByText("0 used")).toBeNull();
    expect(screen.queryByText(/^0 \/ \d+ used$/)).toBeNull();
    expect(within(screen.getByRole("table")).queryAllByRole("progressbar")).toHaveLength(0);
  });

  it("sorts prefixes by utilization only while the rows publish occupancy", async () => {
    apiMocks.listResourcesForTable.mockResolvedValue({
      items: [{
        id: "prefix-1",
        name: "10.0.0.0/24",
        type: "prefix",
        prefix: "10.0.0.0/24",
        status: "active",
        prefixUtilizedAddresses: 5,
        prefixUsableAddresses: 254,
        prefixUtilizationPercent: 2,
      }],
      total: 1,
      limit: 25,
      offset: 0,
    });
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Prefixes"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    expect(await screen.findByText("5 / 254 used")).toBeInTheDocument();
    expect(screen.getByText("2%")).toBeInTheDocument();
    expect(screen.getByText("249 free")).toBeInTheDocument();

    const header = screen.getByRole("columnheader", { name: /^Utilization$/i });
    fireEvent.click(within(header).getByRole("button", { name: "Utilization" }));
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith(
      "Prefixes", expect.objectContaining({ sort: "utilization", order: "asc" }),
    ));
  });

  it("sorts Module Type Profiles by Owner through the supported column", async () => {
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Module%20Type%20Profiles"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    const ownerHeader = await screen.findByRole("columnheader", { name: /Owner/i });
    const sortOwner = within(ownerHeader).getByRole("button", { name: "Owner" });
    fireEvent.click(sortOwner);
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith(
      "Module Type Profiles", expect.objectContaining({ sort: "owner_id", order: "asc" }),
    ));
    fireEvent.click(sortOwner);
    await waitFor(() => expect(apiMocks.listResourcesForTable).toHaveBeenLastCalledWith(
      "Module Type Profiles", expect.objectContaining({ sort: "owner_id", order: "desc" }),
    ));
  });

  it("honors the Cables entity deep-link instead of falling back to Sites", async () => {
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Cables"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith(
        "Cables",
        expect.any(Object),
      );
    });

    expect(screen.getByRole("link", { name: /^Cables/ })).toHaveAttribute("aria-current", "page");
  });

  it("does not render the global create button for pseudo workspaces", async () => {
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=cabling-workstation"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    expect(await screen.findByText("Cabling workstation pane")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^create$/i })).toBeNull();
  });

  it("keeps IP-address headers in parity with checked column-settings entries", async () => {
    apiMocks.listResourcesForTable.mockResolvedValue({
      items: [
        {
          id: "ip-1",
          name: "10.0.0.1/24",
          status: "active",
          prefix: "10.0.0.1/24",
          assignedObject: { objectType: "dcim.interface", objectId: "interface-1", label: "xe-0/0/0" },
          tenant: "Tenant A",
          vrfName: "VRF A",
          dnsName: "host-a.example.test",
          type: "ip_address",
        },
      ],
      total: 1,
      limit: 25,
      offset: 0,
    });

    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=IP%20Addresses"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith(
        "IP Addresses",
        expect.any(Object),
      );
    });

    fireEvent.click(await screen.findByRole("button", { name: /^columns$/i }));
    const dialog = screen.getByRole("dialog");

    const visibleHeaderNames = screen
      .getAllByRole("columnheader")
      .map((header) => header.textContent?.trim())
      .filter((value): value is string => Boolean(value));
    const checkedEntryNames = collectCheckedColumnSettingNames(dialog);

    expect(visibleHeaderNames.sort()).toEqual(checkedEntryNames.sort());
    expect(screen.getAllByRole("columnheader", { name: /^address$/i })).toHaveLength(1);
    expect(within(dialog).getAllByRole("checkbox", { name: /^Address\b/ })).toHaveLength(1);
  });

  it("keeps the IP-address identity and status columns fixed in the picker", async () => {
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=IP%20Addresses"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith(
        "IP Addresses",
        expect.any(Object),
      );
    });

    fireEvent.click(await screen.findByRole("button", { name: /^columns$/i }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector('[data-column-settings-key="address"]')).toBeDisabled();
    expect(dialog.querySelector('[data-column-settings-key="status"]')).toBeDisabled();
    expect(within(dialog).queryByRole("checkbox", { name: /^actions$/i })).toBeNull();
  });

  it("keeps the nameless-entity identity column fixed after switching tabs", async () => {
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Device%20Types"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith(
        "Device Types",
        expect.any(Object),
      );
    });

    fireEvent.click(await screen.findByRole("button", { name: /^columns$/i }));
    const dialog = screen.getByRole("dialog");
    expect(dialog.querySelector('[data-column-settings-key="model"]')).toBeDisabled();
    expect(within(dialog).queryByRole("checkbox", { name: /^actions$/i })).toBeNull();
  });

  // Rail entities are the ones the resources page resolves from `?entity=`;
  // read-only native catalogues open through search and their detail route.
  it.each(CATEGORIZED_ENTITIES)(
    "%s keeps visible headers, checked column-settings entries, and labels in sync",
    async (entity) => {
      renderWithClient(
        <MemoryRouter initialEntries={[`/inventory/resources?entity=${encodeURIComponent(entity)}`]}>
          <InventoryResources />
        </MemoryRouter>,
      );

      await waitFor(() => {
        expect(apiMocks.listResourcesForTable).toHaveBeenCalledWith(
          entity,
          expect.any(Object),
        );
      });

      fireEvent.click(await screen.findByRole("button", { name: /^columns$/i }));
      const dialog = screen.getByRole("dialog");

      const visibleHeaderNames = collectVisibleHeaderNames();
      const checkedEntryNames = collectCheckedColumnSettingNames(dialog);

      expectUnique(visibleHeaderNames, `${entity}: visible headers`);
      expectUnique(checkedEntryNames, `${entity}: checked settings entries`);
      expect(visibleHeaderNames.sort(), entity).toEqual(checkedEntryNames.sort());
    },
  );
});

describe("InventoryResources delete blockers", () => {
  beforeEach(() => {
    apiMocks.listResources.mockResolvedValue({ items: [], total: 0 });
    apiMocks.listResourcesForTable.mockResolvedValue({
      items: [{ id: "site-a", name: "Site A", type: "site" }],
      total: 1,
      limit: 25,
      offset: 0,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("keeps the delete dialog open and renders related blockers from a structured 409", async () => {
    apiMocks.deleteResource.mockRejectedValue(
      new ApiError({
        status: 409,
        code: "DELETE_BLOCKED",
        reasonCode: "DELETE_BLOCKED",
        message: "Cannot delete this record while related objects still exist",
        details: {
          total_count: 2,
          blockers: [
            {
              table: "dcim_device",
              entity_key: "Devices",
              count: 2,
              examples: [{ id: "dev-a", label: "router01" }],
            },
          ],
        },
      }),
    );

    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Sites"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(apiMocks.listResourcesForTable).toHaveBeenCalled();
    });

    fireEvent.keyDown(await screen.findByRole("button", { name: /Actions: Site A/ }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: /^delete$/i }));
    const dialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(dialog).getByRole("button", { name: /^delete$/i }));

    expect(await within(dialog).findByText("Delete is blocked")).toBeInTheDocument();
    expect(within(dialog).getByText(/related records/i)).toBeInTheDocument();
    expect(within(dialog).getByText("router01")).toBeInTheDocument();
    expect(within(dialog).getByText("Devices")).toBeInTheDocument();
  });

  it("reuses the detailed blocker dialog when a single selected row fails bulk delete", async () => {
    apiMocks.deleteResource.mockRejectedValue(
      new ApiError({
        status: 409,
        code: "DELETE_BLOCKED",
        reasonCode: "DELETE_BLOCKED",
        message: "Cannot delete this record while related objects still exist",
        details: {
          total_count: 2,
          blockers: [
            {
              table: "dcim_device",
              entity_key: "Devices",
              count: 2,
              examples: [{ id: "dev-a", label: "router01" }],
            },
          ],
        },
      }),
    );

    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Sites"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(apiMocks.listResourcesForTable).toHaveBeenCalled();
    });

    await screen.findByRole("button", { name: "Actions: Site A" });
    const rowSelectionCheckbox = screen.getAllByRole("checkbox").at(1);
    expect(rowSelectionCheckbox).toBeDefined();
    if (!rowSelectionCheckbox) {
      throw new Error("Expected at least one row selection checkbox");
    }
    fireEvent.click(rowSelectionCheckbox);
    fireEvent.click(screen.getByRole("button", { name: /delete \(1\)/i }));

    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: /delete 1/i }));

    const blockedDialog = await screen.findByRole("alertdialog");
    expect(await within(blockedDialog).findByText("Delete is blocked")).toBeInTheDocument();
    expect(within(blockedDialog).getByText("router01")).toBeInTheDocument();
    expect(within(blockedDialog).getByText("Devices")).toBeInTheDocument();
  });

  it("shows related blocker details for multi-row bulk delete failures", async () => {
    apiMocks.listResourcesForTable.mockResolvedValue({
      items: [
        { id: "site-a", name: "Site A", type: "site" },
        { id: "site-b", name: "Site B", type: "site" },
      ],
      total: 2,
      limit: 25,
      offset: 0,
    });
    apiMocks.deleteResource.mockRejectedValue(
      new ApiError({
        status: 409,
        code: "DELETE_BLOCKED",
        message: "Cannot delete this record while related objects still exist",
        details: {
          totalCount: 1,
          blockers: [
            {
              table: "dcim_device",
              entityKey: "Devices",
              count: 1,
              examples: [{ id: "dev-a", label: "router01" }],
            },
          ],
        },
      }),
    );

    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Sites"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(apiMocks.listResourcesForTable).toHaveBeenCalled();
    });
    expect(await screen.findByText("Site A")).toBeInTheDocument();
    expect(await screen.findByText("Site B")).toBeInTheDocument();

    const rowSelectionCheckboxes = screen.getAllByRole("checkbox").slice(1);
    expect(rowSelectionCheckboxes).toHaveLength(2);
    rowSelectionCheckboxes.forEach((checkbox) => fireEvent.click(checkbox));
    fireEvent.click(screen.getByRole("button", { name: /delete \(2\)/i }));

    const confirmDialog = await screen.findByRole("alertdialog");
    fireEvent.click(within(confirmDialog).getByRole("button", { name: /delete 2/i }));

    const failureDialog = await screen.findByRole("alertdialog");
    expect(await within(failureDialog).findByText("Some items were not deleted")).toBeInTheDocument();
    expect(within(failureDialog).getByText("Site A")).toBeInTheDocument();
    expect(within(failureDialog).getByText("Site B")).toBeInTheDocument();
    expect(within(failureDialog).getAllByText("router01")).toHaveLength(2);
    expect(within(failureDialog).getAllByText("Devices")).toHaveLength(2);
  });

  it.each([
    { error: new ApiError({ status: 409, code: "CONFLICT", message: "Internal conflict detail" }), message: "Delete is blocked by related records" },
    { error: new Error("Delete request failed"), message: "Delete request failed" },
    { error: { unexpected: true }, message: "Unknown error" },
  ])("preserves bulk-delete message decisions: $message", async ({ error, message }) => {
    apiMocks.deleteResource.mockRejectedValue(error);
    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Sites"]}>
        <InventoryResources />
      </MemoryRouter>,
    );
    await screen.findByText("Site A");
    fireEvent.click(screen.getAllByRole("checkbox")[1]!);
    fireEvent.click(screen.getByRole("button", { name: /delete \(1\)/i }));
    fireEvent.click(within(await screen.findByRole("alertdialog")).getByRole("button", { name: /delete 1/i }));
    const failureDialog = await screen.findByRole("alertdialog");
    expect(await within(failureDialog).findByText(message)).toBeInTheDocument();
    expect(within(failureDialog).queryByText("Internal conflict detail")).not.toBeInTheDocument();
  });

  it("shows per-row reasons for bulk edit failures", async () => {
    apiMocks.listResourcesForTable.mockResolvedValue({
      items: [
        { id: "site-a", name: "Site A", type: "site" },
        { id: "site-b", name: "Site B", type: "site" },
      ],
      total: 2,
      limit: 25,
      offset: 0,
    });
    apiMocks.bulkUpdateResources.mockResolvedValue({
      updated: ["site-a"],
      failed: [{ id: "site-b", reason: "Region is required" }],
    });

    renderWithClient(
      <MemoryRouter initialEntries={["/inventory/resources?entity=Sites"]}>
        <InventoryResources />
      </MemoryRouter>,
    );

    await waitFor(() => {
      expect(apiMocks.listResourcesForTable).toHaveBeenCalled();
    });
    expect(await screen.findByText("Site A")).toBeInTheDocument();
    expect(await screen.findByText("Site B")).toBeInTheDocument();

    const rowSelectionCheckboxes = screen.getAllByRole("checkbox").slice(1);
    expect(rowSelectionCheckboxes).toHaveLength(2);
    rowSelectionCheckboxes.forEach((checkbox) => fireEvent.click(checkbox));
    fireEvent.click(screen.getByRole("button", { name: /edit fields \(2\)/i }));

    const editDialog = await screen.findByRole("dialog");
    fireEvent.click(within(editDialog).getByRole("button", { name: /apply bulk edit/i }));

    const failureDialog = await screen.findByRole("alertdialog");
    expect(await within(failureDialog).findByText("Some items were not updated")).toBeInTheDocument();
    expect(within(failureDialog).getByText("Site B")).toBeInTheDocument();
    expect(within(failureDialog).getByText("Region is required")).toBeInTheDocument();
    expect(within(failureDialog).queryByText("Site A")).not.toBeInTheDocument();
  });
});
