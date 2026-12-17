import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import "@/shared/i18n";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/shared/ui-primitives/dropdown-menu";
import { TooltipProvider } from "@/shared/ui-primitives/tooltip";

import DataTable from "./DataTable";
import RowActions from "./RowActions";
import type { UseTableColumnVisibilityResult } from "./useTableColumnVisibility";

const columnVisibilityState: UseTableColumnVisibilityResult = {
  hasOverride: false,
  hiddenColumns: new Set<string>(),
  setHidden: vi.fn(),
  reset: vi.fn(),
  source: "default",
};

vi.mock("./useTableColumnVisibility", () => ({
  useTableColumnVisibility: () => columnVisibilityState,
}));

interface Row {
  id: string;
  name: string;
}

const columns = [{ key: "name", label: "Name" }];
const emptyRows: Row[] = [];

beforeEach(() => {
  columnVisibilityState.hiddenColumns = new Set<string>();
  columnVisibilityState.setHidden = vi.fn();
  columnVisibilityState.reset = vi.fn();
  columnVisibilityState.source = "default";
});

/** Reads the trimmed text of each body row, skipping the header row. */
function bodyRowTexts(): string[] {
  return screen
    .getAllByRole("row")
    .slice(1)
    .map((row) => row.textContent?.trim() ?? "");
}

describe("DataTable uncontrolled client-side sorting", () => {
  const sortRows: Row[] = [
    { id: "b", name: "Banana" },
    { id: "a", name: "apple" },
    { id: "c", name: "Cherry" },
  ];

  it("reports mounted rows in sort order and updates on data replacement", () => {
    const report = vi.fn();
    const { rerender } = render(
      <DataTable columns={columns} data={sortRows} getRowKey={(row) => row.id} onRenderedRowsChange={report} />,
    );
    expect(report).toHaveBeenLastCalledWith(sortRows);
    fireEvent.click(screen.getByRole("button", { name: /name/i }));
    expect(report).toHaveBeenLastCalledWith([sortRows[1], sortRows[0], sortRows[2]]);
    rerender(<DataTable columns={columns} data={emptyRows} getRowKey={(row) => row.id} onRenderedRowsChange={report} />);
    expect(report).toHaveBeenLastCalledWith([]);
  });

  it("reorders rows through asc, desc, then back to the original order", () => {
    render(
      <DataTable columns={columns} data={sortRows} getRowKey={(row) => row.id} />,
    );

    // No sort applied yet: rows keep the caller-provided order.
    expect(bodyRowTexts()).toEqual(["Banana", "apple", "Cherry"]);

    const sortButton = screen.getByRole("button", { name: /name/i });

    // First click -> ascending (case-insensitive).
    fireEvent.click(sortButton);
    expect(bodyRowTexts()).toEqual(["apple", "Banana", "Cherry"]);

    // Second click -> descending.
    fireEvent.click(sortButton);
    expect(bodyRowTexts()).toEqual(["Cherry", "Banana", "apple"]);

    // Third click -> cleared, back to the original data order.
    fireEvent.click(sortButton);
    expect(bodyRowTexts()).toEqual(["Banana", "apple", "Cherry"]);
  });

  it("sorts by the column's getSortValue instead of the displayed field", () => {
    interface RankedRow {
      id: string;
      item: string;
      rank: number;
    }
    const rankedRows: RankedRow[] = [
      { id: "1", item: "Apple", rank: 2 },
      { id: "2", item: "Zebra", rank: 1 },
    ];

    render(
      <DataTable
        columns={[
          {
            key: "item",
            label: "Item",
            getSortValue: (row: RankedRow) => row.rank,
          },
        ]}
        data={rankedRows}
        getRowKey={(row) => row.id}
      />,
    );

    // Alphabetical order of the displayed field would be Apple, Zebra.
    fireEvent.click(screen.getByRole("button", { name: /item/i }));

    // getSortValue (rank) orders Zebra (1) ahead of Apple (2) instead.
    expect(bodyRowTexts()).toEqual(["Zebra", "Apple"]);
  });
});

describe("DataTable error state", () => {
  const rows: Row[] = [{ id: "row-1", name: "Persistent row" }];

  it.each([
    ["exception", new Error("Untrusted detail")],
    ["string", "Untrusted detail"],
    ["response object", { message: "Untrusted detail", details: "Untrusted detail" }],
  ])("uses the localized fallback for a raw %s", (_kind, error) => {
    render(
      <DataTable
        columns={columns}
        data={rows}
        getRowKey={(row) => row.id}
        error={error}
      />,
    );

    const alert = screen.getByRole("alert");
    expect(within(alert).getByText("Something went wrong while loading this list.")).toBeInTheDocument();
    expect(within(alert).queryByText("Failed to load data")).not.toBeInTheDocument();
    expect(screen.queryByText("Untrusted detail")).not.toBeInTheDocument();
    expect(screen.queryByText("Persistent row")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /retry/i })).not.toBeInTheDocument();
  });

  it("uses the caller's localized description without exposing the cause", () => {
    render(
      <DataTable
        columns={columns}
        data={emptyRows}
        getRowKey={(row) => row.id}
        error={new Error("Untrusted detail")}
        errorDescription="Could not load connection targets."
      />,
    );

    expect(screen.getByRole("alert")).toHaveTextContent("Could not load connection targets.");
    expect(screen.queryByText("Failed to load data")).not.toBeInTheDocument();
    expect(screen.queryByText("Untrusted detail")).not.toBeInTheDocument();
  });

  it("keeps the caller's single message and returns focus to the table after recovery", () => {
    const onRetry = vi.fn();
    const view = render(
      <DataTable
        columns={columns}
        data={rows}
        getRowKey={(row) => row.id}
        error={new Error("Unavailable")}
        errorDescription="Could not load connection targets."
        onRetry={onRetry}
      />,
    );

    const retry = screen.getByRole("button", { name: /retry/i });
    retry.focus();
    expect(retry).toHaveFocus();
    fireEvent.click(retry);
    expect(onRetry).toHaveBeenCalledOnce();
    expect(screen.getByRole("alert")).toHaveTextContent("Could not load connection targets.");

    view.rerender(
      <DataTable
        columns={columns}
        data={rows}
        getRowKey={(row) => row.id}
        onRetry={onRetry}
      />,
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Persistent row")).toBeInTheDocument();
    expect(view.container.querySelector('[data-table-scroll-viewport="true"]')).toHaveFocus();
  });

  it("keeps active column filters while the read has failed", () => {
    const onColumnFilterChange = vi.fn();
    render(
      <DataTable
        columns={[{ key: "status", label: "Status", filterOptions: [{ value: "active", label: "Active" }] }]}
        data={rows}
        getRowKey={(row) => row.id}
        error={new Error("Unavailable")}
        errorDescription="Could not load connection targets."
        columnFilters={{ status: ["active"] }}
        onColumnFilterChange={onColumnFilterChange}
      />,
    );

    const filter = screen.getByRole("button", { name: /filter.*status/i });
    expect(filter).toHaveAttribute("data-column-filter-selected-count", "1");
    expect(onColumnFilterChange).not.toHaveBeenCalled();
    expect(screen.queryByText("Persistent row")).not.toBeInTheDocument();
  });

  it("does not report cached rows or a previous total while the read has failed", () => {
    const report = vi.fn();
    const props = {
      columns, data: rows, getRowKey: (row: Row) => row.id, getSelectionLabel: (row: Row) => row.name,
      selectedKeys: new Set(["row-1"]), onRenderedRowsChange: report,
      pagination: { page: 0, pageSize: 50, total: 97, onPageChange: vi.fn(), onPageSizeChange: vi.fn() },
    };
    const view = render(<DataTable {...props} />);
    expect(screen.getByText("1–50 of 97")).toBeVisible();
    view.rerender(<DataTable {...props} error={new Error("Unavailable")} />);
    expect(screen.queryByText("1–50 of 97")).not.toBeInTheDocument();
    expect(screen.getByRole("checkbox")).toBeDisabled();
    expect(report).toHaveBeenLastCalledWith([]);
    view.rerender(<DataTable {...props} />);
    expect(screen.getByText("1–50 of 97")).toBeVisible();
    expect(screen.getByRole("checkbox", { name: /select all/i })).toBeChecked();
    expect(report).toHaveBeenLastCalledWith(rows);
  });
});

describe("DataTable empty and loading states", () => {
  it("renders the provided empty state when there is no data", () => {
    render(
      <DataTable
        columns={columns}
        data={emptyRows}
        getRowKey={(row) => row.id}
        emptyState={<div>Nothing to show here</div>}
      />,
    );

    expect(screen.getByText("Nothing to show here")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("announces the initial load and keeps five skeleton placeholder rows", () => {
    const view = render(
      <DataTable columns={columns} data={emptyRows} getRowKey={(row) => row.id} loading />,
    );

    // One visible loading row plus five decorative skeleton rows below the header.
    expect(screen.getByRole("status")).toHaveTextContent("Loading data…");
    expect(view.container.querySelectorAll('[data-slot="table-skeleton-row"]')).toHaveLength(5);
    expect(screen.getByRole("columnheader", { name: /name/i })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("table")).toHaveAttribute("aria-busy", "true");
  });
});

describe("DataTable toolbar and footer rows", () => {
  const multiColumns = [
    { key: "name", label: "Name" },
    { key: "status", label: "Status" },
  ];
  const multiRows = [{ id: "row-1", name: "Alpha", status: "Active" }];

  it("places the column-settings control in the toolbar row, not the header", () => {
    render(
      <DataTable
        columns={multiColumns}
        data={multiRows}
        getRowKey={(row) => row.id}
        tableId="toolbar-table"
        toolbar={<span>Custom toolbar</span>}
      />,
    );

    expect(screen.getByText("Custom toolbar")).toBeInTheDocument();

    const columnsButton = screen.getByRole("button", { name: /columns/i });
    // When a toolbar is present the settings button lives in the toolbar row,
    // so it must not be nested inside a table header cell.
    expect(columnsButton.closest("th")).toBeNull();
    expect(columnsButton.closest("thead")).toBeNull();
  });

  it("renders a custom footer when pagination is not configured", () => {
    render(
      <DataTable
        columns={multiColumns}
        data={multiRows}
        getRowKey={(row) => row.id}
        footer={<span>Footer summary</span>}
      />,
    );

    expect(screen.getByText("Footer summary")).toBeInTheDocument();
  });
});

describe("DataTable cell rendering", () => {
  it("stringifies numeric and boolean cell values when no render fn is given", () => {
    interface MetricRow {
      id: string;
      count: number;
      active: boolean;
    }
    const metricRows: MetricRow[] = [{ id: "m-1", count: 42, active: true }];

    render(
      <DataTable
        columns={[
          { key: "count", label: "Count" },
          { key: "active", label: "Active" },
        ]}
        data={metricRows}
        getRowKey={(row) => row.id}
      />,
    );

    expect(screen.getByRole("cell", { name: "42" })).toBeInTheDocument();
    expect(screen.getByRole("cell", { name: "true" })).toBeInTheDocument();
  });
});

describe("DataTable row selection and interaction", () => {
  const selectRows = [
    { id: "row-1", name: "Alpha" },
    { id: "row-2", name: "Bravo" },
  ];

  it.each(["Enter", " "])("does not activate the row when selecting a portalled row-action with %j", async (key) => {
    const onRowClick = vi.fn();
    const remove = vi.fn();
    render(
      <TooltipProvider><DataTable
        columns={[
          ...columns,
          { key: "actions", label: "Actions", render: () => (
            <RowActions label="Actions for Alpha">
              <DropdownMenuItem onSelect={remove}>Delete</DropdownMenuItem>
            </RowActions>
          ) },
        ]}
        data={selectRows.slice(0, 1)}
        getRowKey={(row) => row.id}
        onRowClick={onRowClick}
      /></TooltipProvider>,
    );
    const trigger = screen.getByRole("button", { name: "Actions for Alpha" });
    const row = trigger.closest("tr");
    trigger.focus();
    fireEvent.keyDown(trigger, { key: "ArrowDown" });
    const item = await screen.findByRole("menuitem", { name: "Delete" });
    await waitFor(() => expect(item).toHaveFocus());
    expect(row).not.toContainElement(item);
    fireEvent.keyDown(item, { key });
    expect(remove).toHaveBeenCalledTimes(1);
    expect(onRowClick).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
  });

  it("does not activate the row when clicking a portalled cell menu", async () => {
    const onRowClick = vi.fn();
    const changeStatus = vi.fn();
    render(
      <DataTable
        columns={[
          ...columns,
          { key: "status", label: "Status", render: () => (
            <DropdownMenu>
              <DropdownMenuTrigger asChild><button type="button">Change status</button></DropdownMenuTrigger>
              <DropdownMenuContent>
                <DropdownMenuItem onSelect={changeStatus}>Enable</DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) },
        ]}
        data={selectRows.slice(0, 1)}
        getRowKey={(row) => row.id}
        onRowClick={onRowClick}
      />,
    );
    fireEvent.keyDown(screen.getByRole("button", { name: "Change status" }), { key: "ArrowDown" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Enable" }));
    expect(changeStatus).toHaveBeenCalledTimes(1);
    expect(onRowClick).not.toHaveBeenCalled();
  });

  it("reflects and toggles per-row selection without firing a row click", () => {
    const onSelectionChange = vi.fn();
    const onRowClick = vi.fn();

    render(
      <DataTable
        columns={columns}
        data={selectRows}
        getRowKey={(row) => row.id}
        getSelectionLabel={row => row.name}
        selectedKeys={new Set(["row-2"])}
        onSelectionChange={onSelectionChange}
        onRowClick={onRowClick}
      />,
    );

    const firstRowCheckbox = screen.getByRole("checkbox", { name: /select row Alpha/i });
    const secondRowCheckbox = screen.getByRole("checkbox", { name: /select row Bravo/i });
    expect(firstRowCheckbox).not.toBeChecked();
    expect(secondRowCheckbox).toBeChecked();
    expect(screen.getByRole("checkbox", { name: /select all/i })).toBePartiallyChecked();

    // Selecting an unselected row adds it to the set.
    fireEvent.click(firstRowCheckbox);
    expect(onSelectionChange).toHaveBeenCalledWith(new Set(["row-1", "row-2"]));
    // The checkbox click must not bubble into a row-level click.
    expect(onRowClick).not.toHaveBeenCalled();

    // Toggling an already-selected row removes it.
    fireEvent.click(secondRowCheckbox);
    expect(onSelectionChange).toHaveBeenLastCalledWith(new Set<string>());
  });

  it("extends the primary cell control without nesting buttons or intercepting selection and other actions", () => {
    const open = vi.fn();
    const other = vi.fn();
    const select = vi.fn();
    render(<DataTable data={selectRows.slice(0, 1)} getRowKey={row => row.id}
      getSelectionLabel={row => row.name} selectedKeys={new Set()} onSelectionChange={select}
      columns={[
        { key: "name", label: "Name", render: row => <button data-row-action="" onClick={open}>{row.name}</button> },
        { key: "id", label: "ID" },
        { key: "actions", label: "Actions", render: () => <>
          <button onClick={other}>Edit</button>
          <a href="#history">History</a>
          <details><summary>More</summary></details>
          <label><input type="checkbox" />Pinned</label>
        </> },
      ]} />);
    const opener = screen.getByRole("button", { name: "Alpha" });
    const row = screen.getByRole("row", { name: /Alpha/ });
    expect(row).not.toHaveAttribute("tabindex");
    fireEvent.click(within(row).getByRole("checkbox", { name: /Select/ }));
    fireEvent.click(within(row).getByRole("button", { name: "Edit" }));
    fireEvent.click(within(row).getByRole("link"));
    fireEvent.click(within(row).getByText("More"));
    fireEvent.click(within(row).getByText("Pinned"));
    expect(within(row).getByRole("checkbox", { name: "Pinned" })).toBeChecked();
    expect(select).toHaveBeenCalledOnce();
    expect(other).toHaveBeenCalledOnce();
    expect(open).not.toHaveBeenCalled();
    fireEvent.click(within(row).getByText("row-1"));
    expect(opener).toHaveFocus();
    expect(open).toHaveBeenCalledOnce();
    fireEvent.click(opener);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("activates a clickable row via Enter and Space but ignores other keys", () => {
    const onRowClick = vi.fn();

    render(
      <DataTable
        columns={columns}
        data={selectRows.slice(0, 1)}
        getRowKey={(row) => row.id}
        onRowClick={onRowClick}
      />,
    );

    const row = screen.getByRole("button", { name: /alpha/i });

    fireEvent.keyDown(row, { key: "a" });
    expect(onRowClick).not.toHaveBeenCalled();

    fireEvent.keyDown(row, { key: "Enter" });
    fireEvent.keyDown(row, { key: " " });

    expect(onRowClick).toHaveBeenCalledTimes(2);
    expect(onRowClick).toHaveBeenNthCalledWith(1, selectRows[0], row);
    expect(onRowClick).toHaveBeenNthCalledWith(2, selectRows[0], row);
  });

  it("marks the currently selected row and leaves the others unstyled", () => {
    render(
      <DataTable
        columns={columns}
        data={selectRows}
        getRowKey={(row) => row.id}
        selectedRow={selectRows[0]}
      />,
    );

    const selectedTr = screen.getByText("Alpha").closest("tr");
    const otherTr = screen.getByText("Bravo").closest("tr");

    expect(selectedTr?.className).toContain("bg-primary/6");
    expect(otherTr?.className).not.toContain("bg-primary/6");
    expect(otherTr?.className).toContain("hover:bg-accent/20");
  });
});

describe("DataTable search-empty states", () => {
  const multiColumns = [
    { key: "name", label: "Name" },
    { key: "status", label: "Status" },
    { key: "owner", label: "Owner" },
  ];
  const multiRows = [{ id: "row-1", name: "Alpha", status: "Active", owner: "Sam" }];
  const filterOptions = ["Active", "Paused", "Queued", "Running", "Completed", "Failed"].map(
    (label) => ({ value: label.toLowerCase(), label }),
  );

  it("filters the column-settings list and shows an empty note for no matches", () => {
    render(
      <DataTable
        columns={multiColumns}
        data={multiRows}
        getRowKey={(row) => row.id}
        tableId="search-table"
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /columns/i }));
    const dialog = screen.getByRole("dialog");
    const search = within(dialog).getByRole("textbox", { name: /find a column/i });
    expect(within(dialog).getByRole("button", { name: /reset/i })).toBeDisabled();

    fireEvent.change(search, { target: { value: "own" } });
    expect(within(dialog).getByRole("checkbox", { name: /owner/i })).toBeInTheDocument();
    expect(
      within(dialog).queryByRole("checkbox", { name: /status/i }),
    ).not.toBeInTheDocument();

    fireEvent.change(search, { target: { value: "zzz-no-match" } });
    expect(within(dialog).getByText(/no matching values/i)).toBeInTheDocument();
  });

  it("reveals a previously hidden column when its settings toggle is clicked", () => {
    columnVisibilityState.hiddenColumns = new Set(["status"]);

    render(
      <DataTable
        columns={multiColumns}
        data={multiRows}
        getRowKey={(row) => row.id}
        tableId="reveal-table"
      />,
    );

    // "status" starts hidden.
    expect(screen.queryByRole("columnheader", { name: /status/i })).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /columns/i }));
    const dialog = screen.getByRole("dialog");
    const statusToggle = within(dialog).getByRole("checkbox", { name: /status/i });
    expect(statusToggle).toHaveAttribute("aria-checked", "false");

    // Clicking an unchecked, enabled column removes it from the hidden set.
    fireEvent.click(statusToggle);
    expect(columnVisibilityState.setHidden).toHaveBeenCalledWith(new Set<string>());
  });

  it("shows an empty note when a column filter search matches nothing", () => {
    render(
      <DataTable
        columns={[
          {
            key: "status",
            label: "Status",
            filterOptions,
          },
        ]}
        data={multiRows}
        getRowKey={(row) => row.id}
        columnFilters={{ status: [] }}
        onColumnFilterChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /filter.*status/i }));
    const dialog = screen.getByRole("dialog");
    const search = within(dialog).getByRole("textbox", { name: /search choices/i });

    fireEvent.change(search, { target: { value: "no-such-value" } });
    expect(within(dialog).getByText(/no matching values/i)).toBeInTheDocument();
  });

  it("keeps the selected filter available to remove during a search", () => {
    const onColumnFilterChange = vi.fn();
    render(
      <DataTable
        columns={[
          {
            key: "status",
            label: "Status",
            filterOptions,
          },
        ]}
        data={multiRows}
        getRowKey={(row) => row.id}
        columnFilters={{ status: ["active"] }}
        onColumnFilterChange={onColumnFilterChange}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: /filter.*status/i }));
    const dialog = within(screen.getByRole("dialog"));
    fireEvent.change(dialog.getByRole("textbox", { name: /search choices/i }), {
      target: { value: "paused" },
    });

    const active = dialog.getByRole("checkbox", { name: "Active", checked: true });
    expect(dialog.getByRole("checkbox", { name: "Paused", checked: false })).toBeVisible();
    fireEvent.click(active);
    expect(onColumnFilterChange).toHaveBeenCalledWith("status", []);
  });
});
