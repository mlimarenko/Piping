import { useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { Check, ChevronDown, X } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import { useDebouncedValue } from "@/shared/hooks/useDebouncedValue";
import {
  CommandGroup,
  CommandItem,
  CommandSeparator,
} from "@/shared/ui-primitives/command";
import { cn } from "@/shared/lib/utils";
import {
  CommandPickerContent,
  CommandPickerEmptyRow,
  CommandPickerInline,
} from "@/shared/ui-shared/CommandPicker";
import {
  entityIdFromPattern,
  getEntitySource,
  isAllPattern,
  patternForEntity,
  type EntityOption,
} from "@/features/user-settings/entitySources";

interface EntityTargetPickerProps {
  scope: string;
  /** Catalog resource type for the scope, e.g. `connection_target`, `user`, `config_context`. */
  resourceType: string;
  /** Current resource patterns for this scope: `["*"]` or `["connection_target:id", …]`. */
  value: string[];
  /** Emit the new pattern set. Empty selection collapses to `["*"]`. */
  onChange: (patterns: string[]) => void;
}

const SEARCH_LIMIT = 50;

/**
 * Multi-select picker that narrows a token scope to specific materialized
 * entities (by name, not raw UUID). Resource types with thousands of rows are
 * searched server-side; the rest are filtered locally. Selecting entities
 * emits `<prefix>:<id>` patterns; "All resources" emits `["*"]`.
 *
 * Resource types without an entity source (e.g. audit events) always apply to
 * all resources and render a static note instead of a picker.
 */
const EntityTargetPicker = ({ scope, resourceType, value, onChange }: EntityTargetPickerProps) => {
  const { t } = useTranslation();
  const source = getEntitySource(resourceType);
  const [open, setOpen] = useState(false);
  const [term, setTerm] = useState("");
  const debounced = useDebouncedValue(term);
  const trigger = useRef<HTMLButtonElement>(null);
  // id → name cache, populated as the user selects from search results so the
  // selected chips keep their names even after the search term changes. Kept in
  // state (not a ref) so chips re-render and we never read a ref during render.
  const [nameCache, setNameCache] = useState<Map<string, string>>(new Map());

  const prefix = source?.prefix ?? "";
  const all = isAllPattern(value);
  const selectedIds = useMemo(() => {
    if (!source || all) return [] as string[];
    return value
      .map((p) => entityIdFromPattern(prefix, p))
      .filter((id): id is string => id !== null);
  }, [value, prefix, source, all]);

  const search = source?.serverSearch ? debounced : "";
  const optionsQuery = useQuery({
    queryKey: ["entity-target", resourceType, search],
    queryFn: () => source!.search(search, SEARCH_LIMIT),
    enabled: open && !!source,
    staleTime: 30_000,
  });

  const options = useMemo<EntityOption[]>(() => {
    const data = optionsQuery.data ?? [];
    if (source?.serverSearch) return data;
    // Client-side filter for sources that load a bounded set.
    const needle = term.trim().toLowerCase();
    if (!needle) return data;
    return data.filter((o) =>
      [o.name, o.id].some((part) => part.toLowerCase().includes(needle)),
    );
  }, [optionsQuery.data, source, term]);

  const updateOpen = (next: boolean) => {
    setOpen(next);
    if (!next) setTerm("");
  };

  const emit = (ids: string[]) => {
    onChange(ids.length ? ids.map((id) => patternForEntity(prefix, id)) : ["*"]);
  };

  const toggleEntity = (opt: EntityOption) => {
    setNameCache((prev) => new Map(prev).set(opt.id, opt.name));
    const set = new Set(selectedIds);
    if (set.has(opt.id)) set.delete(opt.id);
    else set.add(opt.id);
    emit([...set]);
  };

  const selectAll = () => onChange(["*"]);
  const removeId = (id: string) => emit(selectedIds.filter((s) => s !== id));
  const nameFor = (id: string) => nameCache.get(id) ?? id;

  // Resource types without a backing entity list always apply to all resources.
  if (!source) {
    return (
      <p className="text-xs text-muted-foreground">
        {t("userSettings.targetAllResources")}
      </p>
    );
  }

  const label = all ? t("userSettings.targetAllResources")
    : t("userSettings.targetSelectedCount", { count: selectedIds.length });
  const controls = (
    <>
      <Button
        ref={trigger}
        type="button"
        variant="outline"
        role="combobox"
        aria-label={`${label}: ${scope}`}
        aria-expanded={open}
        onClick={() => updateOpen(!open)}
        className="h-auto w-full min-w-0 justify-between gap-1 whitespace-normal px-2 text-sm font-normal pointer-coarse:min-h-11"
      >
        <span className={cn("min-w-0 flex-1 text-left [overflow-wrap:anywhere]", all && "text-muted-foreground")}>
          {label}
        </span>
        <ChevronDown
          className={cn("size-4 shrink-0 text-muted-foreground transition-transform", open && "rotate-180")}
        />
      </Button>
      {!all && selectedIds.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1">
          {selectedIds.map((id) => (
            <span
              key={id}
              className="inline-flex max-w-full items-center gap-1 rounded-md bg-muted pl-1.5 text-xs text-foreground"
            >
              <span className="min-w-0 [overflow-wrap:anywhere]">{nameFor(id)}</span>
              <Button variant="ghost" size="icon-sm"
                type="button"
                onClick={() => { removeId(id); trigger.current?.focus(); }}
                className="shrink-0"
                aria-label={t("userSettings.removeTarget", { name: nameFor(id) })}
              >
                <X className="size-4" />
              </Button>
            </span>
          ))}
        </div>
      )}
    </>
  );
  return (
    <CommandPickerInline open={open} onOpenChange={updateOpen} trigger={controls}>
      <CommandPickerContent
        shouldFilter={false}
        inputAutoFocus
        listClassName="max-h-[220px]"
        searchValue={term}
        onSearchValueChange={setTerm}
        searchPlaceholder={t("userSettings.targetSearchPlaceholder")}
        emptyText={t("userSettings.targetNoObjects")}
        isLoading={optionsQuery.isPending || (source.serverSearch && term !== debounced)}
        loadingText={t("loading")}
      >
        {optionsQuery.isError ? (
          <CommandGroup>
            <p role="alert" className="px-2 py-1 text-sm">{t("userSettings.targetLoadFailed")}</p>
            <CommandItem value="__retry__" onSelect={() => void optionsQuery.refetch()}>{t("retry")}</CommandItem>
          </CommandGroup>
        ) : <>
          {!term && <>
            <CommandGroup>
              <CommandItem value="__all__" onSelect={selectAll}>
                <Check className={cn("mr-2 size-3.5 shrink-0", !all && "opacity-0")} />
                {t("userSettings.targetAllResources")}
              </CommandItem>
            </CommandGroup>
            <CommandSeparator />
          </>}
          {!term && !options.length && <CommandPickerEmptyRow>{t("userSettings.targetNoObjects")}</CommandPickerEmptyRow>}
          {options.length > 0 && <CommandGroup heading={term ? undefined : t("userSettings.targetSpecificObject")}>
            {options.map((opt) => (
              <CommandItem key={opt.id} value={`${opt.name} ${opt.id}`} onSelect={() => toggleEntity(opt)}>
                <Check className={cn("mr-2 size-3.5 shrink-0", !selectedIds.includes(opt.id) && "opacity-0")} />
                <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{opt.name}</span>
              </CommandItem>
            ))}
          </CommandGroup>}
        </>}
      </CommandPickerContent>
    </CommandPickerInline>
  );
};

export default EntityTargetPicker;
