import { fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/shared/i18n";
import en from "@/shared/i18n/locales/en";
import { render } from "@/test/pageChrome";
import { AllPermissions } from "@/test/permissions";
import { PermissionsContext, type PermissionsValue } from "@/shared/auth/permissionsContext";
import type * as savedFiltersApi from "@/features/inventory/savedFilters";
import type { InventoryListUrlState } from "@/features/inventory/inventoryListUrlState";
import SavedFiltersBar from "./SavedFiltersBar";

const mocks = vi.hoisted(() => ({
  listSavedFilters: vi.fn(),
  createSavedFilter: vi.fn(),
  deleteSavedFilter: vi.fn(),
}));

vi.mock("@/features/inventory/savedFilters", async (original) => ({
  ...await original<typeof savedFiltersApi>(),
  listSavedFilters: mocks.listSavedFilters,
  createSavedFilter: mocks.createSavedFilter,
  deleteSavedFilter: mocks.deleteSavedFilter,
}));

const READ_ONLY_USER: PermissionsValue = {
  roles: ["viewer"],
  isAdmin: false,
  userId: "user-viewer",
  scopeKey: "test:viewer",
  can: (action) => action === "READ",
  canAny: () => true,
  hasRole: (role) => role === "viewer",
};

function mountBar(options?: {
  readOnly?: boolean;
  onApplyUrlState?: (patch: Partial<InventoryListUrlState>) => void;
  allowedFilterFields?: ReadonlySet<string>;
}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const onApplyUrlState = options?.onApplyUrlState ?? vi.fn();
  const content = (
    <QueryClientProvider client={client}>
      <SavedFiltersBar
        objectType="dcim.device"
        urlState={{
          search: "edge",
          page: 2,
          sort: { key: "name", dir: "asc" },
          columnFilters: { status: ["active"] },
        }}
        allowedFilterFields={options?.allowedFilterFields}
        onApplyUrlState={onApplyUrlState}
      />
    </QueryClientProvider>
  );
  render(
    options?.readOnly ? (
      <PermissionsContext.Provider value={READ_ONLY_USER}>{content}</PermissionsContext.Provider>
    ) : (
      <AllPermissions>{content}</AllPermissions>
    ),
  );
  return { client, onApplyUrlState };
}

describe("SavedFiltersBar", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listSavedFilters.mockResolvedValue({
      total: 2,
      items: [
        {
          id: "sf-1",
          name: "Active Edge",
          slug: "active-edge",
          description: "",
          object_types: ["dcim.device"],
          visibility: "shared",
          owner_user_id: "user-other",
          is_default: false,
          query_ast: {
            search: "edge",
            sort: "name",
            order: "desc",
            filters: { status: ["active"], deleted_field: ["x"] },
            view: null,
          },
          validation_issues: [],
          created_at: "2026-11-22T00:00:00Z",
          updated_at: "2026-11-22T00:00:00Z",
        },
        {
          id: "sf-invalid",
          name: "Broken Filter",
          slug: "broken-filter",
          description: "",
          object_types: ["dcim.device"],
          visibility: "private",
          owner_user_id: "user-viewer",
          is_default: false,
          query_ast: {
            search: null,
            sort: "name",
            order: "sideways",
            filters: {},
            view: null,
          },
          validation_issues: [
            { field: "order", code: "invalid_sort_order", message: "must be asc or desc" },
          ],
          created_at: "2026-11-22T00:00:00Z",
          updated_at: "2026-11-22T00:00:00Z",
        },
      ],
    });
  });

  it("applies a valid saved filter via URL state, flags missing fields, and blocks invalid AST execution", async () => {
    const onApplyUrlState = vi.fn();
    mountBar({ onApplyUrlState, allowedFilterFields: new Set(["status"]) });

    const select = screen.getByRole("combobox", { name: en.inventory.savedFilters.selectLabel });
    await waitFor(() => expect(select).toBeEnabled());

    // Select valid filter with one deleted field -> applies valid clauses and warns on missing field
    fireEvent.keyDown(select, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: /Active Edge/ }));
    expect(onApplyUrlState).toHaveBeenCalledWith({
      search: "edge",
      page: 0,
      sort: { key: "name", dir: "desc" },
      columnFilters: { status: ["active"] },
    });
    expect(screen.getByRole("alert")).toHaveTextContent("deleted_field");

    // Select invalid AST filter -> blocks execution and shows validation warning
    onApplyUrlState.mockClear();
    fireEvent.keyDown(select, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: /Broken Filter/ }));
    expect(onApplyUrlState).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toHaveTextContent("order");
  });

  it("withdraws failed filter reads without losing a draft or sharing the next filter", async () => {
    const { client } = mountBar();
    const labels = en.inventory.savedFilters;
    const list = screen.getByRole("combobox", { name: labels.selectLabel });
    await waitFor(() => expect(list).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: labels.saveCurrent }));
    const name = screen.getByLabelText(labels.nameLabel);
    expect(name).toHaveFocus();
    fireEvent.change(name, { target: { value: "Local filter" } });
    fireEvent.keyDown(screen.getByRole("combobox", { name: labels.visibilityLabel }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: labels.visibilityShared }));
    mocks.listSavedFilters.mockRejectedValueOnce(new Error("not readable"));
    await client.refetchQueries({ queryKey: ["inventory", "saved-filters"] });
    expect(await screen.findByRole("alert")).toHaveTextContent(labels.loadError);
    expect(list).not.toBeInTheDocument();
    const retry = screen.getByRole("button", { name: `${en.retry}: ${labels.selectLabel}` });
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(name).toHaveFocus());
    expect(name).toHaveValue("Local filter");
    fireEvent.keyDown(name, { key: "Escape" });
    const opener = screen.getByRole("button", { name: labels.saveCurrent });
    await waitFor(() => expect(opener).toHaveFocus());
    fireEvent.click(opener);
    expect(screen.getByRole("combobox", { name: labels.visibilityLabel })).toHaveTextContent(labels.visibilityPrivate);
    expect(mocks.createSavedFilter).not.toHaveBeenCalled();
  });

  it("hides delete for foreign shared filters when caller lacks UPDATE:INVENTORY and saves typed AST", async () => {
    mocks.createSavedFilter.mockResolvedValue({
      id: "sf-new",
      name: "My View",
      slug: "my-view",
      description: "",
      object_types: ["dcim.device"],
      visibility: "private",
      owner_user_id: "user-viewer",
      is_default: false,
      query_ast: { search: "edge", sort: "name", order: "asc", filters: { status: ["active"] }, view: null },
      validation_issues: [],
      created_at: "2026-11-22T00:00:00Z",
      updated_at: "2026-11-22T00:00:00Z",
    });

    mountBar({ readOnly: true });
    const select = screen.getByRole("combobox", { name: en.inventory.savedFilters.selectLabel });
    await waitFor(() => expect(select).toBeEnabled());
    fireEvent.keyDown(select, { key: "Enter" });
    fireEvent.click(await screen.findByRole("option", { name: /Active Edge/ }));
    expect(screen.queryByRole("button", { name: /Delete saved filter/ })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: en.inventory.savedFilters.saveCurrent }));
    fireEvent.change(screen.getByLabelText(en.inventory.savedFilters.nameLabel), {
      target: { value: "My View" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.save }));

    await screen.findByRole("button", { name: en.inventory.savedFilters.saveCurrent });
    expect(mocks.createSavedFilter).toHaveBeenCalledWith({
      name: "My View",
      object_types: ["dcim.device"],
      visibility: "private",
      query_ast: {
        search: "edge",
        sort: "name",
        order: "asc",
        filters: { status: ["active"] },
        view: null,
      },
    });
  });
});
