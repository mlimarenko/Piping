import { act, fireEvent, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import "@/shared/i18n";
import en from "@/shared/i18n/locales/en";
import { render } from "@/test/pageChrome";
import InventoryExportDialog from "./InventoryExportDialog";

describe("InventoryExportDialog", () => {
  it("exports selection to safe CSV and fails closed when all_filtered access is revoked", async () => {
    const onDownload = vi.fn();
    const fetchAllFiltered = vi.fn().mockRejectedValue(new Error("403 Forbidden"));

    render(
      <InventoryExportDialog
        open
        onOpenChange={vi.fn()}
        entity="Devices"
        pageRows={[
          { id: "d1", name: "=EVIL()", type: "Devices", status: "active" },
          { id: "d2", name: "core-02", type: "Devices", status: "active" },
        ]}
        selectedRows={[{ id: "d1", name: "=EVIL()", type: "Devices", status: "active" }]}
        totalMatching={2}
        columns={[
          { key: "name", label: "Name", accessor: (r) => r.name },
          { key: "status", label: "Status", accessor: (r) => r.status ?? null },
        ]}
        fetchAllFiltered={fetchAllFiltered}
        onDownload={onDownload}
      />,
    );

    // Selection is preselected; download produces safe CSV without formula execution
    fireEvent.click(screen.getByRole("button", { name: en.inventory.export.download }));
    expect(onDownload).toHaveBeenCalledWith(
      "devices-export.csv",
      "text/csv;charset=utf-8",
      "id,name,status\r\nd1,'=EVIL(),active",
    );

    // Switch to all_filtered -> 403 fails closed and does NOT download
    onDownload.mockClear();
    fireEvent.click(screen.getByLabelText(/All filtered/));
    fireEvent.click(screen.getByRole("button", { name: en.inventory.export.download }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(en.inventory.export.failed);
    expect(alert).toHaveFocus();
    expect(onDownload).not.toHaveBeenCalled();
  });

  it("does not download an in-flight response after leaving the inventory", async () => {
    let finish!: () => void;
    const response = new Promise<void>(resolve => { finish = resolve; });
    const fetchAllFiltered = vi.fn(async (_cap: number, _signal: AbortSignal) => {
      await response;
      return { rows: [{ id: "s1", name: "North", type: "Sites" }], total: 1 };
    });
    const onDownload = vi.fn();
    const { unmount } = render(
      <InventoryExportDialog
        open onOpenChange={vi.fn()} entity="Sites" pageRows={[]} selectedRows={[]}
        totalMatching={1} columns={[]} fetchAllFiltered={fetchAllFiltered} onDownload={onDownload}
      />,
    );
    fireEvent.click(screen.getByLabelText(/All filtered/));
    fireEvent.click(screen.getByRole("button", { name: en.inventory.export.download }));
    expect(screen.getByRole("button", { name: en.cancel })).toBeDisabled();
    unmount();
    expect(fetchAllFiltered.mock.calls[0]?.[1].aborted).toBe(true);
    await act(() => { finish(); return response; });
    expect(onDownload).not.toHaveBeenCalled();
  });
});
