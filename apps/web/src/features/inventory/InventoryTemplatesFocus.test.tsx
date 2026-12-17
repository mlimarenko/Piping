import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { render } from "@/test/pageChrome";
import { AllPermissions } from "@/test/permissions";
import "@/shared/i18n";
import InventoryTemplates from "./InventoryTemplates";

const api = vi.hoisted(() => ({ listTemplates: vi.fn(), listTemplateRuns: vi.fn(), runTemplate: vi.fn() }));
vi.mock("@/features/inventory/api", async (original) => ({ ...(await original()), ...api }));
vi.mock("@/shared/hooks/useTablePageSize", () => ({
  useTablePageSize: () => ({ value: 25, setValue: vi.fn() }),
}));

it("keeps rows native and restores the exact launch button after Escape and Cancel", async () => {
  const templates = ["First", "Second"].map((name, index) => ({
    id: `template-${index}`, name, slug: name.toLowerCase(), status: "active",
    description: "", variables: [], steps: [], updatedAt: "",
  }));
  api.listTemplates.mockResolvedValue({ items: templates, total: 2, limit: 25, offset: 0 });
  api.listTemplateRuns.mockResolvedValue({ items: [], total: 0, limit: 8, offset: 0 });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(<QueryClientProvider client={client}><AllPermissions><MemoryRouter><InventoryTemplates /></MemoryRouter></AllPermissions></QueryClientProvider>);

  const row = (await screen.findByText("Second")).closest("tr")!;
  expect(row).not.toHaveAttribute("role", "button");
  expect(row).not.toHaveAttribute("tabindex");
  fireEvent.click(row);
  expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  const opener = within(row).getByRole("button", { name: /run template/i });
  expect(within(row).getAllByRole("button", { name: /run template/i })).toHaveLength(1);
  opener.focus();
  fireEvent.click(opener);
  expect(await screen.findByRole("dialog")).toBeInTheDocument();
  fireEvent.keyDown(document, { key: "Escape" });
  await waitFor(() => expect(opener).toHaveFocus());
  fireEvent.click(opener);
  const dialog = await screen.findByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: /cancel/i }));
  await waitFor(() => expect(opener).toHaveFocus());
  expect(api.runTemplate).not.toHaveBeenCalled();
});
