import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { revealHorizontally } from "@/shared/ui-primitives/horizontal-viewport";
import { COMPACT_ICON_BOX } from "@/shared/ui-primitives/controlSize";
import {
  DataGridTable,
  DataGridTableBody,
  DataGridTableCell,
  DataGridTableHead,
  DataGridTableHeader,
  DataGridTableRow,
  DataGridTableVirtualSpacer,
} from "@/shared/ui-primitives/data-grid-table";
import { useVirtualizer, type VirtualItem } from "@tanstack/react-virtual";
import { ChevronUp, ChevronDown, ChevronsUpDown, Funnel, RotateCcw, Settings2, X } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { ApiError } from "@/shared/api/client";
import SurfaceCard from "./SurfaceCard";
import PageState from "./PageState";
import { Checkbox } from "@/shared/ui-primitives/checkbox";
import SearchInput from "@/shared/ui-shared/SearchInput";
import { Popover, PopoverContent, PopoverTrigger } from "@/shared/ui-primitives/popover";
import { Skeleton } from "@/shared/ui-primitives/skeleton";
import { TablePagination, type TablePaginationProps } from "./Pagination";
import { useTableColumnVisibility } from "./useTableColumnVisibility";
import { Hint } from "./Hint";
import { MAX_TABLE_COLUMN_WIDTH, MIN_TABLE_COLUMN_WIDTH, type TableColumnVisibilityEntry } from "@/shared/settings/registry";

const DEFAULT_NON_HIDEABLE_KEYS = ["actions"];

function assertUniqueColumnKeys<T>(columns: Column<T>[], tableId?: string) {
  if (!import.meta.env.DEV) return;

  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const column of columns) {
    if (seen.has(column.key)) duplicates.add(column.key);
    else seen.add(column.key);
  }

  if (duplicates.size > 0) {
    const scope = tableId ? ` "${tableId}"` : "";
    throw new Error(
      `DataTable${scope} received duplicate column keys: ${Array.from(duplicates).join(", ")}`,
    );
  }
}

function assertKnownHiddenColumnKeys<T>(
  columns: Column<T>[],
  hiddenColumns: Set<string>,
  nonHideableKeys: Set<string>,
  tableId?: string,
) {
  if (!import.meta.env.DEV || hiddenColumns.size === 0) return;

  const knownKeys = new Set(columns.map((column) => column.key));
  const stale = Array.from(hiddenColumns).filter((key) => !knownKeys.has(key));
  if (stale.length > 0) {
    const scope = tableId ? ` "${tableId}"` : "";
    console.warn(`DataTable${scope} ignored stale hidden column keys: ${stale.join(", ")}`);
  }

  const locked = Array.from(hiddenColumns).filter((key) => nonHideableKeys.has(key));
  if (locked.length > 0) {
    const scope = tableId ? ` "${tableId}"` : "";
    console.warn(`DataTable${scope} ignored hidden non-hideable keys: ${locked.join(", ")}`);
  }
}

function isColumnManagedInSettings<T>(column: Column<T>): boolean {
  return !column.excludeFromSettings && !!column.label;
}

function assertColumnSettingsContract<T>(
  columns: Column<T>[],
  nonHideableKeys: Set<string>,
  tableId?: string,
) {
  if (!import.meta.env.DEV || !tableId) return;

  const invalid = columns.filter(
    (column) =>
      !isColumnManagedInSettings(column) &&
      !column.excludeFromSettings &&
      !nonHideableKeys.has(column.key),
  );
  if (invalid.length === 0) return;

  throw new Error(
    `DataTable "${tableId}" has columns missing a settings contract: ${invalid
      .map((column) => column.key)
      .join(", ")}. Columns rendered in a settings-enabled table must either define a label or set excludeFromSettings: true.`,
  );
}

function assertUniqueManagedColumnLabels<T>(columns: Column<T>[], tableId?: string) {
  if (!import.meta.env.DEV || !tableId) return;

  const seen = new Map<string, string>();
  const duplicates = new Map<string, string[]>();
  for (const column of settingsColumns(columns)) {
    const normalizedLabel = column.label.trim();
    if (!normalizedLabel) continue;

    const existingKey = seen.get(normalizedLabel);
    if (!existingKey) {
      seen.set(normalizedLabel, column.key);
      continue;
    }

    const duplicateKeys = duplicates.get(normalizedLabel) ?? [existingKey];
    duplicateKeys.push(column.key);
    duplicates.set(normalizedLabel, duplicateKeys);
  }

  if (duplicates.size === 0) return;

  throw new Error(
    `DataTable "${tableId}" has duplicate managed column labels: ${Array.from(duplicates.entries())
      .map(([label, keys]) => `${label} (${keys.join(", ")})`)
      .join("; ")}. Settings-managed columns must have unique user-facing labels.`,
  );
}

function settingsColumns<T>(columns: Column<T>[]): Column<T>[] {
  return columns.filter((column) => isColumnManagedInSettings(column));
}

function sanitizeHiddenColumns<T>(
  columns: Column<T>[],
  hiddenColumns: Set<string>,
  nonHideableKeys: Set<string>,
): Set<string> {
  const knownKeys = new Set(
    columns
      .filter((column) => isColumnManagedInSettings(column) && !nonHideableKeys.has(column.key))
      .map((column) => column.key),
  );
  return new Set(
    Array.from(hiddenColumns).filter((key) => knownKeys.has(key)),
  );
}

function shouldIgnoreRowActivation(target: EventTarget | null, currentTarget: HTMLElement): boolean {
  if (!(target instanceof Element)) return false;
  // React portal events bubble through the row tree, outside the row's DOM.
  if (!currentTarget.contains(target)) return true;
  const interactiveTarget = target.closest(
    'button,a,input,select,textarea,label,summary,[data-selection],[role="button"],[role="link"],[role="checkbox"],[role="switch"],[contenteditable="true"]',
  );
  return !!interactiveTarget && interactiveTarget !== currentTarget;
}

function renderCellValue(value: unknown): string {
  if (value === null || value === undefined) return "";
  if (typeof value === "string") return value;
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    return String(value);
  }
  return "";
}

export interface Column<T> {
  key: string;
  label: string;
  excludeFromSettings?: boolean;
  render?: (row: T) => React.ReactNode;
  className?: string;
  width?: string;
  sortable?: boolean;
  filterable?: boolean;
  getSortValue?: (row: T) => unknown;
  filterOptions?: DataTableFilterOption[];
  /**
   * Custom filter body for dimensions the static option list cannot express:
   * async server lookups and inputs without a value list (date ranges). The
   * shared funnel popover still owns the trigger, badge, header and clear
   * action; this supplies the body and its active-value count.
   */
  filterMenu?: DataTableFilterMenuConfig;
}

export interface DataTableColumnFilterMenuContext {
  /** Closes the funnel popover after a commit (e.g. a single-value pick). */
  close: () => void;
}

export interface DataTableFilterMenuConfig {
  /** Active filters behind this column, shown on the funnel badge. */
  selectedCount: number;
  /** Clears every filter this column owns. */
  onClear: () => void;
  /** Body replacing the static search + option list. */
  render: (context: DataTableColumnFilterMenuContext) => React.ReactNode;
}

export interface DataTableFilterOption {
  key?: string;
  value: string;
  label: string;
  /** Technical context under the label (raw code, hostname); also searched. */
  secondary?: string;
  count?: number;
}

type RowIntentHandlers = Pick<React.DOMAttributes<HTMLTableRowElement>,
  "onPointerEnter" | "onPointerLeave" | "onFocusCapture" | "onBlurCapture">;

type DataTableVirtualization =
  | boolean
  | {
      threshold?: number;
      estimateSize?: number;
      overscan?: number;
    };

interface DataTableProps<T> {
  columns: Column<T>[];
  data: T[];
  onRowClick?: (row: T, element: HTMLTableRowElement) => void;
  isRowClickable?: (row: T) => boolean;
  rowIntentHandlers?: (row: T) => RowIntentHandlers;
  selectedRow?: T | null;
  getRowKey: (row: T) => string;
  toolbar?: React.ReactNode;
  toolbarActions?: React.ReactNode;
  toolbarEnd?: React.ReactNode;
  emptyState?: React.ReactNode;
  className?: string;
  /** Constrain the rows, never the toolbar or pagination. */
  rowViewport?: "bounded" | "fill";
  getSelectionLabel?: (row: T) => string;
  selectedKeys?: Set<string>;
  onSelectionChange?: (keys: Set<string>) => void;
  footer?: React.ReactNode;
  loading?: boolean;
  error?: unknown;
  /**
   * The one localized failure sentence for this table, never the response body
   * or exception message. It is rendered as the error title instead of stacking
   * a generic title above a caller-specific failure.
   */
  errorDescription?: string;
  /**
   * Retry handler for the error state. Typed as possibly-async so callers can
   * hand over a query `refetch` directly (`onRetry={() => q.refetch()}`)
   * instead of discarding the promise with the `void` operator: returning it
   * satisfies no-floating-promises without the operator that
   * typescript:S3735 rejects.
   */
  onRetry?: () => void | Promise<unknown>;
  density?: "compact" | "comfortable";
  /**
   * Keeps large client-rendered tables responsive by mounting only visible rows.
   * This is intentionally a rendering-only optimization: sorting, current-page
   * selection, row click handling, and pagination contracts continue to operate
   * on the full `data` array passed by the caller.
   */
  virtualizeRows?: DataTableVirtualization;
  /** Rows currently mounted by the table, including virtualization overscan. */
  onRenderedRowsChange?: (rows: T[]) => void;
  sortState?: DataTableSortState | null;
  onSortChange?: (next: DataTableSortState | null) => void;
  columnFilters?: Record<string, string[]>;
  onColumnFilterChange?: (key: string, values: string[]) => void;
  onColumnFilterOpenChange?: (key: string, open: boolean) => void;
  /**
   * When provided, the table operates in server-driven pagination mode:
   * - `data` is rendered as-is (current page slice, no client sort)
   * - Sort affordances are hidden unless controlled sorting is provided
   * - A `<TablePagination>` control is rendered in the footer
   */
  pagination?: TablePaginationProps;
  /**
   * Stable identifier for this table. When set, a per-user column-visibility
   * control (the column-settings button) is rendered and hidden columns are
   * persisted under the `table.column_visibility` setting keyed by this id.
   */
  tableId?: string;
  /**
   * Column keys that can never be hidden via the column-settings picker.
   * Defaults to `"actions"` and the first data column. The last remaining
   * visible column is always protected as well (at least one stays visible).
   */
  nonHideableKeys?: string[];
  scrollLabel?: string;
}

type SortDir = "asc" | "desc" | null;
export interface DataTableSortState {
  key: string;
  dir: Exclude<SortDir, null>;
}

interface ColumnFilterMenuProps {
  tableId?: string;
  columnKey: string;
  label: string;
  options: DataTableFilterOption[];
  selectedValues: string[];
  onChange: (key: string, values: string[]) => void;
  onOpenChange?: (key: string, open: boolean) => void;
  custom?: DataTableFilterMenuConfig;
}

const MAX_OPTIONS_WITHOUT_SEARCH = 5;
const columnPopover = "w-[min(18rem,calc(100vw-16px))] max-h-[min(26rem,var(--radix-popover-content-available-height))] overflow-y-auto overscroll-contain scroll-py-[12px] p-0 [overflow-wrap:anywhere] data-[state=closed]:animate-none data-[state=open]:animate-none";
const columnChoice = {
  className: "flex h-auto min-h-9 w-full min-w-0 justify-start gap-[8px] px-[8px] py-[6px] text-left text-sm transition-colors enabled:hover:bg-accent enabled:active:bg-accent focus-visible:-outline-offset-2 max-md:min-h-[44px] pointer-coarse:min-h-[44px] disabled:opacity-100",
  onKeyDown(event: React.KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "Enter") return;
    event.preventDefault();
    if (!event.repeat) event.currentTarget.click();
  },
};

function ColumnFilterMenu({
  tableId,
  columnKey,
  label,
  options,
  selectedValues,
  onChange,
  onOpenChange,
  custom,
}: ColumnFilterMenuProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const firstOptionRef = useRef<HTMLButtonElement>(null);
  const openedWithKeyboard = useRef(false);
  const [query, setQuery] = useState("");
  const selected = useMemo(() => new Set(selectedValues), [selectedValues]);
  const optionsWithSelectedValues = useMemo(() => {
    const knownValues = new Set(options.map((option) => option.value));
    const missingSelectedOptions: DataTableFilterOption[] = selectedValues
      .filter((value) => !knownValues.has(value))
      .map((value) => ({ key: `selected:${value}`, value, label: value }));
    return missingSelectedOptions.length > 0
      ? [...missingSelectedOptions, ...options]
      : options;
  }, [options, selectedValues]);
  const showSearch = !custom && options.length > MAX_OPTIONS_WITHOUT_SEARCH;
  const normalizedQuery = showSearch ? query.trim().toLocaleLowerCase() : "";
  const filteredOptions = useMemo(
    () =>
      normalizedQuery
        ? optionsWithSelectedValues.filter((option) =>
            selected.has(option.value) || [option.label, option.secondary]
              .filter((part): part is string => Boolean(part))
              .some((part) => part.toLocaleLowerCase().includes(normalizedQuery)),
          )
        : optionsWithSelectedValues,
    [normalizedQuery, optionsWithSelectedValues, selected],
  );
  const selectedCount = custom ? custom.selectedCount : selectedValues.length;

  const toggleValue = (value: string) => {
    const next = new Set(selectedValues);
    if (next.has(value)) next.delete(value);
    else next.add(value);
    onChange(columnKey, Array.from(next));
  };

  const close = () => setOpen(false);

  const clearFilter = () => {
    (searchRef.current ?? firstOptionRef.current ?? contentRef.current)?.focus();
    if (custom) {
      custom.onClear();
      return;
    }
    onChange(columnKey, []);
    setQuery("");
  };

  const handleOpenChange = (next: boolean) => {
    setOpen(next);
    onOpenChange?.(columnKey, next);
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <Hint content={t("dataTable.filterBy", { col: label, defaultValue: `Filter ${label}` })}><PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          data-column-filter-trigger="true"
          data-column-filter-table-id={tableId}
          data-column-filter-key={columnKey}
          data-column-filter-selected-count={selectedCount}
          aria-label={t("dataTable.filterBy", {
            col: label,
            defaultValue: `Filter ${label}`,
          })}
          className={cn(
            "relative size-6 shrink-0 text-muted-foreground max-md:min-h-[44px] max-md:min-w-[44px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]",
            selectedCount > 0 && "bg-primary/10 text-primary",
          )}
          onClick={(event) => {
            openedWithKeyboard.current = event.detail === 0;
            event.stopPropagation();
          }}
        >
          <Funnel className="size-[min(1rem,24px)]" />
          {selectedCount > 0 && (
            <span aria-hidden="true" className="absolute right-0 top-0 flex h-3.5 min-w-3.5 items-center justify-center rounded-full bg-primary px-0.5 text-[10px] font-semibold leading-none text-primary-foreground">
              {selectedCount}
            </span>
          )}
        </Button>
      </PopoverTrigger></Hint>
      <PopoverContent
        ref={contentRef}
        align="end"
        collisionPadding={8}
        className={columnPopover}
        aria-label={t("dataTable.filterTitle", { col: label })}
        data-column-filter-content="true"
        data-column-filter-table-id={tableId}
        data-column-filter-key={columnKey}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (openedWithKeyboard.current && !custom) {
            const initialFocus = showSearch ? searchRef.current : firstOptionRef.current;
            (initialFocus ?? contentRef.current)?.focus({ preventScroll: true });
          }
        }}
      >
        <div className="border-b border-border/40 px-[12px] py-[8px]">
          <div className="flex items-start justify-between gap-[8px]">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-foreground">
                {t("dataTable.filterTitle", {
                  col: label,
                  defaultValue: `Filter ${label}`,
                })}
              </p>
              <p className="text-xs text-muted-foreground">
                {selectedCount > 0
                  ? t("dataTable.filterSelected", {
                      count: selectedCount,
                      defaultValue: `${selectedCount} selected`,
                    })
                  : t("dataTable.filterSelectValues", {
                      defaultValue: "Select values",
                    })}
              </p>
            </div>
            {selectedCount > 0 && (
              <Button
                type="button"
                variant="ghost"
                size="icon-sm"
                className="relative z-[1] size-6"
                aria-label={t("dataTable.clearFilter", {
                  col: label,
                  defaultValue: `Clear ${label} filter`,
                })}
                data-column-filter-clear="true"
                onClick={clearFilter}
              >
                <X className="h-3.5 w-3.5" />
              </Button>
            )}
          </div>
          {showSearch && (
            <SearchInput
              ref={searchRef}
              containerClassName="mt-2"
              value={query}
              onValueChange={setQuery}
              placeholder={t("dataTable.searchFilterOptions", {
                defaultValue: "Search choices…",
              })}
              data-column-filter-search="true"
            />
          )}
        </div>
        {custom ? custom.render({ close }) : (
        <div className="p-[4px]">
          {filteredOptions.length > 0 ? (
            filteredOptions.map((option, index) => {
              const checked = selected.has(option.value);
              return (
                <Checkbox
                  key={option.key ?? option.value}
                  ref={index === 0 ? firstOptionRef : undefined}
                  checked={checked}
                  data-column-filter-option="true"
                  data-column-filter-option-value={option.value}
                  data-column-filter-option-selected={checked ? "true" : "false"}
                  {...columnChoice}
                  onCheckedChange={() => toggleValue(option.value)}
                >
                  <span className="min-w-0 flex-1">
                    {option.label}
                    {option.secondary && (
                      <span className="block font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                        {option.secondary}
                      </span>
                    )}
                  </span>
                  {typeof option.count === "number" && (
                    <span className="max-w-[40%] text-xs tabular-nums text-muted-foreground">
                      {option.count}
                    </span>
                  )}
                </Checkbox>
              );
            })
          ) : (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">
              {t("dataTable.noFilterValues", {
                defaultValue: "No matching values",
              })}
            </div>
          )}
        </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

function ColumnWidthField({ label, width, onChange }: { label: string; width?: number; onChange: (value?: number) => void }) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  const save = () => {
    if (draft === null) return;
    const parsed = Number(draft);
    if (draft === "") onChange();
    else if (Number.isFinite(parsed)) onChange(Math.max(MIN_TABLE_COLUMN_WIDTH, Math.min(MAX_TABLE_COLUMN_WIDTH, Math.round(parsed))));
    setDraft(null);
  };
  return (
    <label className="flex items-center gap-1 text-xs">
      <span>{t("dataTable.width")}</span>
      <Input type="number" min={MIN_TABLE_COLUMN_WIDTH} max={MAX_TABLE_COLUMN_WIDTH} step={1}
        aria-label={t("dataTable.columnWidth", { col: label })}
        value={draft ?? String(width ?? "")}
        placeholder={t("dataTable.automaticWidth")}
        className="w-20 min-w-0 px-1 text-end tabular-nums"
        onChange={event => setDraft(event.currentTarget.value)}
        onBlur={save}
        onKeyDown={event => {
          if (event.key !== "Enter") return;
          event.preventDefault();
          save();
        }} />
    </label>
  );
}

interface ColumnSettingsMenuProps<T> {
  tableId?: string;
  columns: Column<T>[];
  hiddenColumns: Set<string>;
  activeFilterKeys: Set<string>;
  activeSortKey: string | null;
  nonHideableKeys: Set<string>;
  onChange: (next: Set<string>) => void;
  onReset?: () => void;
  layout?: TableColumnVisibilityEntry;
  onLayoutChange?: (patch: Partial<Omit<TableColumnVisibilityEntry, "hidden">>) => void;
}

function ColumnSettingsMenu<T>({
  tableId,
  columns,
  hiddenColumns,
  activeFilterKeys,
  activeSortKey,
  nonHideableKeys,
  onChange,
  onReset,
  layout,
  onLayoutChange,
}: ColumnSettingsMenuProps<T>) {
  const { t } = useTranslation();
  const searchRef = useRef<HTMLInputElement>(null);
  const openedWithKeyboard = useRef(false);
  const [query, setQuery] = useState("");
  const [showLayout, setShowLayout] = useState(false);
  const managedColumns = useMemo(() => settingsColumns(columns), [columns]);
  const pendingMoveFocus = useRef<HTMLButtonElement | null>(null);
  useLayoutEffect(() => {
    const trigger = pendingMoveFocus.current;
    pendingMoveFocus.current = null;
    if (!trigger?.isConnected) return;
    const target = trigger.disabled ? trigger.parentElement?.querySelector<HTMLButtonElement>("[data-column-move]:not(:disabled)") : trigger;
    target?.focus({ preventScroll: true });
  }, [layout?.order]);
  const normalizedQuery = query.trim().toLocaleLowerCase();
  const filteredColumns = useMemo(
    () =>
      normalizedQuery
        ? managedColumns.filter((col) =>
            col.label.toLocaleLowerCase().includes(normalizedQuery),
          )
        : managedColumns,
    [managedColumns, normalizedQuery],
  );
  const visibleCount = columns.filter(
    (col) =>
      isColumnManagedInSettings(col) &&
      (nonHideableKeys.has(col.key) ||
        activeFilterKeys.has(col.key) ||
        activeSortKey === col.key ||
        !hiddenColumns.has(col.key)),
  ).length;
  const hiddenCount = columns.filter(
    (col) =>
      isColumnManagedInSettings(col) &&
      !nonHideableKeys.has(col.key) &&
      !activeFilterKeys.has(col.key) &&
      activeSortKey !== col.key &&
      hiddenColumns.has(col.key),
  ).length;

  const toggleColumn = (key: string, currentlyVisible: boolean) => {
    const next = new Set(hiddenColumns);
    if (currentlyVisible) next.add(key);
    else next.delete(key);
    onChange(next);
  };

  const moveColumn = (key: string, distance: -1 | 1, trigger: HTMLButtonElement) => {
    const order = managedColumns.map(column => column.key);
    const from = order.indexOf(key);
    const to = from + distance;
    if (from < 0 || to < 0 || to >= order.length) return;
    order.splice(from, 1);
    order.splice(to, 0, key);
    pendingMoveFocus.current = trigger;
    onLayoutChange?.({ order });
  };

  return (
    <Popover onOpenChange={open => {
      if (!open) {
        setQuery("");
        setShowLayout(false);
      }
    }}>
      <Hint content={t("dataTable.columnsButton", { defaultValue: "Columns" })}><PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          // Keep a settings-trigger click from bubbling to an ancestor sort
          // handler (e.g. when rendered inside a sortable header cell). The
          // guard lives on the native interactive trigger, not a wrapper.
          onClick={(event) => {
            openedWithKeyboard.current = event.detail === 0;
            event.stopPropagation();
          }}
          data-column-settings-trigger={tableId ? "true" : undefined}
          data-column-settings-table-id={tableId}
          aria-label={t("dataTable.columnsButton", { defaultValue: "Columns" })}
          className={cn(
            COMPACT_ICON_BOX, "relative text-muted-foreground hover:text-foreground",
            hiddenCount > 0 && "text-primary",
          )}
        >
          <Settings2 className="size-[min(1rem,24px)]" />
        </Button>
      </PopoverTrigger></Hint>
      <PopoverContent
        align="end"
        collisionPadding={8}
        className={columnPopover}
        aria-label={t("dataTable.columnsTitle")}
        data-column-settings-content={tableId ? "true" : undefined}
        data-column-settings-table-id={tableId}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (openedWithKeyboard.current) searchRef.current?.focus({ preventScroll: true });
        }}
      >
        <div className="@container/columns border-b border-border/40 px-[12px] py-[8px]">
          <div className="flex items-center justify-between gap-[8px]">
            <div className="min-w-0">
              <p className="text-xs font-semibold text-foreground">
                {t("dataTable.columnsButton")}
              </p>
              <p
                className="text-xs text-muted-foreground"
                data-column-settings-visible-count={visibleCount}
                data-column-settings-total-count={managedColumns.length}
              >
                {t("dataTable.columnsVisible", {
                  count: visibleCount,
                  defaultValue: `${visibleCount} shown`,
                })}
              </p>
            </div>
            <Hint content={t("dataTable.columnsReset")}><Button
              type="button"
              variant="ghost"
              size="sm"
              aria-label={t("dataTable.columnsReset")}
              className="shrink-0 px-[8px] text-xs text-muted-foreground @max-[14rem]/columns:!size-[44px] @max-[14rem]/columns:!min-h-[44px] @max-[14rem]/columns:!min-w-[44px]"
              disabled={!onReset}
              onClick={() => {
                searchRef.current?.focus();
                onReset?.();
              }}
            >
              <RotateCcw className="hidden size-[20px] @max-[14rem]/columns:block" aria-hidden />
              <span className="@max-[14rem]/columns:hidden">{t("dataTable.columnsReset")}</span>
            </Button></Hint>
          </div>
          <Button type="button" variant={showLayout ? "secondary" : "outline"} size="sm"
            className="mt-2 h-auto min-h-8 max-w-full whitespace-normal text-start"
            aria-pressed={showLayout} onClick={() => setShowLayout(active => !active)}>
            {t("dataTable.arrangeColumns")}
          </Button>
          <SearchInput
            ref={searchRef}
            containerClassName="mt-[8px]"
            value={query}
            onValueChange={setQuery}
            placeholder={t("dataTable.searchColumns")}
          />
          {showLayout && <p className="mt-1 text-xs text-muted-foreground">{t("dataTable.singlePinHint")}</p>}
        </div>
        <div className="p-[4px]">
          {filteredColumns.length > 0 ? (
            filteredColumns.map((col) => {
              const isLocked = nonHideableKeys.has(col.key);
              const hasActiveFilter = activeFilterKeys.has(col.key);
              const hasActiveSort = activeSortKey === col.key;
              const isVisible =
                isLocked || hasActiveFilter || hasActiveSort || !hiddenColumns.has(col.key);
              // Keep at least one column visible: the last visible column can
              // never be toggled off.
              const isLastVisible = isVisible && visibleCount <= 1;
              const disabled = isLocked || isLastVisible || hasActiveFilter || hasActiveSort;
              return (
                <div key={col.key} className="border-b border-border/40 last:border-0">
                <Checkbox
                  disabled={disabled}
                  checked={isVisible}
                  data-column-settings-key={col.key}
                  data-column-settings-visible={isVisible ? "true" : "false"}
                  {...columnChoice}
                  onCheckedChange={() => toggleColumn(col.key, isVisible)}
                >
                  <span className="flex min-w-0 flex-1 flex-wrap items-center justify-between gap-x-[8px]">
                    <span data-slot="column-label">{col.label}</span>{" "}
                    {disabled && (
                      <span className="text-xs text-muted-foreground">
                        {hasActiveFilter ? t("dataTable.columnFiltered")
                          : hasActiveSort ? t("dataTable.columnSorted")
                            : t("dataTable.columnLocked")}
                      </span>
                    )}
                  </span>
                </Checkbox>
                 {showLayout && <div className="flex flex-wrap items-center gap-1 px-2 pb-2">
                  <Button type="button" variant="outline" size="icon-sm" data-column-move="up"
                    aria-label={t("dataTable.moveUp", { col: col.label })}
                    disabled={managedColumns[0]?.key === col.key}
                    onClick={event => moveColumn(col.key, -1, event.currentTarget)}><ChevronUp aria-hidden="true" /></Button>
                  <Button type="button" variant="outline" size="icon-sm" data-column-move="down"
                    aria-label={t("dataTable.moveDown", { col: col.label })}
                    disabled={managedColumns.at(-1)?.key === col.key}
                    onClick={event => moveColumn(col.key, 1, event.currentTarget)}><ChevronDown aria-hidden="true" /></Button>
                  <ColumnWidthField label={col.label} width={layout?.widths?.[col.key]} onChange={width => {
                    if (width === layout?.widths?.[col.key]) return;
                    const widths = { ...layout?.widths };
                    if (width === undefined) delete widths[col.key];
                    else widths[col.key] = width;
                    onLayoutChange?.({ widths });
                  }} />
                  <Button type="button" variant={layout?.pinned?.[0] === col.key ? "secondary" : "outline"} size="sm"
                    aria-pressed={layout?.pinned?.[0] === col.key}
                    aria-label={t("dataTable.pinColumn", { col: col.label })}
                    disabled={!isVisible}
                    onClick={() => onLayoutChange?.({ pinned: layout?.pinned?.[0] === col.key ? [] : [col.key] })}>
                    {t("dataTable.pin")}
                  </Button>
                 </div>}
                </div>
              );
            })
          ) : (
            <div className="px-3 py-6 text-center text-xs text-muted-foreground">
              {t("dataTable.noFilterValues", {
                defaultValue: "No matching values",
              })}
            </div>
          )}
        </div>
      </PopoverContent>
    </Popover>
  );
}

function getEffectiveSort(
  controlledSort: boolean,
  sortState: DataTableSortState | null | undefined,
  sortKey: string | null,
  sortDir: SortDir,
): { key: string | null; dir: SortDir } {
  if (controlledSort) return { key: sortState?.key ?? null, dir: sortState?.dir ?? null };
  return { key: sortKey, dir: sortDir };
}

interface VirtualizationConfig {
  enabled: boolean;
  threshold: number;
  rowEstimate: number;
  overscan: number;
}

function resolveVirtualizationConfig(
  virtualizeRows: DataTableVirtualization,
  comfortable: boolean,
): VirtualizationConfig {
  const options = typeof virtualizeRows === "object" ? virtualizeRows : undefined;
  return {
    enabled: virtualizeRows !== false,
    threshold: options?.threshold ?? 300,
    rowEstimate: options?.estimateSize ?? (comfortable ? 44 : 37),
    overscan: options?.overscan ?? 12,
  };
}

function computeShouldVirtualize(
  config: VirtualizationConfig,
  showInitialSkeleton: boolean,
  hasError: boolean,
  isDataEmpty: boolean,
  hasEmptyState: boolean,
  rowCount: number,
): boolean {
  const tableBodyReady = !showInitialSkeleton && !hasError && !(isDataEmpty && hasEmptyState);
  return config.enabled && tableBodyReady && rowCount > config.threshold;
}

function resolveVirtualRowCount(shouldVirtualize: boolean, rowCount: number): number {
  return shouldVirtualize ? rowCount : 0;
}

interface VirtualRowWindow {
  rows: VirtualItem[];
  topPadding: number;
  bottomPadding: number;
}

function resolveVirtualRowWindow(
  shouldVirtualize: boolean,
  getVirtualItems: () => VirtualItem[],
  getTotalSize: () => number,
): VirtualRowWindow {
  if (!shouldVirtualize) return { rows: [], topPadding: 0, bottomPadding: 0 };
  const rows = getVirtualItems();
  if (rows.length === 0) return { rows, topPadding: 0, bottomPadding: 0 };
  const topPadding = rows[0]?.start ?? 0;
  const bottomPadding = Math.max(0, getTotalSize() - (rows.at(-1)?.end ?? 0));
  return { rows, topPadding, bottomPadding };
}

function pageSelection<T>(
  sortedData: T[],
  selectedKeys: Set<string> | undefined,
  getRowKey: (row: T) => string,
) {
  if (!selectedKeys?.size || !sortedData.length) return false;
  const selected = (row: T) => selectedKeys.has(getRowKey(row));
  if (sortedData.every(selected)) return true;
  return sortedData.some(selected) ? "indeterminate" : false;
}

function computeTableRenderState<T>(
  loading: boolean | undefined,
  sortedData: T[],
  visibleColumnCount: number,
  selectable: boolean | undefined,
): { showInitialSkeleton: boolean; colSpan: number } {
  return {
    showInitialSkeleton: !!loading && sortedData.length === 0,
    colSpan: visibleColumnCount + (selectable ? 1 : 0),
  };
}

function renderColumnSettingsMenu<T>(
  enabled: boolean,
  props: ColumnSettingsMenuProps<T>,
): React.ReactNode {
  return enabled ? <ColumnSettingsMenu {...props} /> : null;
}

function renderToolbarRow(toolbar: React.ReactNode, actions: React.ReactNode, columnSettingsMenu: React.ReactNode, end: React.ReactNode): React.ReactNode {
  if (!toolbar && !actions && !columnSettingsMenu && !end) return null;
  return (
    <div data-slot="table-toolbar" className="flex shrink-0 flex-wrap items-center gap-[8px] border-b border-border px-[12px] py-[12px] md:px-[16px]">
      <div className="flex min-w-0 grow basis-[min(100%,12rem,160px)] flex-wrap items-center gap-2 empty:hidden">{toolbar}</div>
      {(actions || columnSettingsMenu) && (
        <div className="ml-auto flex shrink-0 items-center gap-[4px] self-start">
          {actions}
          {columnSettingsMenu}
        </div>
      )}
      {end}
    </div>
  );
}

function renderFooterRow(
  pagination: TablePaginationProps | undefined,
  footer: React.ReactNode,
  comfortable: boolean,
): React.ReactNode {
  const showPagination = pagination && (pagination.total > 0 || pagination.page > 0);
  if (!footer && !showPagination) return null;
  return (
    <div data-slot="table-footer" className={cn("flex shrink-0 flex-wrap items-center gap-2 border-t border-border px-4 py-3 text-muted-foreground", comfortable ? "text-sm" : "text-xs")}>
      {showPagination ? <TablePagination {...pagination} /> : footer}
    </div>
  );
}

function nextSortState(
  currentKey: string | null,
  currentDir: SortDir,
  key: string,
): DataTableSortState | null {
  if (currentKey !== key) return { key, dir: "asc" };
  if (currentDir === "asc") return { key, dir: "desc" };
  return null;
}

function sortRows<T>(
  data: T[],
  columns: Column<T>[],
  sortKey: string,
  sortDir: Exclude<SortDir, null>,
): T[] {
  const column = columns.find((col) => col.key === sortKey);
  const norm = (v: unknown) =>
    typeof v === "string" || typeof v === "number" || typeof v === "boolean"
      ? String(v).toLowerCase()
      : "";
  return [...data].sort((a, b) => {
    const av = norm(column?.getSortValue ? column.getSortValue(a) : (a as Record<string, unknown>)[sortKey]);
    const bv = norm(column?.getSortValue ? column.getSortValue(b) : (b as Record<string, unknown>)[sortKey]);
    const cmp = av < bv ? -1 : av > bv ? 1 : 0;
    return sortDir === "asc" ? cmp : -cmp;
  });
}

function getAriaSortValue(
  isActive: boolean,
  dir: SortDir,
  isSortable: boolean,
): React.AriaAttributes["aria-sort"] {
  if (isActive) return dir === "asc" ? "ascending" : "descending";
  return isSortable ? "none" : undefined;
}

function renderSortIcon(isActive: boolean, dir: SortDir, className: string): React.ReactNode {
  if (isActive && dir === "asc") return <ChevronUp className={className} />;
  if (isActive && dir === "desc") return <ChevronDown className={className} />;
  return <ChevronsUpDown className={className} />;
}

function renderColumnFilterMenu<T>(
  col: Column<T>,
  tableId: string | undefined,
  selectedFilterValues: string[],
  onColumnFilterChange: ((key: string, values: string[]) => void) | undefined,
  onColumnFilterOpenChange: ((key: string, open: boolean) => void) | undefined,
): React.ReactNode {
  if (!onColumnFilterChange || col.key === "actions" || !col.label || col.filterable === false) {
    return null;
  }
  if (
    !col.filterMenu &&
    (!col.filterOptions || (col.filterOptions.length === 0 && selectedFilterValues.length === 0))
  ) {
    return null;
  }
  return (
    <ColumnFilterMenu
      tableId={tableId}
      columnKey={col.key}
      label={col.label}
      options={col.filterOptions ?? []}
      selectedValues={selectedFilterValues}
      onChange={onColumnFilterChange}
      onOpenChange={onColumnFilterOpenChange}
      custom={col.filterMenu}
    />
  );
}

interface DataTableHeaderCellProps<T> {
  col: Column<T>;
  serverPaginated: boolean;
  controlledSort: boolean;
  effectiveSortKey: string | null;
  effectiveSortDir: SortDir;
  comfortable: boolean;
  tableId?: string;
  onSort: (key: string) => void;
  columnFilters?: Record<string, string[]>;
  onColumnFilterChange?: (key: string, values: string[]) => void;
  onColumnFilterOpenChange?: (key: string, open: boolean) => void;
  layout?: TableColumnVisibilityEntry;
  pinnedKey?: string;
}

function columnLayoutStyle<T>(col: Column<T>, layout: TableColumnVisibilityEntry | undefined, pinnedKey?: string): React.CSSProperties {
  const width = layout?.widths?.[col.key];
  if (pinnedKey === col.key) {
    const pinnedWidth = "var(--table-pinned-width)";
    return { position: "sticky", left: 0, width: pinnedWidth, minWidth: pinnedWidth, maxWidth: pinnedWidth };
  }
  return width ? { width, minWidth: width, maxWidth: width } : {};
}

function revealTableControl(viewport: HTMLElement, target: Element | null) {
  if (!(target instanceof HTMLElement)) return;
  if (!target.matches(":focus-visible") || target.closest("[data-table-scroll-viewport]") !== viewport) return;
  const cell = target.closest<HTMLTableCellElement>("td, th");
  if (!cell && target.tagName !== "TR") return;
  target.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  if (cell?.tagName !== "TH" && viewport.scrollTop > 0) {
    const header = target.closest("table")?.tHead;
    if (header) viewport.scrollTop -= Math.max(0, header.getBoundingClientRect().bottom + 4 - target.getBoundingClientRect().top);
  }
  if (!cell) {
    viewport.scrollLeft = 0;
    return;
  }
  const pinned = cell.parentElement?.querySelector<HTMLTableCellElement>(":scope > [data-pinned]");
  const previous = cell.previousElementSibling;
  if (target.hasAttribute("data-row-action") && previous?.hasAttribute("data-selection")) {
    const span = target.getBoundingClientRect().right - previous.getBoundingClientRect().left;
    if (span <= viewport.clientWidth) viewport.scrollLeft = 0;
  }
  const covered = pinned && pinned.cellIndex < cell.cellIndex ? pinned.getBoundingClientRect().width : 0;
  revealHorizontally(viewport, target, covered, 4);
}

function DataTableHeaderCell<T>({
  col,
  serverPaginated,
  controlledSort,
  effectiveSortKey,
  effectiveSortDir,
  comfortable,
  tableId,
  onSort,
  columnFilters,
  onColumnFilterChange,
  onColumnFilterOpenChange,
  layout,
  pinnedKey,
}: Readonly<DataTableHeaderCellProps<T>>) {
  const { t } = useTranslation();
  const isSortable =
    (col.sortable ?? true) && col.key !== "actions" && !!col.label && (!serverPaginated || controlledSort);
  const isActive = isSortable && effectiveSortKey === col.key;
  const sortIconClassName = cn("size-3 shrink-0", isActive ? "text-primary" : "text-muted-foreground");
  const sortIcon = renderSortIcon(isActive, effectiveSortDir, sortIconClassName);
  const ariaSort = getAriaSortValue(isActive, effectiveSortDir, isSortable);
  const selectedFilterValues = columnFilters?.[col.key] ?? [];
  const limitedWidth = pinnedKey === col.key || layout?.widths?.[col.key] !== undefined;

  return (
    <DataGridTableHead
      scope="col"
      aria-sort={ariaSort}
      data-column-key={col.key}
      data-pinned={pinnedKey === col.key || undefined}
      data-column-managed={isColumnManagedInSettings(col) ? "true" : "false"}
      className={cn(
        "text-left font-medium text-muted-foreground whitespace-nowrap select-none pointer-coarse:py-0.5",
        comfortable ? "px-4 py-2.5 text-xs" : "px-3 py-2 text-xs",
        pinnedKey === col.key && "z-30 bg-background",
        col.className
      )}
      style={{ width: col.width, ...columnLayoutStyle(col, layout, pinnedKey) }}
    >
      <div className={cn("group/header min-w-0 items-center gap-1.5",
        limitedWidth ? "flex w-full flex-wrap" : "inline-flex")}>
        {isSortable ? (
          <Hint content={t("dataTable.sortBy", { col: col.label, defaultValue: `Sort by ${col.label}` })}>
            <Button
              type="button"
              variant="ghost"
              size="xs"
              onClick={() => onSort(col.key)}
              data-column-sort-trigger="true"
              data-column-sort-table-id={tableId}
              data-column-sort-key={col.key}
              className="min-w-0 max-w-full justify-start gap-1 rounded-sm border-0 px-0 py-0 text-xs font-medium text-muted-foreground hover:text-foreground"
            >
              <span className="truncate">{col.label}</span>
              {sortIcon}
            </Button>
          </Hint>
        ) : (
          <span className="inline-flex min-w-0 items-center gap-1">
            <span className="truncate">{col.label}</span>
          </span>
        )}
        {renderColumnFilterMenu(col, tableId, selectedFilterValues, onColumnFilterChange, onColumnFilterOpenChange)}
      </div>
    </DataGridTableHead>
  );
}

interface DataTableRowProps<T> {
  row: T;
  virtualRow?: VirtualItem;
  visibleColumns: Column<T>[];
  getRowKey: (row: T) => string;
  selectedRow?: T | null;
  selectedKeys?: Set<string>;
  onRowClick?: (row: T, element: HTMLTableRowElement) => void;
  isRowClickable?: (row: T) => boolean;
  rowIntentHandlers?: (row: T) => RowIntentHandlers;
  getSelectionLabel?: (row: T) => string;
  comfortable: boolean;
  onToggleRow: (key: string) => void;
  layout?: TableColumnVisibilityEntry;
  pinnedKey?: string;
}

const selectionCell = "relative size-[40px] min-w-[40px] p-0 max-md:min-w-[44px] max-md:h-[44px] pointer-coarse:size-[44px] pointer-coarse:min-w-[44px]";
const selectionTarget = "absolute inset-0 size-full rounded-none";

function DataTableRow<T>({
  row,
  virtualRow,
  visibleColumns,
  getRowKey,
  selectedRow,
  selectedKeys,
  onRowClick,
  isRowClickable,
  rowIntentHandlers,
  getSelectionLabel,
  comfortable,
  onToggleRow,
  layout,
  pinnedKey,
}: Readonly<DataTableRowProps<T>>) {
  const { t } = useTranslation();
  const key = getRowKey(row);
  const isSelected = selectedRow && getRowKey(selectedRow) === key;
  const isChecked = selectedKeys?.has(key);
  const rowEnabled = !isRowClickable || isRowClickable(row);
  const rowCanClick = rowEnabled && !!onRowClick;
  return (
    <DataGridTableRow
      key={key}
      data-index={virtualRow?.index}
      onClick={(event) => {
        if (!rowEnabled || event.defaultPrevented || shouldIgnoreRowActivation(event.target, event.currentTarget)) return;
        if (onRowClick) return onRowClick(row, event.currentTarget);
        // Extend the cell control's hit area without adding a second Tab stop.
        const action = event.currentTarget.querySelector<HTMLElement>("button[data-row-action], a[data-row-action]");
        if (!action || action.matches(":disabled, [aria-disabled=true]")) return;
        action.focus({ preventScroll: true });
        action.click();
      }}
      {...rowIntentHandlers?.(row)}
      {...(rowCanClick
        ? {
            role: "button",
            tabIndex: 0,
            onKeyDown: (e: React.KeyboardEvent<HTMLTableRowElement>) => {
              if (shouldIgnoreRowActivation(e.target, e.currentTarget)) return;
              if (e.key === "Enter" || e.key === " ") {
                e.preventDefault();
                onRowClick?.(row, e.currentTarget);
              }
            },
          }
        : {})}
      className={cn(
        "border-b border-border/10 transition-colors duration-150 group outline-none",
        rowEnabled && "has-[[data-row-action]]:cursor-pointer",
        rowCanClick && "cursor-pointer focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset",
        isSelected || isChecked
          ? "bg-primary/6"
          : "hover:bg-accent/20"
      )}
    >
      {getSelectionLabel && (
        <DataGridTableCell data-selection="" className={selectionCell}>
          <Checkbox
            className={selectionTarget}
            checked={isChecked ?? false}
            onCheckedChange={() => onToggleRow(key)}
            value={key}
            aria-label={t("selectRow", { key: getSelectionLabel(row) })}
          />
        </DataGridTableCell>
      )}
      {visibleColumns.map(col => (
        <DataGridTableCell key={col.key} data-pinned={pinnedKey === col.key || undefined} style={columnLayoutStyle(col, layout, pinnedKey)} className={cn("whitespace-nowrap text-sm", comfortable ? "px-4 py-3" : "px-3 py-2.5", (pinnedKey === col.key || layout?.widths?.[col.key]) && "overflow-hidden text-ellipsis", pinnedKey === col.key && "z-10 bg-background", col.className)}>
          {col.render ? col.render(row) : renderCellValue((row as Record<string, unknown>)[col.key])}
        </DataGridTableCell>
      ))}
    </DataGridTableRow>
  );
}

interface DataTableBodyProps<T> {
  showInitialSkeleton: boolean;
  errorDescription?: string;
  data: T[];
  emptyState?: React.ReactNode;
  colSpan: number;
  shouldVirtualize: boolean;
  topPadding: number;
  bottomPadding: number;
  virtualRows: VirtualItem[];
  sortedData: T[];
  onRetry?: () => void | Promise<unknown>;
  visibleColumns: Column<T>[];
  getRowKey: (row: T) => string;
  selectedRow?: T | null;
  selectedKeys?: Set<string>;
  onRowClick?: (row: T, element: HTMLTableRowElement) => void;
  isRowClickable?: (row: T) => boolean;
  rowIntentHandlers?: (row: T) => RowIntentHandlers;
  getSelectionLabel?: (row: T) => string;
  comfortable: boolean;
  onToggleRow: (key: string) => void;
  layout?: TableColumnVisibilityEntry;
  pinnedKey?: string;
}

function DataTableBody<T>({
  showInitialSkeleton,
  errorDescription,
  data,
  emptyState,
  colSpan,
  shouldVirtualize,
  topPadding,
  bottomPadding,
  virtualRows,
  sortedData,
  onRetry,
  visibleColumns,
  getRowKey,
  selectedRow,
  selectedKeys,
  onRowClick,
  isRowClickable,
  rowIntentHandlers,
  getSelectionLabel,
  comfortable,
  onToggleRow,
  layout,
  pinnedKey,
}: Readonly<DataTableBodyProps<T>>) {
  const { t } = useTranslation();

  const renderRow = (row: T, virtualRow?: VirtualItem) => (
    <DataTableRow
      key={getRowKey(row)}
      row={row}
      virtualRow={virtualRow}
      visibleColumns={visibleColumns}
      getRowKey={getRowKey}
      selectedRow={selectedRow}
      selectedKeys={selectedKeys}
      onRowClick={onRowClick}
      isRowClickable={isRowClickable}
      rowIntentHandlers={rowIntentHandlers}
      getSelectionLabel={getSelectionLabel}
      comfortable={comfortable}
      onToggleRow={onToggleRow}
      layout={layout}
      pinnedKey={pinnedKey}
    />
  );

  if (showInitialSkeleton) {
    return (
      <DataGridTableBody>
        <DataGridTableRow data-slot="table-loading-row">
          <DataGridTableCell colSpan={colSpan} className="p-0">
            <div className="sticky left-0 w-[100cqw] max-w-full">
              <PageState kind="loading" title={t("dataTable.loading")} />
            </div>
          </DataGridTableCell>
        </DataGridTableRow>
        {[0, 1, 2, 3, 4].map(i => (
          <DataGridTableRow key={`skeleton-${i}`} data-slot="table-skeleton-row" aria-hidden="true" className="border-b border-border/10">
            <DataGridTableCell colSpan={colSpan} className="px-3 py-2">
              <Skeleton className="h-4 w-full bg-border/70" />
            </DataGridTableCell>
          </DataGridTableRow>
        ))}
      </DataGridTableBody>
    );
  }

  if (errorDescription !== undefined) {
    return (
      <DataGridTableBody>
        <DataGridTableRow data-slot="table-error-row">
          <DataGridTableCell colSpan={colSpan} className="p-0">
            <div className="sticky left-0 w-[100cqw] max-w-full">
              <PageState kind="error" title={errorDescription}
                action={onRetry && <Button size="sm" variant="outline" onClick={onRetry}>{t("retry")}</Button>} />
            </div>
          </DataGridTableCell>
        </DataGridTableRow>
      </DataGridTableBody>
    );
  }

  if (data.length === 0 && emptyState) {
    return (
      <DataGridTableBody>
        <DataGridTableRow>
          <DataGridTableCell colSpan={colSpan} className="p-0"><div className="sticky left-0 w-[100cqw] max-w-full">{emptyState}</div></DataGridTableCell>
        </DataGridTableRow>
      </DataGridTableBody>
    );
  }

  if (shouldVirtualize) {
    return (
      <DataGridTableBody>
        <DataGridTableVirtualSpacer height={topPadding} colSpan={colSpan} />
        {virtualRows.map((virtualRow) => {
          const row = sortedData[virtualRow.index];
          return row ? renderRow(row, virtualRow) : null;
        })}
        <DataGridTableVirtualSpacer height={bottomPadding} colSpan={colSpan} />
      </DataGridTableBody>
    );
  }

  return <DataGridTableBody>{sortedData.map((row) => renderRow(row))}</DataGridTableBody>;
}

function DataTable<T>({ columns, data, onRowClick, isRowClickable, rowIntentHandlers, selectedRow, getRowKey, toolbar, toolbarActions, toolbarEnd, emptyState, className, rowViewport, getSelectionLabel, selectedKeys, onSelectionChange, footer, loading, error, errorDescription, onRetry, density = "compact", virtualizeRows = true, onRenderedRowsChange, sortState, onSortChange, columnFilters, onColumnFilterChange, onColumnFilterOpenChange, pagination, tableId, nonHideableKeys, scrollLabel }: Readonly<DataTableProps<T>>) {
  assertUniqueColumnKeys(columns, tableId);
  const selectable = !!getSelectionLabel;

  const { t } = useTranslation();
  const failed = Boolean(error);
  const failure = failed
    ? errorDescription ?? t(error instanceof ApiError && error.status === 403 ? "accessDenied.body" : "dataTable.errorDescription")
    : undefined;
  const [sortKey, setSortKey] = useState<string | null>(null);
  const [sortDir, setSortDir] = useState<SortDir>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const retryRequested = useRef(false);
  const [horizontalOverflow, setHorizontalOverflow] = useState(false);
  const comfortable = density === "comfortable";

  // Per-user column visibility. The hook is always called (Rules of Hooks) but
  // stays inert unless `tableId` is provided; only the button is gated on it.
  const columnVisibility = useTableColumnVisibility(tableId ?? "");
  const columnVisibilityEnabled = !!tableId;
  const rawHiddenColumns = columnVisibility.hiddenColumns;
  const nonHideableSet = useMemo(() => {
    const keys = nonHideableKeys ?? [...DEFAULT_NON_HIDEABLE_KEYS, columns[0]?.key].filter(
      (key): key is string => typeof key === "string",
    );
    return new Set(keys);
  }, [columns, nonHideableKeys]);
  assertColumnSettingsContract(columns, nonHideableSet, tableId);
  assertUniqueManagedColumnLabels(columns, tableId);
  assertKnownHiddenColumnKeys(columns, rawHiddenColumns, nonHideableSet, tableId);
  const hiddenColumns = useMemo(
    () => sanitizeHiddenColumns(columns, rawHiddenColumns, nonHideableSet),
    [columns, nonHideableSet, rawHiddenColumns],
  );
  const activeFilterKeys = useMemo(
    () =>
      new Set(
        Object.entries(columnFilters ?? {}).flatMap(([key, values]) =>
          values.length > 0 ? [key] : [],
        ),
      ),
    [columnFilters],
  );

  // When pagination is active, client-side sort is suppressed (sorting would
  // only reorder the current page, not the full dataset). Callers that already
  // sort a full data set can pass controlled sorting and still render paged data.
  const serverPaginated = !!pagination;
  const controlledSort = !!onSortChange;
  const effectiveSort = getEffectiveSort(controlledSort, sortState, sortKey, sortDir);
  const effectiveSortKey = effectiveSort.key;
  const effectiveSortDir = effectiveSort.dir;

  const orderedColumns = useMemo(() => {
    const savedOrder = columnVisibility.layout?.order ?? [];
    const managed = settingsColumns(columns);
    const byKey = new Map(managed.map((column) => [column.key, column]));
    const ordered = savedOrder.flatMap((key) => {
      const column = byKey.get(key);
      if (!column || !isColumnManagedInSettings(column)) return [];
      byKey.delete(key);
      return [column];
    });
    ordered.push(...managed.filter((column) => byKey.has(column.key)));
    let index = 0;
    return columns.map((column) => isColumnManagedInSettings(column) ? ordered[index++] ?? column : column);
  }, [columns, columnVisibility.layout?.order]);

  const visibleColumns = useMemo(
    () => {
      const visible = columnVisibilityEnabled
        ? orderedColumns.filter(
            (col) =>
              nonHideableSet.has(col.key) ||
              activeFilterKeys.has(col.key) ||
              effectiveSortKey === col.key ||
              !hiddenColumns.has(col.key),
          )
        : columns;
      const pinned = visible.find((column) => column.key === columnVisibility.layout?.pinned?.[0] && isColumnManagedInSettings(column));
      return pinned ? [pinned, ...visible.filter((column) => column !== pinned)] : visible;
    },
    [
      activeFilterKeys,
      columnVisibilityEnabled,
      columns,
      effectiveSortKey,
      hiddenColumns,
      nonHideableSet,
      orderedColumns,
      columnVisibility.layout?.pinned,
    ],
  );
  const pinnedKey = visibleColumns[0]?.key === columnVisibility.layout?.pinned?.[0]
    ? visibleColumns[0]?.key
    : undefined;
  const visibleColumnSignature = useMemo(
    () => visibleColumns.map((column) => column.key).join("\u0000"),
    [visibleColumns],
  );

  useEffect(() => {
    const viewport = scrollRef.current;
    if (!viewport) return;
    const toolbar = viewport.previousElementSibling;
    const observer = new ResizeObserver(entries => {
      setHorizontalOverflow(viewport.scrollWidth > viewport.clientWidth);
      if (entries.some(entry => entry.target === toolbar)) {
        revealTableControl(viewport, document.activeElement);
      }
    });
    observer.observe(viewport);
    if (toolbar) observer.observe(toolbar);
    const table = viewport.querySelector("table");
    if (table) observer.observe(table);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (scrollRef.current) scrollRef.current.scrollLeft = 0;
  }, [tableId, visibleColumnSignature]);

  const cycleSort = (key: string) => {
    if (serverPaginated && !controlledSort) return;
    const next = nextSortState(effectiveSortKey, effectiveSortDir, key);
    if (controlledSort) onSortChange(next);
    else {
      setSortKey(next?.key ?? null);
      setSortDir(next?.dir ?? null);
    }
  };

  const sortedData = useMemo(() => {
    if (failed) return [];
    if (serverPaginated || controlledSort || !effectiveSortKey || !effectiveSortDir) return data;
    return sortRows(data, columns, effectiveSortKey, effectiveSortDir);
  }, [columns, controlledSort, data, effectiveSortDir, effectiveSortKey, failed, serverPaginated]);

  const selection = pageSelection(sortedData, selectedKeys, getRowKey);
  const { showInitialSkeleton, colSpan } = computeTableRenderState(
    loading && !failed,
    sortedData,
    visibleColumns.length,
    selectable,
  );

  const virtualization = resolveVirtualizationConfig(virtualizeRows, comfortable);
  const shouldVirtualize = computeShouldVirtualize(
    virtualization,
    showInitialSkeleton,
    failed,
    data.length === 0,
    !!emptyState,
    sortedData.length,
  );
  const getVirtualRowKey = useCallback(
    (index: number) => {
      const row = sortedData[index];
      return row ? getRowKey(row) : `missing:${index}`;
    },
    [getRowKey, sortedData],
  );

  // eslint-disable-next-line react-hooks/incompatible-library -- TanStack Virtual owns imperative scroll measurements outside React's memo model.
  const rowVirtualizer = useVirtualizer({
    count: resolveVirtualRowCount(shouldVirtualize, sortedData.length),
    getScrollElement: () => scrollRef.current,
    estimateSize: () => virtualization.rowEstimate,
    getItemKey: getVirtualRowKey,
    overscan: virtualization.overscan,
  });
  const { rows: virtualRows, topPadding, bottomPadding } = resolveVirtualRowWindow(
    shouldVirtualize,
    () => rowVirtualizer.getVirtualItems(),
    () => rowVirtualizer.getTotalSize(),
  );
  const renderedRows = useMemo(
    () => shouldVirtualize ? virtualRows.map((row) => sortedData[row.index]).filter((row) => row !== undefined) : sortedData,
    [shouldVirtualize, sortedData, virtualRows],
  );
  useEffect(() => {
    onRenderedRowsChange?.(renderedRows);
  }, [onRenderedRowsChange, renderedRows]);

  const toggleAll = () => {
    if (!onSelectionChange) return;
    const next = new Set(pagination ? selectedKeys : undefined);
    for (const row of sortedData) {
      if (selection === true) next.delete(getRowKey(row));
      else next.add(getRowKey(row));
    }
    onSelectionChange(next);
  };

  const handleRetry = useCallback(() => {
    retryRequested.current = true;
    return onRetry?.();
  }, [onRetry]);

  const focusTableStart = useCallback(() => {
    const viewport = scrollRef.current;
    if (!viewport) return;
    viewport.scrollLeft = 0;
    viewport.scrollTop = 0;
    viewport.focus({ preventScroll: true });
    viewport.scrollIntoView?.({ block: "start", inline: "nearest" });
  }, []);

  // A successful retry removes the focused button. Return focus to the table
  // unless the consumer already moved it somewhere meaningful (e.g. a detail
  // heading); never override the screen's own recovery focus.
  useEffect(() => {
    if (!retryRequested.current || failed || loading) return;
    retryRequested.current = false;
    if (document.activeElement !== document.body) return;
    focusTableStart();
  }, [failed, focusTableStart, loading]);

  const toggleRow = (key: string) => {
    if (!onSelectionChange || !selectedKeys) return;
    const next = new Set(selectedKeys);
    if (next.has(key)) next.delete(key); else next.add(key);
    onSelectionChange(next);
  };

  const columnSettingsMenu = renderColumnSettingsMenu(columnVisibilityEnabled, {
    tableId,
    columns: orderedColumns,
    hiddenColumns,
    activeFilterKeys,
    activeSortKey: effectiveSortKey,
    nonHideableKeys: nonHideableSet,
    onChange: columnVisibility.setHidden,
    onReset: columnVisibility.hasOverride ? columnVisibility.reset : undefined,
    layout: columnVisibility.layout,
    onLayoutChange: columnVisibility.setLayout,
  });

  return (
    <SurfaceCard
      className={cn("flex min-w-0 flex-col overflow-hidden", rowViewport === "fill" && "min-h-min flex-1", className)}
      data-table-id={tableId}
    >
      {renderToolbarRow(toolbar, toolbarActions, columnSettingsMenu, toolbarEnd)}
      <div
        ref={scrollRef}
        data-table-scroll-viewport="true"
        role={horizontalOverflow ? (scrollLabel ? "region" : "group") : undefined}
        aria-label={horizontalOverflow ? scrollLabel ?? t("dataTable.horizontalScroll") : undefined}
        tabIndex={horizontalOverflow ? 0 : -1}
        onFocusCapture={event => revealTableControl(event.currentTarget, event.target)}
        className={cn(
          "min-w-0 overflow-auto stable-scrollbar-gutter flex-1 [container-type:inline-size] [&_:focus-visible]:scroll-my-[4px] focus-visible:outline focus-visible:outline-2 focus-visible:outline-ring focus-visible:-outline-offset-2",
          rowViewport === "bounded" && "max-h-[max(10rem,60dvh)]",
          rowViewport === "fill" && "min-h-40 basis-0",
        )}
      >
        <DataGridTable
          aria-busy={loading && !failed ? "true" : undefined}
          className={cn("w-full text-sm", selectable && "[--table-selection-width:44px]")}
          style={pinnedKey ? {
            "--table-pinned-width": `min(${columnVisibility.layout?.widths?.[pinnedKey] ?? 180}px, 65cqw)`,
          } as React.CSSProperties : undefined}
        >
          <DataGridTableHeader className="table-header-surface sticky top-0 z-20">
            <DataGridTableRow className="border-b border-border/40">
              {selectable && (
                <DataGridTableHead scope="col" className={selectionCell}>
                  <Checkbox
                    className={selectionTarget}
                    checked={selection}
                    disabled={failed || sortedData.length === 0}
                    onCheckedChange={toggleAll}
                    aria-label={t(pagination && pagination.total > pagination.pageSize ? "dataTable.selectPage" : "selectAll")}
                  />
                </DataGridTableHead>
              )}
              {visibleColumns.map((col) => (
                <DataTableHeaderCell
                  key={col.key}
                  col={col}
                  serverPaginated={serverPaginated}
                  controlledSort={controlledSort}
                  effectiveSortKey={effectiveSortKey}
                  effectiveSortDir={effectiveSortDir}
                  comfortable={comfortable}
                  tableId={tableId}
                  onSort={cycleSort}
                  columnFilters={columnFilters}
                  onColumnFilterChange={onColumnFilterChange}
                  onColumnFilterOpenChange={onColumnFilterOpenChange}
                  layout={columnVisibility.layout}
                  pinnedKey={pinnedKey}
                />
              ))}
            </DataGridTableRow>
          </DataGridTableHeader>
          <DataTableBody
            showInitialSkeleton={showInitialSkeleton}
            errorDescription={failure}
            data={data}
            emptyState={emptyState}
            colSpan={colSpan}
            shouldVirtualize={shouldVirtualize}
            topPadding={topPadding}
            bottomPadding={bottomPadding}
            virtualRows={virtualRows}
            sortedData={sortedData}
            onRetry={onRetry ? handleRetry : undefined}
            visibleColumns={visibleColumns}
            getRowKey={getRowKey}
            selectedRow={selectedRow}
            selectedKeys={selectedKeys}
            onRowClick={onRowClick}
            isRowClickable={isRowClickable}
            rowIntentHandlers={rowIntentHandlers}
            getSelectionLabel={getSelectionLabel}
            comfortable={comfortable}
            onToggleRow={toggleRow}
            layout={columnVisibility.layout}
            pinnedKey={pinnedKey}
          />
        </DataGridTable>
      </div>
      {!failed && !showInitialSkeleton && renderFooterRow(pagination && { ...pagination, focusResults: focusTableStart }, footer, comfortable)}
    </SurfaceCard>
  );
}

export default DataTable;
