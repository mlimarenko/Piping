import type { ComponentProps } from "react";
import { cn } from "@/shared/lib/utils";

// Semantic table and virtual spacer adapted from ReUI's radix-nova
// data-grid-table and data-grid-table-virtual. The caller owns the row model.
function DataGridTable({ className, ...props }: ComponentProps<"table">) {
  return <table data-slot="data-grid-table" className={cn("w-full text-sm", className)} {...props} />;
}

function DataGridTableHeader(props: ComponentProps<"thead">) {
  return <thead data-slot="data-grid-table-header" {...props} />;
}

function DataGridTableBody(props: ComponentProps<"tbody">) {
  return <tbody data-slot="data-grid-table-body" {...props} />;
}

function DataGridTableRow(props: ComponentProps<"tr">) {
  return <tr data-slot="data-grid-table-row" {...props} />;
}

function DataGridTableHead(props: ComponentProps<"th">) {
  return <th data-slot="data-grid-table-head" {...props} />;
}

function DataGridTableCell(props: ComponentProps<"td">) {
  return <td data-slot="data-grid-table-cell" {...props} />;
}

function DataGridTableVirtualSpacer({ height, colSpan }: { height: number; colSpan: number }) {
  if (height <= 0) return null;
  return (
    <DataGridTableRow aria-hidden="true">
      <DataGridTableCell colSpan={colSpan} style={{ height, padding: 0, border: 0 }} />
    </DataGridTableRow>
  );
}

export {
  DataGridTable,
  DataGridTableHeader,
  DataGridTableBody,
  DataGridTableRow,
  DataGridTableHead,
  DataGridTableCell,
  DataGridTableVirtualSpacer,
};
