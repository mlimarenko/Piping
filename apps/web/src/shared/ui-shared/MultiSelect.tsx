import { useRef, useState } from "react";
import { Check, ChevronsUpDown, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { cn } from "@/shared/lib/utils";
import { Badge } from "@/shared/ui-primitives/badge";
import { Button } from "@/shared/ui-primitives/button";
import { CommandGroup, CommandItem } from "@/shared/ui-primitives/command";
import {
  CommandPickerContent,
  CommandPickerInline,
} from "@/shared/ui-shared/CommandPicker";
import type { EntityOption } from "@/shared/ui-shared/EntitySelect";
import EntityOptionLabel from "@/shared/ui-shared/EntityOptionLabel";

export interface MultiSelectProps<TId extends string = string> {
  items: EntityOption<TId>[];
  /** Currently selected ids (NOT labels). */
  value: TId[];
  /** Receives the next full set of selected ids. */
  onValueChange: (ids: TId[]) => void;
  placeholder?: string;
  searchPlaceholder?: string;
  emptyText?: string;
  disabled?: boolean;
  /** Id of the trigger, for a field label that points at it. */
  id?: string;
  triggerClassName?: string;
  "aria-label"?: string;
  "aria-invalid"?: boolean;
  "aria-describedby"?: string;
  description?: string;
}

/**
 * A multi-value entity picker that binds option **ids** as the value — never the
 * display label. The same id-binding-by-construction guarantee as
 * {@link EntitySelect}: callers pass `{ id, label }` pairs and the component is
 * the single place that decides which ids are submitted. Selected ids render as
 * removable chips; the popover is a searchable, toggleable command list.
 */
function MultiSelect<TId extends string = string>({
  items,
  value,
  onValueChange,
  placeholder,
  searchPlaceholder,
  emptyText,
  disabled,
  id,
  triggerClassName,
  description,
  ...rest
}: MultiSelectProps<TId>) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const selected = new Set<TId>(value);

  const toggle = (id: TId) => {
    const next = new Set(selected);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    onValueChange([...next]);
  };

  const remove = (id: TId) => {
    triggerRef.current?.focus();
    onValueChange(value.filter((v) => v !== id));
  };

  const itemsById = new Map(items.map(item => [item.id, item]));
  // A partial or denied catalog read must not hide or discard saved membership.
  const selectedItems = value.map(id => itemsById.get(id) ?? { id, label: id });

  // Selected chips render BELOW the trigger, inside CommandPickerInline's
  // `trigger` slot (not as a sibling after it) so they stay inside
  // `data-picker-root`. The outside-pointerdown close handler only ignores
  // clicks inside that root — chips living outside it would close the panel
  // on every chip removal.
  const trigger = (
    <>
      <Button
        ref={triggerRef}
        type="button"
        variant="outline"
        role="combobox"
        id={id}
        aria-expanded={open}
        {...rest}
        disabled={disabled}
        className={cn(
          "flex w-full min-w-0 justify-between gap-[8px] px-[min(0.75rem,12px)] text-left font-normal",
          value.length === 0 && "text-muted-foreground",
          triggerClassName,
        )}
        onClick={() => setOpen((current) => !current)}
      >
        <span className="min-w-0 [overflow-wrap:anywhere]">
          {value.length === 0
            ? (placeholder ?? t("select"))
            : t("multiSelect.selectedCount", { count: value.length })}
        </span>
        <ChevronsUpDown aria-hidden className="size-[min(1rem,20px)] text-muted-foreground" />
      </Button>
      {selectedItems.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {selectedItems.map((item) => (
            <Badge key={item.id} variant="secondary" className="max-w-full gap-1 rounded-md pr-1 text-xs font-normal">
              <span className="min-w-0 max-w-[240px]"><EntityOptionLabel label={item.label} color={item.color} /></span>
              {!disabled && (
                <button
                  type="button"
                  onClick={() => remove(item.id)}
                  aria-label={`${t("remove")} ${item.label}`}
                  className="flex size-6 shrink-0 items-center justify-center rounded-sm hover:text-destructive active:bg-accent max-md:size-[44px] pointer-coarse:size-[44px]"
                >
                  <X className="h-3 w-3" />
                </button>
              )}
            </Badge>
          ))}
        </div>
      )}
    </>
  );

  return (
    <CommandPickerInline open={open} onOpenChange={setOpen} trigger={trigger}>
      <CommandPickerContent
        description={description}
        searchPlaceholder={searchPlaceholder ?? t("search")}
        emptyText={emptyText ?? t("noResults")}
        inputAutoFocus
      >
        <CommandGroup className="@container/options">
          {items.map((item) => {
            const isSelected = selected.has(item.id);
            return (
              <CommandItem
                key={item.id}
                value={[item.label, item.id, item.searchText].filter(Boolean).join(" ")}
                disabled={item.disabled}
                onSelect={() => toggle(item.id)}
                className="gap-[8px] px-[8px] text-sm"
              >
                <Check
                  className={cn(
                    "size-[min(1rem,20px)] shrink-0",
                    isSelected ? "opacity-100" : "opacity-0",
                  )}
                />
                <span className="inline-flex min-w-0 items-center gap-1.5">
                  {item.icon && (
                    <item.icon aria-hidden className="h-3 w-3 shrink-0 text-muted-foreground @max-[12rem]/options:hidden" />
                  )}
                  <EntityOptionLabel label={item.label} color={item.color} />
                </span>
              </CommandItem>
            );
          })}
        </CommandGroup>
      </CommandPickerContent>
    </CommandPickerInline>
  );
}

export default MultiSelect;
