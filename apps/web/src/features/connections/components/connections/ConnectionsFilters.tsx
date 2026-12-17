import { Hint } from "@/shared/ui-shared/Hint";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import SurfaceCard from "@/shared/ui-shared/SurfaceCard";
import SearchInput from "@/shared/ui-shared/SearchInput";
import FormField from "@/shared/ui-shared/FormField";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogTrigger, DialogFooter } from "@/shared/ui-primitives/dialog";
import { RadioGroup, RadioGroupItem } from "@/shared/ui-primitives/radio-group";
import {
  X,
  ChevronDown,
  ChevronUp,
  Bookmark,
  Globe2,
  Lock,
  Loader2,
  Save,
  Trash2,
} from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { ToggleMark } from "@/shared/ui-shared/TogglePill";
import { useTranslation } from "react-i18next";
import type { ConnectionTarget } from "@/shared/api/types";
import {
  cloneFilterState,
  deserializeFilterState,
  emptyFilterState,
  FILTER_KEYS,
  filterStateEquals,
  getFilterValues,
  type FilterKey,
  type FilterPresetVisibility,
  type FilterState,
  type SavedFilterPreset,
} from "./filters-utils";

interface Props {
  /** Closes the dialog without publishing the draft (Cancel / Escape / backdrop). */
  onClose: () => void;
  /** The full host list — options are derived from it so only real values appear. */
  hosts: ConnectionTarget[];
  /** Applied selection seeded into the draft on open and never edited directly. */
  selected: FilterState;
  /** Publishes the draft. The parent owns the applied selection and re-filters. */
  onChange: (next: FilterState) => void;
  privatePresets: SavedFilterPreset[];
  publicPresets: SavedFilterPreset[];
  presetsLoading?: boolean;
  /** Public saved filters failed to load; the known private list stays usable. */
  presetsError?: boolean;
  onRetryPresets?: () => void;
  savingPreset?: boolean;
  deletingPresetId?: string | null;
  onSavePreset: (name: string, visibility: FilterPresetVisibility, filters: FilterState) => void | Promise<void>;
  onApplyPreset: (preset: SavedFilterPreset) => void;
  onDeletePreset: (preset: SavedFilterPreset) => void | Promise<void>;
}

const OPTION_PAGE_SIZE = 50;

/** Builds the option set for each filter group from the loaded hosts. Any
 *  dimension with zero distinct non-empty values collapses to [] and the
 *  group renders empty — canonical behaviour: if the data never carries
 *  "platform", stop pretending the filter exists.  */
function collectOptions(hosts: ConnectionTarget[]): Record<FilterKey, string[]> {
  const sets = emptyFilterState();
  for (const h of hosts) {
    for (const key of FILTER_KEYS) {
      for (const value of getFilterValues(h, key)) {
        sets[key].add(value);
      }
    }
  }
  const out = {} as Record<FilterKey, string[]>;
  for (const key of FILTER_KEYS) {
    out[key] = Array.from(sets[key]).sort((a, b) => a.localeCompare(b));
  }
  return out;
}

const ConnectionsFilters = ({
  onClose,
  hosts,
  selected,
  onChange,
  privatePresets,
  publicPresets,
  presetsLoading = false,
  presetsError = false,
  onRetryPresets,
  savingPreset = false,
  deletingPresetId = null,
  onSavePreset,
  onApplyPreset,
  onDeletePreset,
}: Props) => {
  const { t } = useTranslation();
  const options = useMemo(() => collectOptions(hosts), [hosts]);
  // The dialog edits a draft copy; the applied selection only changes on Apply.
  // `selected` is the seed when the dialog mounts; a remount (open) reseeds it.
  const [draft, setDraft] = useState<FilterState>(() => cloneFilterState(selected));
  const [expanded, setExpanded] = useState<FilterKey | null>("status");
  const [fieldSearch, setFieldSearch] = useState("");
  const [optionPage, setOptionPage] = useState(0);
  const [selectedOnly, setSelectedOnly] = useState(false);
  const [searches, setSearches] = useState<Record<FilterKey, string>>({} as Record<FilterKey, string>);
  const [presetName, setPresetName] = useState("");
  const [presetVisibility, setPresetVisibility] = useState<FilterPresetVisibility>("private");
  const [presetSearch, setPresetSearch] = useState("");
  const [savedOpen, setSavedOpen] = useState(false);
  const [saveDialogOpen, setSaveDialogOpen] = useState(false);
  const [pendingPreset, setPendingPreset] = useState<SavedFilterPreset | null>(null);
  const [presetError, setPresetError] = useState<"save" | "delete" | null>(null);
  const presetNameInputId = useId();
  const presetVisibilityId = useId();
  const presetSaveHintId = useId();
  const optionRefs = useRef(new Map<string, HTMLButtonElement>());
  const groupRefs = useRef(new Map<FilterKey, HTMLButtonElement>());
  const pendingFocus = useRef<{ group: FilterKey; value?: string } | null>(null);

  useLayoutEffect(() => {
    const target = pendingFocus.current;
    if (!target) return;
    pendingFocus.current = null;
    const option = target.value ? optionRefs.current.get(target.value) : undefined;
    (option ?? groupRefs.current.get(target.group))?.focus();
  }, [draft]);

  const groups = FILTER_KEYS.map((key) => ({
    key,
    label: t(`connections.filtersPanel.${key}`),
    options: Array.from(new Set([...options[key], ...draft[key]])),
  }));

  const toggle = (key: FilterKey) => {
    setExpanded((prev) => prev === key ? null : key);
    setOptionPage(0);
    setSelectedOnly(false);
  };

  const toggleOption = (groupKey: FilterKey, option: string) => {
    setDraft((prev) => {
      const next = cloneFilterState(prev);
      const s = new Set(next[groupKey]);
      if (s.has(option)) s.delete(option);
      else s.add(option);
      next[groupKey] = s;
      return next;
    });
  };

  const clearGroup = (groupKey: FilterKey) => {
    setDraft((prev) => ({ ...cloneFilterState(prev), [groupKey]: new Set<string>() }));
  };

  const clearAll = () => {
    setDraft(emptyFilterState());
    setPendingPreset(null);
    setSelectedOnly(false);
  };

  const totalSelected = FILTER_KEYS.reduce((s, k) => s + draft[k].size, 0);
  const dirty = !filterStateEquals(draft, selected) || pendingPreset !== null;
  const apply = () => {
    if (pendingPreset && filterStateEquals(draft, deserializeFilterState(pendingPreset.filters))) {
      onApplyPreset(pendingPreset);
      setPendingPreset(null);
    } else {
      onChange(cloneFilterState(draft));
    }
    onClose();
  };
  const canSavePreset = totalSelected > 0 && presetName.trim().length > 0 && !savingPreset;
  const normalizedPresetSearch = presetSearch.trim().toLowerCase();
  const totalPresetCount = privatePresets.length + publicPresets.length;
  const filteredPrivatePresets = normalizedPresetSearch
    ? privatePresets.filter((preset) => preset.name.toLowerCase().includes(normalizedPresetSearch))
    : privatePresets;
  const filteredPublicPresets = normalizedPresetSearch
    ? publicPresets.filter((preset) => preset.name.toLowerCase().includes(normalizedPresetSearch))
    : publicPresets;
  const visiblePresetCount = filteredPrivatePresets.length + filteredPublicPresets.length;

  const getFilteredOptions = (group: { key: FilterKey; options: string[] }) => {
    const q = (searches[group.key] ?? "").toLowerCase();
    return group.options.filter((o) => (!selectedOnly || draft[group.key].has(o)) &&
      (!q || formatFilterOption(group.key, o).toLowerCase().includes(q) || o.toLowerCase().includes(q)));
  };

  const formatFilterOption = (key: FilterKey, value: string) => {
    switch (key) {
      case "status":
        return t(`statuses.${value}`, value);
      case "targetKind":
        return t(`connections.filtersPanel.targetKinds.${value}`, value);
      case "ipFamily":
        return t(`connections.filtersPanel.ipFamilies.${value}`, value);
      case "addressState":
        return t(`connections.filtersPanel.addressStates.${value}`, value);
      case "addressBinding":
        return t(`connections.filtersPanel.addressBindings.${value}`, value);
      default:
        return value;
    }
  };

  const handleSavePreset = async () => {
    if (!canSavePreset) return;
    setPresetError(null);
    try {
      await onSavePreset(presetName, presetVisibility, cloneFilterState(draft));
      setPresetName("");
      setSaveDialogOpen(false);
    } catch {
      setPresetError("save");
    }
  };

  const renderPresetList = (
    presets: SavedFilterPreset[],
    visibility: FilterPresetVisibility,
  ) => {
    const VisibilityIcon = visibility === "public" ? Globe2 : Lock;
    if (presets.length === 0) {
      return null;
    }
    return (
      <div className="space-y-1">
        <div className="flex items-center gap-1.5 px-1 text-xs font-medium text-muted-foreground">
          <VisibilityIcon className="h-3 w-3" />
          <span>{t(`connections.filtersPanel.${visibility}`)}</span>
        </div>
        <div className="space-y-1">
          {presets.map((preset) => (
            <div
              key={preset.id}
              className="group/preset flex items-center gap-1 rounded-md border border-input/30 bg-accent px-1.5 py-1 transition-colors hover:border-primary/30 hover:bg-primary/8"
            >
              <Hint content={t("connections.filtersPanel.loadPreset")}><button
                type="button"
                className="min-h-11 min-w-0 flex-1 text-left"
                onClick={() => {
                  setDraft(deserializeFilterState(preset.filters));
                  setPendingPreset(preset);
                }}
              >
                <span className="block text-xs font-medium leading-4 text-foreground">
                  {preset.name}
                </span>
                <span className="block text-xs text-muted-foreground">
                  {t("connections.filtersPanel.selectedValues", {
                    count: Object.values(preset.filters).reduce((sum, values) => sum + (values?.length ?? 0), 0),
                  })}
                </span>
              </button></Hint>
              <Hint content={t("connections.filtersPanel.deletePreset")}><button
                type="button"
                className="flex size-11 shrink-0 items-center justify-center rounded text-muted-foreground opacity-70 transition-colors hover:bg-destructive/10 hover:text-destructive group-hover/preset:opacity-100"
                onClick={() => { setPresetError(null); void (async () => { try { await onDeletePreset(preset); } catch { setPresetError("delete"); } })(); }}
                aria-label={t("connections.filtersPanel.deleteNamedPreset", { name: preset.name })}
                disabled={deletingPresetId === preset.id}
              >
                {deletingPresetId === preset.id ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <Trash2 className="h-3 w-3" />
                )}
              </button></Hint>
            </div>
          ))}
        </div>
      </div>
    );
  };

  return (
    <SurfaceCard className="@container/filters flex min-h-0 w-full flex-col rounded-none bg-transparent [overflow-wrap:anywhere]">
      <div className="flex min-h-[60px] shrink-0 flex-wrap items-center justify-between gap-x-1 border-b border-border py-[8px] pl-[12px] pr-[64px]">
        <DialogTitle className="text-base font-semibold text-foreground">{t("connections.filters")}</DialogTitle>
        {totalSelected > 0 && <Button variant="ghost" size="sm" className="min-h-[44px] px-1 text-sm text-muted-foreground @max-[16rem]/filters:text-xs" onClick={clearAll}>
          {t("connections.filtersPanel.clearAll")}
        </Button>}
      </div>

      <div className="min-h-[120px] flex-1 overflow-y-auto p-[12px] sm:p-4">
      {totalSelected > 0 && (
        <div className="mb-3 flex flex-wrap gap-1 border-b border-border/20 pb-2">
          {FILTER_KEYS.flatMap((gk) =>
            Array.from(draft[gk]).map((v) => ({ gk, v }))).slice(0, 3).map(({ gk, v }) => (
              <button
                type="button"
                key={`${gk}-${v}`}
                onClick={() => toggleOption(gk, v)}
                aria-label={t("connections.filtersPanel.removeCondition", { field: t(`connections.filtersPanel.${gk}`), value: formatFilterOption(gk, v) })}
                className="group surface-chip flex min-h-[44px] max-w-full items-center gap-1 rounded px-2 text-left text-xs text-foreground transition-colors hover:bg-destructive/10 hover:text-destructive"
              >
                <span className="min-w-0">{t(`connections.filtersPanel.${gk}`)}: {formatFilterOption(gk, v)}</span>
                <X className="size-3 shrink-0 text-muted-foreground group-hover:text-destructive" />
              </button>
            ))}
          {totalSelected > 3 && <span className="self-center text-xs text-muted-foreground">{t("connections.filtersPanel.moreSelected", { count: totalSelected - 3 })}</span>}
          {FILTER_KEYS.filter((key) => draft[key].size > 0 && (expanded !== key || draft[key].size > 1 || fieldSearch || searches[key])).map((key) => <button key={key} type="button" className="min-h-11 rounded px-2 text-xs text-primary hover:bg-accent" onClick={() => {
            setFieldSearch(""); setExpanded(key); setSelectedOnly(true); setOptionPage(0); setSearches((previous) => ({ ...previous, [key]: "" }));
          }}>{t("connections.filtersPanel.reviewSelected", { field: t(`connections.filtersPanel.${key}`), count: draft[key].size })}</button>)}
        </div>
      )}

        <div className="mb-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <button type="button" className="flex min-h-[44px] min-w-0 flex-1 items-center gap-1.5 text-left" aria-expanded={savedOpen} onClick={() => setSavedOpen((open) => !open)}>
              <Bookmark className="size-3.5 shrink-0 text-primary @max-[16rem]/filters:hidden" />
              <span className="text-xs font-semibold leading-4 text-foreground">
                {t("connections.filtersPanel.savedFilters")}
              </span>
              {" "}{!presetsError && !presetsLoading && totalPresetCount > 0 && <span className="text-xs text-muted-foreground">{totalPresetCount}</span>}
              <ChevronDown className={cn("size-4 shrink-0 text-muted-foreground", savedOpen && "rotate-180")} />
            </button>
            <div className="flex shrink-0 items-center gap-1">
              {presetsLoading && <span role="status" className="text-xs text-muted-foreground">{t("connections.filtersPanel.loadingPresets")}</span>}
              <Dialog open={saveDialogOpen} onOpenChange={(open) => { setSaveDialogOpen(open); if (open) setPresetError(null); }}>
                <Hint disabled={totalSelected === 0 || savingPreset} content={
                      totalSelected === 0
                        ? t("connections.filtersPanel.emptyPreset")
                        : t("connections.filtersPanel.save")
                    }><DialogTrigger asChild aria-describedby={totalSelected === 0 ? presetSaveHintId : undefined}>
                  <button
                    type="button"
                    disabled={totalSelected === 0 || savingPreset}
                    className="flex size-[44px] items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-primary/10 hover:text-primary disabled:pointer-events-none disabled:opacity-40"
                    aria-label={t("connections.filtersPanel.save")}
                  >
                    {savingPreset ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Save className="h-3.5 w-3.5" />}
                  </button>
                </DialogTrigger></Hint>
                <DialogContent
                  className="surface w-[calc(100vw-32px)] max-w-sm grid-cols-1 border-border/40 p-[16px] [overflow-wrap:anywhere]"
                  description={t("connections.filtersPanel.saveDescription")}
                >
                  <DialogHeader>
                    <DialogTitle className="flex items-center gap-2 text-sm">
                      <Save className="h-4 w-4 text-primary" />
                      {t("connections.filtersPanel.save")}
                    </DialogTitle>
                    <DialogDescription className="text-xs">
                      {t("connections.filtersPanel.selectedValues", { count: totalSelected })}
                    </DialogDescription>
                  </DialogHeader>

                  <div className="space-y-3">
                    <FormField
                      label={t("connections.filtersPanel.filterName")}
                      htmlFor={presetNameInputId}
                      labelClassName="text-xs font-medium text-muted-foreground"
                      required
                    >
                      <Input
                        id={presetNameInputId}
                        value={presetName}
                        onChange={(event) => setPresetName(event.target.value)}
                        onKeyDown={(event) => {
                          if (event.key === "Enter" && canSavePreset) {
                            event.preventDefault();
                            void handleSavePreset();
                          }
                        }}
                        placeholder={t("connections.filtersPanel.filterName")}
                        className="h-11 text-sm"
                        autoFocus
                      />
                    </FormField>

                    <div className="space-y-1.5">
                      <div className="text-xs font-medium text-muted-foreground">
                        {t("connections.filtersPanel.visibility")}
                      </div>
                      <RadioGroup
                        value={presetVisibility}
                        onValueChange={(value) => setPresetVisibility(value as FilterPresetVisibility)}
                        aria-label={t("connections.filtersPanel.visibility")}
                        className="grid grid-cols-[repeat(auto-fit,minmax(min(7rem,100%),1fr))] gap-2"
                      >
                        {(["private", "public"] as FilterPresetVisibility[]).map((visibility) => {
                          const Icon = visibility === "public" ? Globe2 : Lock;
                          const visibilityInputId = `${presetVisibilityId}-${visibility}`;
                          return (
                            <label
                              key={visibility}
                              htmlFor={visibilityInputId}
                              className={cn(
                                "flex min-h-11 cursor-pointer items-center gap-2 rounded-md border px-2.5 py-2 text-xs transition-colors",
                                presetVisibility === visibility
                                  ? "border-primary/45 bg-primary/10 text-foreground"
                                  : "border-input/30 text-muted-foreground hover:bg-accent hover:text-foreground",
                              )}
                            >
                              <RadioGroupItem
                                id={visibilityInputId}
                                value={visibility}
                                className="h-3.5 w-3.5 shrink-0"
                              />
                              <Icon className="h-3.5 w-3.5 shrink-0" />
                              <span className="min-w-0 font-medium">
                                {t(`connections.filtersPanel.${visibility}`)}
                              </span>
                            </label>
                          );
                        })}
                      </RadioGroup>
                    </div>
                  </div>
                  {presetError === "save" && <p role="alert" className="text-sm text-destructive">{t("connections.filtersPanel.presetSaveFailed")}</p>}

                  <DialogFooter className="gap-2 sm:space-x-0">
                    <DialogClose asChild>
                      <Button variant="ghost" size="sm" className="min-h-[44px] md:min-h-8">
                        {t("cancel")}
                      </Button>
                    </DialogClose>
                    <Button
                      type="button"
                      size="sm"
                      className="min-h-[44px] md:min-h-8"
                      disabled={!canSavePreset}
                      onClick={() => void handleSavePreset()}
                    >
                      {savingPreset ? <Loader2 className="mr-1.5 h-3.5 w-3.5 animate-spin" /> : <Save className="mr-1.5 h-3.5 w-3.5" />}
                      {t("connections.filtersPanel.save")}
                    </Button>
                  </DialogFooter>
                </DialogContent>
              </Dialog>
            </div>
          </div>

          {totalSelected === 0 && <p id={presetSaveHintId} className="px-1 pb-1 text-xs text-muted-foreground">{t("connections.filtersPanel.emptyPreset")}</p>}

          {!presetsLoading && !presetsError && totalPresetCount === 0 && <p className="text-xs text-muted-foreground">{t("connections.filtersPanel.noSavedFilters")}</p>}
          {savedOpen && <div className="pb-2">
          {presetsError && <div role="alert" className="mx-1 mb-1.5 flex flex-wrap items-center justify-between gap-2 text-xs text-destructive">
            <span>{t("connections.filtersPanel.loadPresetsFailed")}</span>
            {onRetryPresets && <Button type="button" variant="outline" size="sm" className="h-11 md:h-8" onClick={onRetryPresets}>{t("retry")}</Button>}
          </div>}
          {presetError === "delete" && <p role="alert" className="text-sm text-destructive">{t("connections.filtersPanel.presetDeleteFailed")}</p>}
          {totalPresetCount > 0 && <div className="mt-1.5">
            <SearchInput
              value={presetSearch}
              onValueChange={setPresetSearch}
              clearLabel={t("connections.filtersPanel.clearSavedFiltersSearch")}
              placeholder={t("connections.filtersPanel.savedFiltersSearch")}
              className="h-11 rounded-md text-sm"
            />
          </div>}

          <div className="mt-1.5 max-h-36 space-y-1.5 overflow-y-auto pr-0.5">
            {renderPresetList(filteredPrivatePresets, "private")}
            {renderPresetList(filteredPublicPresets, "public")}
            {!presetsLoading && totalPresetCount > 0 && visiblePresetCount === 0 && (
              <p className="px-1 py-0.5 text-center text-xs text-muted-foreground/70">
                {t("noResults")}
              </p>
            )}
          </div>
          </div>}
        </div>

        <SearchInput value={fieldSearch} onValueChange={setFieldSearch} placeholder={t("connections.filtersPanel.searchFields")} containerClassName="mb-2 sm:w-full" className="h-11 text-sm" />
        {groups.filter((group) => group.label.toLowerCase().includes(fieldSearch.trim().toLowerCase())).length === 0 && <p className="py-2 text-sm text-muted-foreground">{t("noResults")}</p>}
        {groups.filter((group) => group.label.toLowerCase().includes(fieldSearch.trim().toLowerCase())).map((group) => {
          const isExpanded = expanded === group.key;
          const groupSelected = draft[group.key]?.size ?? 0;
          const filteredOpts = getFilteredOptions(group);
          const allSelected = filteredOpts.every(option => draft[group.key].has(option));
          const currentPage = Math.min(optionPage, Math.max(0, Math.ceil(filteredOpts.length / OPTION_PAGE_SIZE) - 1));
          const isEmpty = group.options.length === 0 && groupSelected === 0 && !(isExpanded && selectedOnly);

          return (
            <div key={group.key} className="border-b border-border/40 last:border-0">
              <button
                type="button"
                ref={(node) => { if (node) groupRefs.current.set(group.key, node); else groupRefs.current.delete(group.key); }}
                onClick={() => !isEmpty && toggle(group.key)}
                aria-expanded={isExpanded}
                aria-disabled={isEmpty}
                className={cn(
                  "flex min-h-[44px] w-full flex-wrap items-center justify-between gap-1 rounded-md px-2 py-1.5 text-left text-xs font-medium transition-colors",
                  isEmpty
                    ? "text-muted-foreground/40 cursor-not-allowed"
                    : "text-foreground hover:bg-accent",
                )}
              >
                <div className="flex min-w-0 flex-wrap items-center gap-1.5">
                  <span>{group.label}</span>
                  {groupSelected > 0 && (
                    <span className="rounded bg-primary/15 px-1 text-xs font-semibold text-primary">
                      {t("connections.filtersPanel.selectedValues", { count: groupSelected })}
                    </span>
                  )}
                </div>
                <div className="flex min-w-0 items-center gap-1">
                  <span className="text-xs text-muted-foreground">{t("connections.filtersPanel.availableValues", { count: options[group.key].length })}</span>
                  {!isEmpty &&
                    (isExpanded ? (
                      <ChevronUp className="h-3 w-3 text-muted-foreground" />
                    ) : (
                      <ChevronDown className="h-3 w-3 text-muted-foreground" />
                    ))}
                </div>
              </button>

              {isExpanded && !isEmpty && (
                <div className="pb-1.5">
                  {(group.options.length >= 6 || Boolean(searches[group.key])) && (
                    <div className="px-2 pb-1.5 pt-0.5">
                      <SearchInput
                        value={searches[group.key] ?? ""}
                        onValueChange={(value) =>
                          { setSearches((prev) => ({ ...prev, [group.key]: value })); setOptionPage(0); }
                        }
                          placeholder={t("connections.filtersPanel.searchValues", { field: group.label })}
                        containerClassName="sm:w-full"
                        className="h-11 text-sm bg-accent border-input/60 rounded-md"
                      />
                    </div>
                  )}

                  {(selectedOnly || (groupSelected > 0 && groupSelected < group.options.length)) && <button type="button" aria-pressed={selectedOnly} className="min-h-11 px-3 text-xs text-primary" onClick={() => { setSelectedOnly((value) => !value); setOptionPage(0); }}>{t("connections.filtersPanel.onlySelected")}</button>}
                  {filteredOpts.length > 3 && (
                    <div className="flex flex-wrap items-center justify-between gap-1 px-3 pb-1">
                      <button
                        type="button"
                        className="min-h-11 text-xs text-primary hover:underline"
                        onClick={() => {
                          if (allSelected) {
                            setDraft((prev) => { const next = cloneFilterState(prev); for (const value of filteredOpts) next[group.key].delete(value); return next; });
                          } else {
                            setDraft((prev) => {
                              const next = cloneFilterState(prev);
                              const s = new Set(next[group.key]);
                              for (const o of filteredOpts) s.add(o);
                              next[group.key] = s;
                              return next;
                            });
                          }
                        }}
                      >
                        {allSelected
                          ? t("connections.filtersPanel.clearAll")
                          : t("selectAll")}
                      </button>
                      {groupSelected > 0 && (!allSelected || groupSelected > filteredOpts.length) && (
                        <button
                          type="button"
                          className="min-h-11 text-xs text-muted-foreground hover:text-foreground transition-colors"
                          onClick={() => clearGroup(group.key)}
                        >
                          {t("connections.filtersPanel.clearAll")}
                        </button>
                      )}
                    </div>
                  )}

                  <div
                    className={cn(
                      "px-2 space-y-px",
                      filteredOpts.length > 8 && "max-h-44 overflow-y-auto",
                    )}
                  >
                    {filteredOpts.length === 0 ? (
                        <p className="text-xs text-muted-foreground text-center py-2">
                        {t("noResults")}
                      </p>
                    ) : (
                      filteredOpts.slice(currentPage * OPTION_PAGE_SIZE, (currentPage + 1) * OPTION_PAGE_SIZE).map((opt) => {
                        const isChecked = draft[group.key]?.has(opt) ?? false;
                        return (
                          <button
                            type="button"
                            key={opt}
                            ref={(node) => { if (node) optionRefs.current.set(opt, node); else optionRefs.current.delete(opt); }}
                            onClick={(event) => {
                              if (document.activeElement === event.currentTarget && isChecked && (selectedOnly || !options[group.key].includes(opt))) {
                                const page = filteredOpts.slice(currentPage * OPTION_PAGE_SIZE, (currentPage + 1) * OPTION_PAGE_SIZE);
                                const index = page.indexOf(opt);
                                pendingFocus.current = { group: group.key, value: page[index + 1] ?? page[index - 1] };
                              }
                              toggleOption(group.key, opt);
                            }}
                            aria-pressed={isChecked}
                            className={cn(
                              "flex min-h-11 items-center gap-2 w-full px-1.5 py-1 text-xs rounded-md transition-colors text-left",
                              isChecked
                                ? "bg-primary/8 text-foreground"
                                : "text-muted-foreground hover:text-foreground hover:bg-accent",
                            )}
                          >
                            <ToggleMark active={isChecked} />
                            <span className="min-w-0 flex-1">{formatFilterOption(group.key, opt)}</span>
                          </button>
                        );
                      })
                    )}
                  </div>
                  {filteredOpts.length > OPTION_PAGE_SIZE && <div className="flex flex-wrap items-center justify-between">
                    <Button variant="ghost" className="min-h-11" disabled={currentPage === 0} onClick={() => setOptionPage(currentPage - 1)}>{t("connections.filtersPanel.previousPage")}</Button>
                    <span className="text-xs text-muted-foreground">{currentPage * OPTION_PAGE_SIZE + 1}–{Math.min((currentPage + 1) * OPTION_PAGE_SIZE, filteredOpts.length)} / {filteredOpts.length}</span>
                    <Button variant="ghost" className="min-h-11" disabled={(currentPage + 1) * OPTION_PAGE_SIZE >= filteredOpts.length} onClick={() => setOptionPage(currentPage + 1)}>{t("connections.filtersPanel.nextPage")}</Button>
                  </div>}
                </div>
              )}
            </div>
          );
        })}
      </div>

      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-border px-[12px] py-[8px]">
        <p className="min-w-0 text-xs text-muted-foreground @max-[16rem]/filters:sr-only">
          {totalSelected > 0
            ? t("connections.filtersPanel.selectedValues", { count: totalSelected })
            : t("connections.filtersPanel.noneSelected")}
        </p>
        <div className="flex w-full flex-wrap items-center gap-[6px] sm:w-auto">
          <Button
            type="button"
            variant="ghost"
            size="sm"
            className="min-h-[44px] w-full px-1 py-[4px] text-sm disabled:border-transparent disabled:bg-transparent sm:w-auto sm:text-xs md:min-h-8 @max-[16rem]/filters:text-xs"
            disabled={!dirty}
            onClick={() => {
              setDraft(cloneFilterState(selected));
              setPendingPreset(null);
              setSelectedOnly(false);
            }}
          >
            {t("connections.filtersPanel.reset")}
          </Button>
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="min-h-[44px] flex-auto py-[4px] text-sm sm:flex-none sm:text-xs md:min-h-8"
            onClick={onClose}
          >
            {t("cancel")}
          </Button>
          <Button
            type="button"
            size="sm"
            className="min-h-[44px] flex-auto py-[4px] text-sm sm:flex-none sm:text-xs md:min-h-8"
            disabled={!dirty}
            onClick={apply}
          >
            {t("connections.filtersPanel.apply")}
          </Button>
        </div>
      </div>
    </SurfaceCard>
  );
};

export default ConnectionsFilters;
