import { fireEvent, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/shared/i18n";
import en from "@/shared/i18n/locales/en";
import { render } from "@/test/pageChrome";
import { AllPermissions } from "@/test/permissions";
import { PermissionsContext, type PermissionsValue } from "@/shared/auth/permissionsContext";
import type * as bookmarksApi from "@/features/inventory/bookmarks";
import BookmarkButton from "./BookmarkButton";
import BookmarkList from "./BookmarkList";

const mocks = vi.hoisted(() => ({
  listInventoryBookmarks: vi.fn(),
  upsertInventoryBookmark: vi.fn(),
  deleteInventoryBookmark: vi.fn(),
}));

vi.mock("@/features/inventory/bookmarks", async (original) => ({
  ...await original<typeof bookmarksApi>(),
  listInventoryBookmarks: mocks.listInventoryBookmarks,
  upsertInventoryBookmark: mocks.upsertInventoryBookmark,
  deleteInventoryBookmark: mocks.deleteInventoryBookmark,
}));

const DENY_ALL: PermissionsValue = {
  roles: [],
  isAdmin: false,
  userId: "deny",
  scopeKey: "test:deny",
  can: () => false,
  canAny: () => false,
  hasRole: () => false,
};

function mountButton(readable = true) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const content = (
    <QueryClientProvider client={client}>
      <BookmarkButton
        objectType="dcim.device"
        objectId="11111111-1111-1111-1111-111111111111"
        entityKey="Devices"
        label="edge-01"
      />
    </QueryClientProvider>
  );
  return render(
    readable ? (
      <AllPermissions>{content}</AllPermissions>
    ) : (
      <PermissionsContext.Provider value={DENY_ALL}>{content}</PermissionsContext.Provider>
    ),
  );
}

it("announces a delayed removal failure without leaving the next bookmark", async () => {
  mocks.listInventoryBookmarks.mockResolvedValue({
    items: ["North", "South"].map(label => ({ object_type: "dcim.site", object_id: label, entity_key: "Sites", label })),
    total: 2,
  });
  let fail!: (error: Error) => void;
  mocks.deleteInventoryBookmark.mockReturnValueOnce(new Promise((_, reject) => { fail = reject; }));
  render(<MemoryRouter><QueryClientProvider client={new QueryClient()}><BookmarkList /></QueryClientProvider></MemoryRouter>);
  const remove = await screen.findByRole("button", { name: "Remove bookmark North" });
  remove.focus();
  fireEvent.click(remove);
  await waitFor(() => expect(remove).toBeDisabled());
  const next = screen.getByRole("link", { name: "South" });
  next.focus();
  fail(new Error("Unavailable"));
  expect(await screen.findByRole("alert")).toHaveTextContent(en.inventory.bookmarks.toggleError);
  expect(next).toHaveFocus();
});

describe("BookmarkButton", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listInventoryBookmarks.mockResolvedValue({ items: [], total: 0 });
    mocks.upsertInventoryBookmark.mockResolvedValue({
      object_type: "dcim.device",
      object_id: "11111111-1111-1111-1111-111111111111",
      entity_key: "Devices",
      label: "edge-01",
      created_at: "2026-11-22T00:00:00Z",
    });
    mocks.deleteInventoryBookmark.mockResolvedValue(undefined);
  });

  it("toggles private bookmark idempotently via upsert and delete", async () => {
    mountButton(true);
    const btn = await screen.findByRole("button", { name: en.inventory.bookmarks.add });
    await waitFor(() => expect(btn).toBeEnabled());
    expect(btn).toHaveAttribute("aria-pressed", "false");

    mocks.listInventoryBookmarks.mockResolvedValueOnce({
      total: 1,
      items: [
        {
          object_type: "dcim.device",
          object_id: "11111111-1111-1111-1111-111111111111",
          entity_key: "Devices",
          label: "edge-01",
          created_at: "2026-11-22T00:00:00Z",
        },
      ],
    });
    fireEvent.click(btn);

    const activeBtn = await screen.findByRole("button", {
      name: en.inventory.bookmarks.bookmarked,
    });
    await waitFor(() => expect(activeBtn).toBeEnabled());
    expect(activeBtn).toHaveAttribute("aria-pressed", "true");
    expect(mocks.upsertInventoryBookmark).toHaveBeenCalledWith({
      object_type: "dcim.device",
      object_id: "11111111-1111-1111-1111-111111111111",
      entity_key: "Devices",
      label: "edge-01",
    });

    mocks.listInventoryBookmarks.mockResolvedValueOnce({ total: 0, items: [] });
    fireEvent.click(activeBtn);
    await screen.findByRole("button", { name: en.inventory.bookmarks.add });
    expect(mocks.deleteInventoryBookmark).toHaveBeenCalledWith(
      "dcim.device",
      "11111111-1111-1111-1111-111111111111",
    );
  });

  it("does not toggle an unread bookmark and recovers on retry", async () => {
    mocks.listInventoryBookmarks.mockRejectedValueOnce(new Error("Unavailable"));
    mountButton(true);
    expect(await screen.findByRole("alert")).toHaveTextContent(en.inventory.bookmarks.loadError);
    const add = screen.getByRole("button", { name: en.inventory.bookmarks.add });
    expect(add).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: en.retry }));
    await waitFor(() => expect(add).toBeEnabled());
    expect(mocks.upsertInventoryBookmark).not.toHaveBeenCalled();
    expect(mocks.deleteInventoryBookmark).not.toHaveBeenCalled();
  });

  it("renders nothing when READ:INVENTORY permission is absent", () => {
    mountButton(false);
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
    expect(mocks.listInventoryBookmarks).not.toHaveBeenCalled();
  });
});
