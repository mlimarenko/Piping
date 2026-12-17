import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/shared/i18n";
import en from "@/shared/i18n/locales/en";
import { render } from "@/test/pageChrome";
import { AllPermissions } from "@/test/permissions";
import type * as inventoryApi from "@/features/inventory/api";
import type * as customFieldsApi from "@/features/inventory/custom-fields-api";
import type * as listFieldsApi from "@/features/inventory/list-fields-api";
import InventoryResources from "./InventoryResources";

const mocks = vi.hoisted(() => ({
  listResources: vi.fn(),
  listResourcesForTable: vi.fn(),
  listAllResources: vi.fn(),
  listContentTypes: vi.fn(),
  listCustomFields: vi.fn(),
  listChoiceSets: vi.fn(),
  listInventoryFields: vi.fn(),
  getResource: vi.fn(),
  getResourceWithRaw: vi.fn(),
}));

vi.mock("@/features/inventory/api", async (original) => ({
  ...await original<typeof inventoryApi>(),
  listResources: mocks.listResources,
  listResourcesForTable: mocks.listResourcesForTable,
  listAllResources: mocks.listAllResources,
  getResource: mocks.getResource,
  getResourceWithRaw: mocks.getResourceWithRaw,
}));

vi.mock("@/features/inventory/custom-fields-api", async (original) => ({
  ...await original<typeof customFieldsApi>(),
  listContentTypes: mocks.listContentTypes,
  listCustomFields: mocks.listCustomFields,
  listChoiceSets: mocks.listChoiceSets,
}));

vi.mock("@/features/inventory/list-fields-api", async (original) => ({
  ...await original<typeof listFieldsApi>(),
  listInventoryFields: mocks.listInventoryFields,
}));

vi.mock("@/features/observability/useHostLabels", () => ({
  useHostLabels: () => ({ byHost: new Map() }),
}));

function LocationEcho() {
  const location = useLocation();
  const navigate = useNavigate();
  return (
    <div>
      <output aria-label="Current URL">{`${location.pathname}${location.search}`}</output>
      <button type="button" onClick={() => void navigate(-1)}>
        Browser back
      </button>
    </div>
  );
}

function mountAt(initialUrl: string | string[]) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  const entries = Array.isArray(initialUrl) ? initialUrl : [initialUrl];
  return render(
    <MemoryRouter initialEntries={entries} initialIndex={entries.length - 1}>
      <QueryClientProvider client={client}>
        <AllPermissions>
          <InventoryResources />
          <LocationEcho />
        </AllPermissions>
      </QueryClientProvider>
    </MemoryRouter>,
  );
}

describe("InventoryResources unified list contract (PIP-363)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listResources.mockResolvedValue({ items: [], total: 2, limit: 1, offset: 0 });
    mocks.listAllResources.mockResolvedValue([]);
    mocks.listContentTypes.mockResolvedValue([]);
    mocks.listCustomFields.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
    mocks.listChoiceSets.mockResolvedValue({ items: [], total: 0, limit: 1000, offset: 0 });
    mocks.listInventoryFields.mockImplementation((context: string) =>
      Promise.resolve({
        context,
        fields: [{ field: "name", label: "Name", label_key: "name", sortable: true }],
        ordering: [{ field: "name", dir: "asc" }],
      }),
    );
    mocks.listResourcesForTable.mockResolvedValue({
      items: [
        { id: "dev-1", name: "edge-01", type: "Devices", status: "active" },
        { id: "dev-2", name: "edge-02", type: "Devices", status: "planned" },
      ],
      total: 2,
      limit: 50,
      offset: 0,
    });
    mocks.getResource.mockResolvedValue(undefined);
    mocks.getResourceWithRaw.mockResolvedValue(undefined);
  });

  const inspectorDevice = "11111111-1111-4111-8111-111111111111";

  it("opens the persisted row in the inspector and closes back to the same list URL", async () => {
    mocks.listResourcesForTable.mockResolvedValue({
      items: [{ id: inspectorDevice, name: "edge-01", type: "Devices", status: "active" }],
      total: 1,
      limit: 50,
      offset: 0,
    });
    mocks.getResourceWithRaw.mockResolvedValue({
      resource: { id: inspectorDevice, name: "edge-01", type: "device", status: "active" },
      raw: { id: inspectorDevice, name: "edge-01", status: "active", serial: "SN-1" },
    });
    mountAt("/inventory/resources?entity=Devices&q=edge&f.status=active&page=1");

    const opener = await screen.findByRole("button", {
      name: en.dataflows.inspectRecord.replace("{{name}}", "edge-01"),
    });
    fireEvent.click(opener);
    await waitFor(() =>
      expect(screen.getByLabelText("Current URL")).toHaveTextContent(`resource=${inspectorDevice}`),
    );

    const openedUrl = screen.getByLabelText("Current URL").textContent ?? "";
    expect(openedUrl).toContain("q=edge");
    expect(openedUrl).toContain("f.status=active");
    expect(openedUrl).toContain("page=1");
    expect(await screen.findByRole("heading", { level: 2, name: "edge-01" })).toBeInTheDocument();
    expect(await screen.findByText("SN-1")).toBeInTheDocument();

    const fullCard = screen.getByRole("link", { name: en.view });
    const href = fullCard.getAttribute("href") ?? "";
    expect(href).toContain(`/inventory/resources/Devices/${inspectorDevice}`);
    expect(new URL(href, "https://example.test").searchParams.get("return")).toBe(openedUrl);

    fireEvent.click(screen.getByRole("button", { name: en.close }));
    await waitFor(() =>
      expect(screen.getByLabelText("Current URL")).not.toHaveTextContent("resource="),
    );
    const closedUrl = screen.getByLabelText("Current URL").textContent ?? "";
    expect(closedUrl).toContain("q=edge");
    expect(closedUrl).toContain("f.status=active");
    expect(closedUrl).toContain("page=1");
    await waitFor(() => expect(opener).toHaveFocus());
  });

  it("restores a direct resource entry and returns to the previous list on Back", async () => {
    mocks.listResourcesForTable.mockResolvedValue({ items: [], total: 0, limit: 50, offset: 0 });
    mocks.getResourceWithRaw.mockResolvedValue({
      resource: { id: inspectorDevice, name: "edge-01", type: "device", status: "active" },
      raw: { id: inspectorDevice, name: "edge-01", status: "active" },
    });
    mountAt([
      "/inventory/resources?entity=Devices&q=edge",
      `/inventory/resources?entity=Devices&q=edge&resource=${inspectorDevice}`,
    ]);

    expect(await screen.findByRole("heading", { level: 2, name: "edge-01" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Browser back" }));
    await waitFor(() =>
      expect(screen.getByLabelText("Current URL")).not.toHaveTextContent("resource="),
    );
    expect(screen.queryByRole("heading", { level: 2, name: "edge-01" })).not.toBeInTheDocument();
  });

  it("restores URL search/filters for Devices and Virtual Machines and resets selection when search changes", async () => {
    mountAt("/inventory/resources?entity=Devices&q=edge&f.status=active");

    await waitFor(() =>
      expect(mocks.listResourcesForTable).toHaveBeenCalledWith(
        "Devices",
        expect.objectContaining({
          search: "edge",
          filters: expect.objectContaining({ status: ["active"] }),
        }),
      ),
    );
    expect(await screen.findByText("edge-01")).toBeInTheDocument();

    // Select a row on Devices.
    const rowCheckbox = screen.getByRole("checkbox", {
      name: en.selectRow.replace("{{key}}", "edge-01"),
    });
    fireEvent.click(rowCheckbox);
    expect(screen.getByRole("button", { name: /Delete \(1\)/i })).toBeInTheDocument();

    // Changing search clears incompatible selection and updates the URL.
    const searchBox = screen.getByPlaceholderText(/Search Devices/i);
    fireEvent.change(searchBox, { target: { value: "core" } });
    expect(screen.queryByRole("button", { name: /Delete \(1\)/i })).not.toBeInTheDocument();
    await waitFor(() =>
      expect(screen.getByLabelText("Current URL")).toHaveTextContent("q=core"),
    );
  });

  it("cancels a filtered export when Back restores the cached unfiltered list", async () => {
    mountAt("/inventory/resources?entity=Devices");
    const back = screen.getByRole("button", { name: "Browser back" });
    await screen.findByText("edge-01");
    fireEvent.click(screen.getByRole("button", { name: /filter:?\s*status/i }));
    fireEvent.click(await screen.findByRole("checkbox", { name: /^active$/i }));
    fireEvent.keyDown(document.body, { key: "Escape" });
    await waitFor(() => expect(screen.getByLabelText("Current URL")).toHaveTextContent("f.status=active"));
    await screen.findByText("edge-01");
    fireEvent.keyDown(screen.getByRole("button", { name: en.dataTable.listActions }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: en.inventory.export.button }));
    fireEvent.click(await screen.findByLabelText(/All filtered/));
    const aborted = vi.fn();
    mocks.listResourcesForTable.mockImplementationOnce((_, { signal }) => new Promise((_, reject) => {
      signal.addEventListener("abort", () => { aborted(); reject(new Error("Export aborted")); });
    }));
    fireEvent.click(screen.getByRole("button", { name: en.inventory.export.download }));
    expect(screen.getByRole("button", { name: en.cancel })).toBeDisabled();
    fireEvent.click(back);
    await waitFor(() => expect(aborted).toHaveBeenCalledOnce());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByLabelText("Current URL")).not.toHaveTextContent("f.status");
    expect(screen.getByText("edge-02")).toBeInTheDocument();
  });

  it("omits pagination total instead of reporting 0 when the list request fails", async () => {
    mocks.listResourcesForTable.mockRejectedValue(new Error("Upstream 503"));
    mountAt("/inventory/resources?entity=Virtual+Machines");

    expect(await screen.findByText(en.dataTable.errorDescription)).toBeInTheDocument();
    expect(screen.queryByText(en.dataTable.errorTitle)).not.toBeInTheDocument();
    expect(screen.queryByText(/0–0 of 0/i)).not.toBeInTheDocument();
  });

  it("ignores stale responses when a newer search query supersedes an in-flight request", async () => {
    let resolveSlow!: (val: unknown) => void;
    mocks.listResourcesForTable.mockImplementation((_entity, query) => {
      if (query.search === "slow") {
        return new Promise((resolve) => {
          resolveSlow = resolve;
        });
      }
      if (query.search === "fast") {
        return Promise.resolve({
          items: [{ id: "dev-fast", name: "fast-router", type: "Devices", status: "active" }],
          total: 1,
          limit: 50,
          offset: 0,
        });
      }
      return Promise.resolve({
        items: [{ id: "dev-init", name: "init-router", type: "Devices", status: "active" }],
        total: 1,
        limit: 50,
        offset: 0,
      });
    });

    mountAt("/inventory/resources?entity=Devices&q=slow");
    await waitFor(() =>
      expect(mocks.listResourcesForTable).toHaveBeenCalledWith(
        "Devices",
        expect.objectContaining({ search: "slow" }),
      ),
    );

    const searchBox = screen.getByPlaceholderText(/Search Devices/i);
    fireEvent.change(searchBox, { target: { value: "fast" } });
    expect(await screen.findByText("fast-router")).toBeInTheDocument();

    // Now resolve the stale "slow" request — it must NOT overwrite "fast-router".
    act(() => {
      resolveSlow({
        items: [{ id: "dev-slow", name: "stale-router", type: "Devices", status: "active" }],
        total: 1,
        limit: 50,
        offset: 0,
      });
    });
    expect(screen.getByText("fast-router")).toBeInTheDocument();
    expect(screen.queryByText("stale-router")).not.toBeInTheDocument();
  });
});
