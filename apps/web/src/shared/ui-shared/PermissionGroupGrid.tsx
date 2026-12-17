import { useId, type ReactNode } from "react";
import { Checkbox } from "@/shared/ui-primitives/checkbox";
import { cn } from "@/shared/lib/utils";
import { Hint } from "./Hint";

export interface PermissionGroupItem {
  value: string;
  label?: string;
  title?: string;
  /** Optional raw/technical token (e.g. the wire scope key `read`) shown as a
   *  small muted monospace suffix after the friendly `label`, so the picker
   *  reads plainly while still exposing the exact identifier a script/MCP
   *  config needs. */
  hint?: string;
  /** Optional human description, surfaced as the option's hover tooltip. Takes
   *  precedence over `title` for enabled items so callers can pass a rich
   *  "Label — what granting this permits" string without changing the label. */
  description?: string;
  disabled?: boolean;
  disabledReason?: string;
}

export interface PermissionGroup {
  key: string;
  title: string;
  /** Optional domain section this group belongs to (e.g. "Connections"). When
   *  any group carries a section, the grid renders section bands with a
   *  "select the whole section" checkbox; when none do, it stays a flat grid. */
  section?: string;
  items: PermissionGroupItem[];
}

interface PermissionGroupGridProps {
  groups: PermissionGroup[];
  selectedValues: ReadonlySet<string>;
  onToggleValue: (value: string) => void;
  /** Batch toggle for the section "select all" checkbox. When omitted, the grid
   *  falls back to calling `onToggleValue` per value that needs flipping. */
  onToggleValues?: (values: string[], selected: boolean) => void;
  renderHeaderActions?: (group: PermissionGroup) => ReactNode;
  emptyLabel: string;
  className?: string;
  groupClassName?: string;
  itemGridClassName?: string;
  itemLabelClassName?: string;
  monoItems?: boolean;
}

const PermissionGroupGrid = ({
  groups,
  selectedValues,
  onToggleValue,
  onToggleValues,
  renderHeaderActions,
  emptyLabel,
  className,
  groupClassName,
  itemGridClassName,
  itemLabelClassName,
  monoItems,
}: PermissionGroupGridProps) => {
  const idPrefix = useId();
  if (groups.length === 0) {
    return (
      <div className="rounded-lg border border-border/35 bg-background/25 p-6 text-center text-xs text-muted-foreground">
        {emptyLabel}
      </div>
    );
  }

  // Both consumers live inside ~768px dialogs, so the defaults are sized for
  // that CONTAINER: at most two group cards per row, and one full-width option
  // row per item. Viewport breakpoints wider than `sm` are deliberately not
  // used — a fixed-width dialog does not get wider on a bigger monitor, and
  // viewport-driven 3-column layouts inside it were exactly what truncated
  // labels down to unreadable stubs.
  const gridClass = className ?? "grid grid-cols-1 gap-2 sm:grid-cols-2";

  const renderGroupCard = (group: PermissionGroup) => {
    const selectedCount = group.items.filter((item) => selectedValues.has(item.value)).length;
    const groupId = `${idPrefix}-${encodeURIComponent(group.key)}`;
    const reason = group.items[0]?.disabledReason;
    const sharedReason = reason && group.items.every(item => item.disabled && item.disabledReason === reason);

    return (
      <div
        key={group.key}
        className={cn(
          "min-w-0 rounded-lg bg-muted/40 p-2 [overflow-wrap:anywhere]",
          groupClassName,
        )}
      >
        <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
          <p className="min-w-0 text-sm font-semibold text-foreground">
            {group.title}{" "}
            {!sharedReason && <span className="text-xs font-normal tabular-nums text-muted-foreground">{selectedCount}/{group.items.length}</span>}
          </p>
          {renderHeaderActions && (
            <div className="flex min-w-0 flex-wrap items-center gap-1 empty:hidden">{renderHeaderActions(group)}</div>
          )}
        </div>
        {sharedReason && <p id={groupId} className="mb-2 text-xs text-muted-foreground">{reason}</p>}
        <div className={cn("grid grid-cols-1 gap-1", itemGridClassName)}>
          {group.items.map((item) => {
            const checked = selectedValues.has(item.value);
            const disabled = item.disabled === true;
            const reasonId = sharedReason ? groupId : `${groupId}-${encodeURIComponent(item.value)}`;
            const hint = item.description ?? item.title;
            const control = (
              <label
                className={cn(
                  "flex min-h-7 items-center gap-[6px] rounded-md px-[6px] py-0.5 pointer-coarse:min-h-[44px]",
                  disabled ? "cursor-not-allowed text-muted-foreground" : "cursor-pointer hover:bg-accent active:bg-accent-active",
                  checked && !disabled && "bg-card font-medium",
                )}
              >
                <Checkbox
                  checked={checked}
                  disabled={disabled}
                  aria-describedby={disabled && item.disabledReason ? reasonId : undefined}
                  onCheckedChange={disabled ? undefined : () => onToggleValue(item.value)}
                  className="h-3.5 w-3.5 shrink-0"
                />
                <span
                  className={cn(
                    "flex min-w-0 flex-wrap items-baseline gap-x-1 text-xs",
                    monoItems && item.hint === undefined && "font-mono",
                    itemLabelClassName,
                  )}
                >
                  <span>{item.label ?? item.value}</span>
                  {item.hint && item.hint.toLowerCase() !== (item.label ?? item.value).toLowerCase() && (
                    <span className="font-mono text-xs lowercase text-muted-foreground">
                      {item.hint}
                    </span>
                  )}
                </span>
              </label>
            );
            return (
              <div key={item.value} className="min-w-0">
                {!disabled && hint ? <Hint content={hint}>{control}</Hint> : control}
                {disabled && item.disabledReason && !sharedReason && <p id={reasonId} className="px-1.5 text-xs text-muted-foreground">{item.disabledReason}</p>}
              </div>
            );
          })}
        </div>
      </div>
    );
  };

  // Flat grid when no group declares a section (backward compatible).
  if (!groups.some((group) => group.section !== undefined)) {
    return <div className={gridClass}>{groups.map(renderGroupCard)}</div>;
  }

  // Otherwise band the groups into domain sections (first-appearance order) with
  // a "select the whole section" checkbox.
  const sectionOrder: string[] = [];
  const bySection = new Map<string, PermissionGroup[]>();
  for (const group of groups) {
    const section = group.section ?? "";
    if (!bySection.has(section)) {
      bySection.set(section, []);
      sectionOrder.push(section);
    }
    bySection.get(section)!.push(group);
  }

  const applySection = (values: string[], selected: boolean) => {
    if (values.length === 0) return;
    if (onToggleValues) {
      onToggleValues(values, selected);
      return;
    }
    for (const value of values) {
      const has = selectedValues.has(value);
      if (selected !== has) onToggleValue(value);
    }
  };

  return (
    <div className="space-y-4">
      {sectionOrder.map((section) => {
        const sectionGroups = bySection.get(section)!;
        // Only enabled items participate in the section toggle.
        const toggleable = sectionGroups.flatMap((group) =>
          group.items.filter((item) => item.disabled !== true).map((item) => item.value),
        );
        const selectedInSection = toggleable.filter((value) => selectedValues.has(value)).length;
        const allSelected = toggleable.length > 0 && selectedInSection === toggleable.length;
        const partialState: boolean | "indeterminate" = selectedInSection > 0 ? "indeterminate" : false;
        const checkedState: boolean | "indeterminate" = allSelected ? true : partialState;

        return (
          <div key={section || "_"} className="space-y-2">
            {section && (
              <label className="flex cursor-pointer items-center gap-2 border-b border-border/25 pb-1.5 [overflow-wrap:anywhere] pointer-coarse:min-h-[44px]">
                <Checkbox
                  checked={checkedState}
                  disabled={toggleable.length === 0}
                  onCheckedChange={() => applySection(toggleable, !allSelected)}
                  className="h-3.5 w-3.5 shrink-0"
                />
                <span className="text-sm font-semibold">
                  {section}
                </span>
                <span className="text-xs tabular-nums text-muted-foreground">
                  {selectedInSection}/{toggleable.length}
                </span>
              </label>
            )}
            <div className={gridClass}>{sectionGroups.map(renderGroupCard)}</div>
          </div>
        );
      })}
    </div>
  );
};

export default PermissionGroupGrid;
