import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { vi, it, expect } from "vitest";
import "@/shared/i18n";
import { fetchEffectiveSetting, upsertUserSetting } from "@/shared/settings/api";
import { defaultHiddenColumnsFor } from "@/shared/settings/registry";
import DataTable from "./DataTable";

vi.mock("@/shared/settings/api", () => ({
  deleteAdminSettingDefault: vi.fn(),
  deleteUserSetting: vi.fn(),
  fetchAdminSettingDefaults: vi.fn(),
  fetchEffectiveSetting: vi.fn(),
  fetchEffectiveSettings: vi.fn(),
  upsertAdminSettingDefault: vi.fn(),
  upsertUserSetting: vi.fn().mockResolvedValue(undefined),
}));

it("applies and persists column order, width and a single pin without losing old visibility", async () => {
  vi.mocked(fetchEffectiveSetting).mockResolvedValue({
    key: "table.column_visibility", value: { devices: { hidden: ["owner"] } }, source: "user",
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  const settingKey = "table.column_visibility";
  client.setQueryData(["settings", "effective", settingKey], {
    key: settingKey, value: { devices: { hidden: ["owner"] } }, source: "user",
  });
  const columns = [
    { key: "name", label: "Name" },
    { key: "status", label: "Status" },
    { key: "owner", label: "Owner" },
  ];
  const table = () => (
    <QueryClientProvider client={client}>
      <DataTable tableId="devices" columns={columns} data={[{ id: "1", name: "Alpha", status: "Active", owner: "Sam" }]} getRowKey={(row) => row.id} />
    </QueryClientProvider>
  );
  const view = render(table());
  fireEvent.click(screen.getByRole("button", { name: "Columns" }));
  const dialog = screen.getByRole("dialog");
  fireEvent.click(within(dialog).getByRole("button", { name: "Arrange columns" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Move Status up" }));
  await waitFor(() => expect(Array.from(view.container.querySelectorAll("th[data-column-key]")).map((el) => el.getAttribute("data-column-key"))).toEqual(["status", "name"]));
  const width = within(dialog).getByRole("spinbutton", { name: "Width of Status in pixels" });
  fireEvent.change(width, { target: { value: "240" } });
  fireEvent.blur(width);
  await waitFor(() => expect(view.container.querySelector('th[data-column-key="status"]')).toHaveStyle({ width: "240px" }));
  fireEvent.click(within(dialog).getByRole("button", { name: "Pin Status" }));
  await waitFor(() => expect(view.container.querySelector('th[data-column-key="status"]')).toHaveStyle({ position: "sticky", left: "0px" }));
  expect(view.container.querySelector("tbody td")).toHaveStyle({ position: "sticky" });
  await waitFor(() => expect(upsertUserSetting).toHaveBeenCalledWith(settingKey, {
    devices: { hidden: ["owner"], order: ["status", "name", "owner"], widths: { status: 240 }, pinned: ["status"] },
  }));
  const persisted = vi.mocked(upsertUserSetting).mock.lastCall?.[1];
  view.unmount();
  const restoredClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  restoredClient.setQueryData(["settings", "effective", settingKey], { key: settingKey, value: persisted, source: "user" });
  const restored = render(<QueryClientProvider client={restoredClient}><DataTable tableId="devices" columns={columns} data={[{ id: "1", name: "Alpha", status: "Active", owner: "Sam" }]} getRowKey={(row) => row.id} /></QueryClientProvider>);
  expect(Array.from(restored.container.querySelectorAll("th[data-column-key]")).map((el) => el.getAttribute("data-column-key"))).toEqual(["status", "name"]);
  expect(restored.container.querySelector('th[data-column-key="status"]')).toHaveStyle({ position: "sticky" });
});

it.each([
  ["default visibility", {}, Array.from(defaultHiddenColumnsFor("inventory.Devices"))],
  ["explicitly visible", { "inventory.Devices": { hidden: [] } }, []],
])("preserves %s on the first layout change", async (_label, initial, expectedHidden) => {
  vi.mocked(upsertUserSetting).mockClear();
  vi.mocked(fetchEffectiveSetting).mockResolvedValue({
    key: "table.column_visibility", value: initial, source: "user",
  });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
  client.setQueryData(["settings", "effective", "table.column_visibility"], {
    key: "table.column_visibility", value: initial, source: "user",
  });
  render(<QueryClientProvider client={client}><DataTable
    tableId="inventory.Devices"
    columns={[{ key: "name", label: "Name" }, { key: "serial", label: "Serial" }]}
    data={[{ id: "1", name: "Alpha", serial: "123" }]}
    getRowKey={(row) => row.id}
  /></QueryClientProvider>);
  fireEvent.click(screen.getByRole("button", { name: "Columns" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Arrange columns" }));
  fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: "Pin Name" }));
  await waitFor(() => expect(upsertUserSetting).toHaveBeenCalledWith("table.column_visibility", {
    "inventory.Devices": { hidden: expectedHidden, pinned: ["name"] },
  }));
});
