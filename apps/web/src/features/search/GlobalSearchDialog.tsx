import { useCallback, useEffect, useId, useMemo, useRef, useState, type ElementType, type KeyboardEvent } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router";
import { useTranslation } from "react-i18next";
import { SlidersHorizontal } from "lucide-react";
import { visibleNavigation } from "@/app/navigation";
import type { components } from "@/shared/api/schema.gen";
import { API_BASE_URL, fetchWithSession } from "@/shared/api/client";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { DialogTitle } from "@/shared/ui-primitives/dialog";
import { ScrollableDialogBody, ScrollableDialogContent, ScrollableDialogHeader } from "@/shared/ui-primitives/scrollable-dialog";
import FilterSelect from "@/shared/ui-shared/FilterSelect";
import { SearchClearButton } from "@/shared/ui-shared/SearchInput";
import { Command, CommandGroup, CommandInput, CommandList } from "@/shared/ui-primitives/command";
import { parseAccountSettingsSection, settingDestinationHref, type SettingDestination } from "@/shared/settings/navigation";
import { SEARCH_QUERY_MAX_CHARS, searchQueryTokens } from "@/shared/search/query";
import { useUrlInput } from "@/shared/search/useSearchParam";
import { DEFAULT_PAGE_ICON, GlobalSearchRow } from "./GlobalSearchRow";
import { RESULT_CATEGORY_ICONS, SETTING_CATEGORY_ICONS } from "./searchRowIcons";
import { buildSearchMetadata, matchSearchMetadata, type SearchMetadataEntry } from "./navigation";
import { GLOBAL_SEARCH_PARAMS, stripGlobalSearchParams } from "./params";
import { parseSearchResponse, type SearchResponse, type SearchResult } from "./searchResponse";
import { SearchHitDetails } from "./SearchHitDetails";
import type { InventoryFieldsLoader, InventorySearchTypeOption, RecordKindLabelKeys, ResolveSearchDestination } from "./types";

const SEARCH_CATEGORIES = "inventory,access,integrations,automation,monitoring";
const SEARCH_LIMIT = 50;
const MAX_OFFSET = 10_000;
const DEBOUNCE_MS = 250;

// Only the query should drive cmdk. Native controls and links own their keys.
function keepControlKeys(event: KeyboardEvent) {
  if (event.key !== "Escape" && event.key !== "Tab") event.stopPropagation();
}

type Phase = "idle" | "loading" | "ready" | "error";
type InventoryListField = components["schemas"]["InventoryListField"];

export interface GlobalSearchDialogProps {
  /** Open state comes from the eager controller, which owns the URL contract. */
  open: boolean;
  /** Closing without navigating restores focus through the controller's captured target. */
  onCloseAutoFocus: (event: Event) => void;
  /** A row navigated to its own destination; that destination owns focus after close. */
  onNavigateAway: () => void;
  /** App composition: semantic backend destination -> canonical href. */
  resolveDestination: ResolveSearchDestination;
  /** Canonical inventory content-type options, built by the inventory matrix. */
  inventoryTypeOptions: readonly InventorySearchTypeOption[];
  /** Inventory list-field metadata loader, owned by the inventory feature. */
  loadInventoryFields: InventoryFieldsLoader;
  /** Connections host deep-link builder, owned by the connections feature. */
  connectionsHref: (targetId: string) => string;
  /**
   * App composition: canonical record kind token -> existing i18n label key.
   * Inventory kinds resolve from the canonical type options instead.
   */
  recordKindLabels: RecordKindLabelKeys;
}

/** The dialog's open/close/focus contract; the composition is bound by its loader. */
export type GlobalSearchDialogContract = Pick<GlobalSearchDialogProps, "open" | "onCloseAutoFocus" | "onNavigateAway">;

/**
 * The portal's single GlobalSearch dialog body.
 *
 * The eager controller owns the trigger, the shortcut and the open/close URL
 * contract; this module renders the dialog content, its request lifecycle and
 * every result state. It never builds a destination: backend rows are resolved
 * by the app composition passed as `resolveDestination`, and the client-only
 * page/settings rows are resolved here through the canonical navigation and
 * settings owners. `null` means "no canonical destination" and renders an
 * unavailable row, never a guessed route.
 */
export function GlobalSearchDialog({ open, onCloseAutoFocus, onNavigateAway, resolveDestination, inventoryTypeOptions, loadInventoryFields, connectionsHref, recordKindLabels }: GlobalSearchDialogProps) {
  const { t, i18n } = useTranslation();
  const permissions = usePermissions();
  const [params] = useSearchParams();
  const location = useLocation();
  const navigate = useNavigate();

  const [q, updateQuery] = useUrlInput(params.get(GLOBAL_SEARCH_PARAMS.query) ?? "", next => {
    writeParams(nextParams => {
      if (next) nextParams.set(GLOBAL_SEARCH_PARAMS.query, next);
      else nextParams.delete(GLOBAL_SEARCH_PARAMS.query);
      nextParams.delete(GLOBAL_SEARCH_PARAMS.offset);
    }, true);
  });
  const rawOffset = Number(params.get(GLOBAL_SEARCH_PARAMS.offset));
  const offset = Number.isSafeInteger(rawOffset) ? Math.min(MAX_OFFSET, Math.max(0, rawOffset)) : 0;
  const contextParam = params.get(GLOBAL_SEARCH_PARAMS.type) ?? "";
  const context = inventoryTypeOptions.find((option) => option.token === contextParam)?.token ?? "";
  const field = params.get(GLOBAL_SEARCH_PARAMS.field) ?? "";
  const op = params.get(GLOBAL_SEARCH_PARAMS.operator) ?? "eq";
  const [value, changeTextValue] = useUrlInput(params.get(GLOBAL_SEARCH_PARAMS.value) ?? "",
    next => updateFilter({ [GLOBAL_SEARCH_PARAMS.value]: next }, true));
  // Filters stay behind one collapsed disclosure. The URL always keeps their
  // values, and a reload that already carries a filter opens the panel instead
  // of filtering the list invisibly.
  const hasFilterParams = Boolean(contextParam || field || value);

  const [phase, setPhase] = useState<Phase>("idle");
  const [response, setResponse] = useState<SearchResponse | null>(null);
  const [completedKey, setCompletedKey] = useState("");
  const [retry, setRetry] = useState(0);
  const [metadata, setMetadata] = useState<{ scopeKey: string; context: string; fields: InventoryListField[] | null } | null>(null);
  const [fieldsRetry, setFieldsRetry] = useState(0);
  const [filtersOpen, setFiltersOpen] = useState(open && hasFilterParams);
  const inputRef = useRef<HTMLInputElement>(null);
  const filtersId = useId();

  const paramsRef = useRef(params);
  useEffect(() => {
    paramsRef.current = params;
  }, [params]);

  // The dialog body can mount after the controller already opened the dialog
  // (the lazy chunk replaced the pending surface), so focus the query field on
  // mount as well as on a later open.
  useEffect(() => {
    if (open) inputRef.current?.focus();
  }, [open]);

  const writeParams = useCallback((mutate: (next: URLSearchParams) => void, replace = false) => {
    const next = new URLSearchParams(paramsRef.current);
    mutate(next);
    paramsRef.current = next;
    void navigate({ pathname: location.pathname, search: next.toString(), hash: location.hash }, { replace });
  }, [navigate, location.pathname, location.hash]);

  function updateFilter(changes: Record<string, string>, replace = false) {
    writeParams((nextParams) => {
      for (const [key, next] of Object.entries(changes)) {
        if (next) nextParams.set(key, next);
        else nextParams.delete(key);
      }
      nextParams.delete(GLOBAL_SEARCH_PARAMS.offset);
    }, replace);
  }

  function page(next: number) {
    inputRef.current?.focus();
    writeParams((nextParams) => {
      if (next) nextParams.set(GLOBAL_SEARCH_PARAMS.offset, String(next));
      else nextParams.delete(GLOBAL_SEARCH_PARAMS.offset);
    });
  }

  // The panel follows the dialog's open transition and a filter that arrives in
  // the URL. The transition adjusts state during render, so opening the dialog
  // does not cascade a second render from an effect.
  const [filterContext, setFilterContext] = useState({ open, hasFilterParams });
  if (filterContext.open !== open || filterContext.hasFilterParams !== hasFilterParams) {
    const opening = filterContext.open !== open;
    const gainedFilter = !filterContext.hasFilterParams && hasFilterParams;
    setFilterContext({ open, hasFilterParams });
    if (!open) setFiltersOpen(false);
    else if (opening ? hasFilterParams : gainedFilter) setFiltersOpen(true);
  }

  const scopeKey = permissions.scopeKey;
  const fields = metadata?.scopeKey === scopeKey && metadata.context === context ? metadata.fields : undefined;
  const filterable = fields?.filter(item => item.filter_operators?.length) ?? [];
  const selected = filterable.find(item => item.field === field);
  const operators = selected?.filter_operators ?? [];
  const numeric = selected && ["number", "integer", "float", "decimal"].includes(selected.value_type);
  const boolean = selected?.value_type === "boolean";
  const date = selected?.value_type === "date";
  const datetime = selected?.value_type === "datetime";
  const validDate = !date || (/^\d{4}-\d{2}-\d{2}$/.test(value) && !Number.isNaN(Date.parse(`${value}T00:00:00Z`)) && new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value);
  const validFilter = selected && operators.some((operator) => operator === op) && value.trim() !== "" && (!numeric || (Number.isFinite(Number(value)) && Math.abs(Number(value)) <= Number.MAX_SAFE_INTEGER && (selected.value_type !== "integer" || Number.isSafeInteger(Number(value))))) && (!boolean || value === "true" || value === "false") && validDate && (!datetime || !Number.isNaN(Date.parse(value)));
  const filters = validFilter ? JSON.stringify([{ field, op, value: numeric ? Number(value) : boolean ? value === "true" : datetime ? new Date(value).toISOString() : value }]) : "";
  const idle = !q.trim() && !filters;
  // The authorization lifecycle is the auth owner's scope revision (principal id,
  // the type-level UI capability grid, roles and admin flag). It changes when
  // `/auth/me` delivers a different scope, including a capability change that
  // leaves roles identical: the previous caller's rows lose their completed key,
  // the in-flight request is aborted, and the dialog reads as loading until the
  // new scope answers. Per-row policy stays server-side; this mirrors the scope
  // the client last observed, not a real-time revocation feed.
  const requestKey = JSON.stringify([q, filters, context, offset, retry, scopeKey]);
  const visiblePhase: Phase = idle || (field && fields === null) ? "idle" : completedKey === requestKey ? phase : "loading";

  const metadataEntries = useMemo(
    () => buildSearchMetadata({ permissions, translate: (key) => t(key) }),
    [permissions, t],
  );
  const visibleMetadata = q.trim() ? matchSearchMetadata(metadataEntries, q, i18n.language) : metadataEntries;
  const showMetadata = idle || q.trim() !== "";
  // A query that searches nothing yet (empty or punctuation only) keeps the short
  // set of pages and settings. Section rows ("tab:…") join the list once the query
  // has terms, so the initial palette is not every inner tab of every page.
  const searching = searchQueryTokens(q, i18n.language).length > 0;
  const navigationEntries = showMetadata
    ? visibleMetadata.filter((entry) => entry.category === "navigation" && (searching || !entry.id.startsWith("tab:")))
    : [];
  const settingEntries = showMetadata ? visibleMetadata.filter((entry) => entry.category === "settings") : [];
  // Page icons come from the same visible navigation registry that produced the
  // entries. A section row points inside its page, so the first visible page that
  // owns the path supplies the icon; an unowned path stays generic.
  const pageIcon = useMemo(() => {
    const pages = visibleNavigation(permissions).flatMap((section) => section.items);
    return (path: string): ElementType => {
      const target = path.split(/[?#]/)[0] ?? path;
      return pages.find((item) => {
        const base = item.path.split(/[?#]/)[0] ?? item.path;
        return target === base || target.startsWith(`${base}/`);
      })?.icon ?? DEFAULT_PAGE_ICON;
    };
  }, [permissions]);

  const applyMetadata = useCallback((requestedScope: string, requestedContext: string, nextFields: InventoryListField[]) => {
    setMetadata({ scopeKey: requestedScope, context: requestedContext, fields: nextFields });
    const currentField = paramsRef.current.get(GLOBAL_SEARCH_PARAMS.field);
    if (!currentField) return;
    const usable = nextFields.some((item) => item.field === currentField && (item.filter_operators?.length ?? 0) > 0);
    if (usable) return;
    // A field this caller cannot filter on — including one carried over from a
    // previous authorization scope — is removed from the dialog URL instead of
    // being sent to the server.
    writeParams((nextParams) => {
      nextParams.delete(GLOBAL_SEARCH_PARAMS.field);
      nextParams.delete(GLOBAL_SEARCH_PARAMS.operator);
      nextParams.delete(GLOBAL_SEARCH_PARAMS.value);
      nextParams.delete(GLOBAL_SEARCH_PARAMS.offset);
    }, true);
  }, [writeParams]);

  useEffect(() => {
    if (!open || !contextParam || context) return;
    // A legacy short key (`device`, `vm`, …) or a token the registry no longer
    // offers is dropped before any request; the inventory filters lose their
    // type with it.
    writeParams((nextParams) => {
      nextParams.delete(GLOBAL_SEARCH_PARAMS.type);
      nextParams.delete(GLOBAL_SEARCH_PARAMS.field);
      nextParams.delete(GLOBAL_SEARCH_PARAMS.operator);
      nextParams.delete(GLOBAL_SEARCH_PARAMS.value);
      nextParams.delete(GLOBAL_SEARCH_PARAMS.offset);
    }, true);
  }, [open, contextParam, context, writeParams]);

  useEffect(() => {
    if (!open || !context) return;
    let active = true;
    void loadInventoryFields(context)
      .then((data) => { if (active) applyMetadata(scopeKey, context, data.fields); })
      .catch(() => { if (active) setMetadata({ scopeKey, context, fields: null }); });
    return () => { active = false; };
  }, [context, open, applyMetadata, loadInventoryFields, scopeKey, fieldsRetry]);

  useEffect(() => {
    if (!open || idle) return;
    if (field && context && !selected) return;
    const controller = new AbortController();
    let active = true;
    const timer = window.setTimeout(() => {
      const request = new URLSearchParams({
        q,
        categories: SEARCH_CATEGORIES,
        limit: String(SEARCH_LIMIT),
        offset: String(offset),
      });
      if (context) request.set("types", context);
      if (filters) request.set("filters", filters);
      setPhase("loading");
      void fetchWithSession(`${API_BASE_URL}/api/v1/search?${request.toString()}`, { signal: controller.signal })
        .then(async (result) => {
          if (!result.ok) throw new Error("search failed");
          const data: unknown = await result.json();
          const parsed = parseSearchResponse(data);
          if (!parsed) throw new Error("invalid search response");
          return parsed;
        })
        .then((data) => {
          if (!active) return;
          setResponse(data);
          setCompletedKey(requestKey);
          setPhase("ready");
        })
        .catch(() => {
          if (!active || controller.signal.aborted) return;
          setResponse(null);
          setCompletedKey(requestKey);
          setPhase("error");
        });
    }, DEBOUNCE_MS);
    return () => {
      active = false;
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [open, idle, field, context, selected, q, filters, offset, requestKey]);

  const destinationContext = useMemo(
    () => ({ pathname: location.pathname, search: location.search, hash: location.hash }),
    [location.pathname, location.search, location.hash],
  );

  function resultHref(result: SearchResult): string | null {
    const href = resolveDestination(result, destinationContext);
    return href ? stripGlobalSearchParams(href) : null;
  }

  function metadataHref(entry: SearchMetadataEntry): string | null {
    const destination = entry.destination;
    if (entry.category !== "settings") return destination.path;
    // A setting rendered by its page owner carries its reveal path and key itself
    // and has no shared catalog identity, so that path is used verbatim. Without
    // either form the row stays unresolved instead of guessing a route.
    if (!destination.surface && !destination.category) {
      return destination.settingKey && destination.path ? destination.path : null;
    }
    if (!destination.surface || !destination.category || !destination.settingKey) return null;
    const section = destination.section ? parseAccountSettingsSection(destination.section) : undefined;
    if (destination.section && !section) return null;
    const setting: SettingDestination = {
      surface: destination.surface,
      category: destination.category,
      settingKey: destination.settingKey,
      ...(section ? { section } : {}),
    };
    return settingDestinationHref(setting, {
      search: stripGlobalSearchParams(location.search),
      hash: location.hash,
    });
  }

  function objectLabel(part: components["schemas"]["ObjectRef"]): string {
    return part.label || t(`inventorySearch.types.${part.object_type}`, { defaultValue: part.object_type });
  }

  function resultLabel(result: SearchResult): string {
    return result.identity.kind === "inventory" ? objectLabel(result.identity.object) : result.identity.label;
  }

  function resultValue(result: SearchResult): string {
    const id = result.identity.kind === "inventory"
      ? `${result.identity.object.object_type}:${result.identity.object.object_id}`
      : `${result.identity.record_type}:${result.identity.record_id}`;
    return `${result.category}:${id}`;
  }

  /**
   * Compact human kind caption: the inventory type option's canonical label key
   * (entity or Dataflow catalog section) or the record kind's existing
   * translated label. A token without a canonical option or translation, and an
   * unknown record type, yields `null` instead of exposing the internal token
   * or guessing a neighbouring type.
   */
  function resultKind(result: SearchResult): string | null {
    if (result.identity.kind === "record") {
      const key = recordKindLabels[result.identity.record_type];
      if (!key) return null;
      const label = t(key);
      return label === key ? null : label;
    }
    const token = result.identity.object.object_type;
    const option = inventoryTypeOptions.find((item) => item.token === token);
    if (!option) return null;
    const label = t(option.labelKey);
    return label === option.labelKey ? null : label;
  }

  /**
   * Row icon of a portal entry: a setting takes its catalog category's icon, and
   * a page — or a setting its page owner renders, which has no shared category —
   * takes the icon of the page that owns the path. Neither is guessed.
   */
  function metadataIcon(entry: SearchMetadataEntry): ElementType {
    if (entry.category === "settings" && entry.destination.category) {
      return SETTING_CATEGORY_ICONS[entry.destination.category];
    }
    return pageIcon(entry.destination.path);
  }

  /** Portal page or setting row: title plus its owned context line. */
  function metadataRow(entry: SearchMetadataEntry) {
    const href = metadataHref(entry);
    return <GlobalSearchRow
      key={entry.id}
      icon={metadataIcon(entry)}
      title={entry.title}
      context={entry.description}
      href={href}
      unavailable={href ? undefined : t("globalSearch.unavailableResult")}
      query={q}
      onNavigate={onNavigateAway}
      value={href ? entry.id : undefined}
      onSelect={href ? () => { onNavigateAway(); void navigate(href); } : undefined}
    />;
  }

  /** Backend record row with its safe match details and host deep link. */
  function resultRow(item: SearchResult) {
    const href = resultHref(item);
    const value = resultValue(item);
    const title = resultLabel(item);
    const inventory = item.identity.kind === "inventory" ? item.identity : null;
    const connectionTarget = inventory?.connection_target_id;
    return <GlobalSearchRow
      key={value}
      icon={RESULT_CATEGORY_ICONS[item.category]}
      title={title}
      kind={resultKind(item)}
      href={href}
      details={<SearchHitDetails title={title} query={q} hit={{ path: inventory?.path, matches: item.matches }} />}
      action={connectionTarget ? { href: connectionsHref(connectionTarget), label: t("globalSearch.showInConnections") } : null}
      unavailable={href ? undefined : t("globalSearch.unavailableResult")}
      query={q}
      onNavigate={onNavigateAway}
      value={value}
      onSelect={href ? () => { onNavigateAway(); void navigate(href); } : undefined}
    />;
  }

  const categories = visiblePhase === "ready" ? response?.categories ?? [] : [];
  const unavailableCategories = categories.filter((category) => category.status === "unavailable");
  const returningCategories = categories.filter((category) => category.status === "ok");
  const backendRowCount = returningCategories.reduce((count, category) => count + category.items.length, 0);
  const localCount = navigationEntries.length + settingEntries.length;
  const filterCount = Number(!!context) + Number(!!field);
  const partial = visiblePhase === "ready" && returningCategories.length > 0 && unavailableCategories.length > 0;
  const fullyUnavailable = visiblePhase === "ready" && returningCategories.length === 0 && unavailableCategories.length > 0;
  // Portal pages and settings are rows of their own: an empty, partial or failed
  // record search never replaces them with an empty state.
  const empty = visiblePhase === "ready" && unavailableCategories.length === 0 && backendRowCount === 0 && localCount === 0;
  const pageItems = Math.max(0, ...returningCategories.map((category) => category.items.length));
  const hasMore = returningCategories.some((category) => category.total > offset + category.items.length);
  const showPager = visiblePhase === "ready" && returningCategories.length > 0 && (hasMore || offset > 0);
  const hasGroups = localCount > 0 || categories.some((category) => category.status === "unavailable" || category.items.length > 0);

  function changeType(type: string, replace = false) {
    updateFilter({ [GLOBAL_SEARCH_PARAMS.type]: type, [GLOBAL_SEARCH_PARAMS.field]: "", [GLOBAL_SEARCH_PARAMS.operator]: "", [GLOBAL_SEARCH_PARAMS.value]: "" }, replace);
  }

  return <ScrollableDialogContent description={t("globalSearch.description")} className="max-w-xl" onCloseAutoFocus={onCloseAutoFocus}>
    <ScrollableDialogHeader className="justify-center border-0">
      <DialogTitle className="text-base">{t("globalSearch.title")}</DialogTitle>
    </ScrollableDialogHeader>
    <Command label={t("globalSearch.title")} shouldFilter={false} className="h-auto min-h-0 overflow-visible rounded-none bg-transparent @max-[16rem]/dialog:flex-none">
      <div className="relative shrink-0">
        <CommandInput ref={inputRef} placeholder={t("globalSearch.query")} value={q} maxLength={SEARCH_QUERY_MAX_CHARS} onValueChange={updateQuery} className={q ? "pr-[44px]" : undefined} />
        {q && <SearchClearButton label={t("globalSearch.clear")} onKeyDown={keepControlKeys}
          onClear={() => { inputRef.current?.focus({ preventScroll: true }); updateQuery(""); }} />}
      </div>
      <ScrollableDialogBody className="flex-auto p-0 sm:px-0" onKeyDown={keepControlKeys}>
        <div className="flex flex-wrap items-center justify-between gap-1 px-2 py-1">
          <Button type="button" variant="ghost" size="sm" className="gap-[8px] px-[8px]" aria-expanded={filtersOpen} aria-controls={filtersId} onClick={() => setFiltersOpen((current) => !current)}>
            <SlidersHorizontal className="size-4 @max-[16rem]/dialog:hidden" />
            {t("globalSearch.filters")}
            {filterCount > 0 && <span aria-hidden className="rounded-sm bg-accent px-1.5 text-xs font-medium text-accent-foreground">{filterCount}</span>}
          </Button>
          {filterCount > 0 && <Button type="button" variant="ghost" size="sm" className="h-auto max-w-full whitespace-normal" onClick={() => { changeType("", true); inputRef.current?.focus(); }}>{t("globalSearch.resetFilters")}</Button>}
        </div>
        <div id={filtersId} hidden={!filtersOpen}>
          <div className="grid grid-cols-1 items-end gap-3 px-3 pb-3 @min-[29rem]/dialog:grid-cols-2">
            <FilterSelect label={t("globalSearch.type")} value={context} onChange={changeType}
              emptyLabel={t("globalSearch.allTypes")} options={inventoryTypeOptions.map(item => ({ value: item.token, label: t(item.labelKey) }))} />
            {context && fields === undefined && <p role="status" className="text-sm text-muted-foreground">{t("loading")}</p>}
            {filterable.length > 0 && <FilterSelect label={t("globalSearch.field")} value={selected ? field : ""} onChange={next => updateFilter({
              [GLOBAL_SEARCH_PARAMS.field]: next,
              [GLOBAL_SEARCH_PARAMS.operator]: filterable.find(item => item.field === next)?.filter_operators?.[0] ?? "",
              [GLOBAL_SEARCH_PARAMS.value]: "",
            })} emptyLabel={t("globalSearch.noFilter")} options={filterable.map(item => ({ value: item.field, label: item.label || t(item.label_key) }))} />}
            {selected && <>
              <FilterSelect label={t("globalSearch.operator")} value={op} onChange={next => updateFilter({ [GLOBAL_SEARCH_PARAMS.operator]: next })}
                options={operators.map(item => ({ value: item, label: t(`globalSearch.operators.${item}`) }))} />
              {boolean ? <FilterSelect label={t("globalSearch.value")} value={value} onChange={next => updateFilter({ [GLOBAL_SEARCH_PARAMS.value]: next })}
                emptyLabel={t("globalSearch.noFilter")} options={[{ value: "true", label: t("yes") }, { value: "false", label: t("no") }]} />
                : <label className="flex min-w-0 flex-col gap-1.5 text-xs text-muted-foreground">
                {t("globalSearch.value")}
                <Input type={numeric ? "number" : date ? "date" : datetime ? "datetime-local" : "text"} value={value} onChange={event => changeTextValue(event.target.value)} className="h-9 text-foreground" />
              </label>}
            </>}
          </div>
        </div>
        {(fields === null || visiblePhase === "error") && <div role="alert" className="flex flex-wrap items-center gap-3 px-3 py-2 text-sm text-destructive">
          <span className="min-w-0">{fields === null ? t("globalSearch.fieldsError") : t("globalSearch.error")}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => {
            if (fields === null) {
              setMetadata(null);
              setFieldsRetry(n => n + 1);
            }
            if (visiblePhase === "error") setRetry(n => n + 1);
            inputRef.current?.focus();
          }}>{t("globalSearch.retry")}</Button>
        </div>}
        {visiblePhase === "loading" && <p role="status" className="px-3 py-2 text-xs text-muted-foreground">{t("globalSearch.loading")}</p>}
        {partial && <p role="status" className="px-3 py-1.5 text-xs text-muted-foreground">{t("globalSearch.partial")}</p>}
        {fullyUnavailable && <p role="status" className="px-3 py-1.5 text-xs text-muted-foreground">{t("globalSearch.unavailableAll")}</p>}
        {empty && <p role="status" className="px-3 py-6 text-center text-sm">{t("globalSearch.empty")}</p>}
        {idle && localCount === 0 && fields !== null && <p role="status" className="px-3 py-6 text-center text-sm">{t("globalSearch.idle")}</p>}
        {hasGroups && <CommandList className="max-h-none overflow-visible">
          {/* Portal pages, then settings, then the backend categories in the order
              the server returned them; nothing inside a category is re-ranked. */}
          {navigationEntries.length > 0 && <CommandGroup heading={t("globalSearch.categories.navigation")}>
            {navigationEntries.map(metadataRow)}
          </CommandGroup>}
          {settingEntries.length > 0 && <CommandGroup heading={t("globalSearch.categories.settings")}>
            {settingEntries.map(metadataRow)}
          </CommandGroup>}
          {categories.map((category) => category.status === "unavailable"
            ? <CommandGroup key={`${category.category}:unavailable`} heading={t(`globalSearch.categories.${category.category}`)}>
              <div role="status" className="px-2 py-2 text-xs text-muted-foreground">{t("globalSearch.unavailableCategory")}</div>
            </CommandGroup>
            : category.items.length === 0 ? null : <CommandGroup key={category.category} heading={t(`globalSearch.categories.${category.category}`)}>
              {category.items.map(resultRow)}
            </CommandGroup>)}
        </CommandList>}
        {showPager && <div className="flex flex-wrap items-center justify-between gap-2 p-2 text-sm">
          <Button variant="outline" size="sm" disabled={offset === 0} onClick={() => page(Math.max(0, offset - SEARCH_LIMIT))}>{t("globalSearch.previous")}</Button>
          {pageItems > 0 && <span>{offset + 1}–{offset + pageItems}</span>}
          <Button variant="outline" size="sm" disabled={!hasMore || offset >= MAX_OFFSET} onClick={() => page(offset + SEARCH_LIMIT)}>{t("globalSearch.next")}</Button>
        </div>}
      </ScrollableDialogBody>
    </Command>
  </ScrollableDialogContent>;
}
