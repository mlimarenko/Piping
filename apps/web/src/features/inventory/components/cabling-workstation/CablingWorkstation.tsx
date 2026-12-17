import { useEffect, useMemo, useRef, useState, type ComponentProps } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import {
  AlertTriangle,
  Cable,
  CircleDot,
  Eye,
  Loader2,
  RefreshCw,
  RotateCcw,
  Search,
} from "lucide-react";
import {
  listCablingEndpoints,
  traceCablingEndpoint,
  type CablingEndpointItem,
  type CablingEndpointKind,
  type CablingLinkState,
  type CablingTrace,
  type CablingTraceSegment,
  type CablingTraceState,
} from "@/features/inventory/api";
import {
  inventoryEntityParams,
  inventoryResourceEditPath,
  isInventoryEntityKey,
} from "@/features/inventory/resourceLinks";
import EmptyState from "@/shared/ui-shared/EmptyState";
import FormSection from "@/shared/ui-shared/FormSection";
import { PageActions } from "@/shared/ui-shared/PageChrome";
import StatusChip from "@/shared/ui-shared/StatusChip";
import SearchInput from "@/shared/ui-shared/SearchInput";
import FilterSelect from "@/shared/ui-shared/FilterSelect";
import SectionTabs from "@/shared/ui-shared/SectionTabs";
import { Button } from "@/shared/ui-primitives/button";
import { Tabs, TabsContent } from "@/shared/ui-primitives/tabs";
import { Checkbox } from "@/shared/ui-primitives/checkbox";
import {
  Sheet,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetTitle,
} from "@/shared/ui-primitives/sheet";
import { DialogHeader } from "@/shared/ui-primitives/dialog";
import { cn } from "@/shared/lib/utils";

const ENDPOINT_KINDS: CablingEndpointKind[] = [
  "interface",
  "front-port",
  "rear-port",
  "console-port",
  "console-server-port",
  "power-port",
  "power-outlet",
  "power-feed",
  "circuit-termination",
];
const LINK_STATES: CablingLinkState[] = ["available", "cabled", "marked-connected", "unknown"];
const TRACE_STATES: CablingTraceState[] = [
  "complete",
  "incomplete",
  "split",
  "invalid",
  "position-conflict",
  "unsupported",
];

type MobilePane = "find" | "trace";

function stateTone(state?: CablingTraceState | CablingLinkState | null) {
  if (state === "complete" || state === "cabled") return "positive";
  if (state === "invalid" || state === "position-conflict") return "negative";
  if (state === "incomplete" || state === "split" || state === "marked-connected") return "warning";
  return "neutral";
}

function labelKey(prefix: string, value?: string | null) {
  return value ? `${prefix}.${value}` : `${prefix}.unknown`;
}

/** A reference the read policy hides arrives with `label: null` while its
 *  entity and id stay populated: the name is unavailable, not the reference. */
function readableName(label: string | null | undefined, unavailable: string): string {
  const text = label?.trim();
  return text ? text : unavailable;
}

/** Location slots keep their position: a present link with a hidden name reads
 *  as unavailable instead of disappearing like an absent slot. */
function endpointLocation(item: CablingEndpointItem | null | undefined, unavailable: string): string {
  if (!item) return "";
  return [item.location?.site, item.location?.rack, item.location?.location]
    .filter((link) => Boolean(link))
    .map((link) => readableName(link?.label, unavailable))
    .join(" / ");
}

function endpointKey(item: CablingEndpointItem): string {
  return `${item.endpoint.kind}:${item.endpoint.id}`;
}

const CablingWorkstation = () => {
  const { t } = useTranslation();
  const searchRef = useRef<HTMLInputElement>(null);
  const inspectorTriggerRef = useRef<HTMLButtonElement>(null);
  const paneBar = useRef<HTMLDivElement>(null);
  const [search, setSearch] = useState("");
  const [endpointKind, setEndpointKind] = useState<CablingEndpointKind | "">("");
  const [linkState, setLinkState] = useState<CablingLinkState | "">("");
  const [traceState, setTraceState] = useState<CablingTraceState | "">("");
  const [issuesOnly, setIssuesOnly] = useState(false);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);
  const [inspectedKey, setInspectedKey] = useState<string | null>(null);
  const [mobilePane, setMobilePane] = useState<MobilePane>("find");

  const hasStructuredFilter = Boolean(endpointKind || linkState || traceState || issuesOnly);
  const trimmedSearch = search.trim();
  const searchTooShort = trimmedSearch.length > 0 && trimmedSearch.length < 2 && !hasStructuredFilter;
  const hasCriteria = trimmedSearch.length >= 2 || hasStructuredFilter;

  useEffect(() => {
    const handler = (event: KeyboardEvent) => {
      if (event.key === "/" && !event.defaultPrevented && !inspectedKey && document.activeElement !== searchRef.current) {
        const target = event.target as HTMLElement | null;
        if (target?.tagName === "INPUT" || target?.tagName === "TEXTAREA") return;
        event.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", handler);
    return () => window.removeEventListener("keydown", handler);
  }, [inspectedKey]);

  const endpointQuery = useQuery({
    queryKey: [
      "inventory",
      "cabling-workstation",
      "endpoints",
      trimmedSearch,
      endpointKind,
      linkState,
      traceState,
      issuesOnly,
    ],
    enabled: hasCriteria,
    queryFn: () =>
      listCablingEndpoints({
        query: trimmedSearch || undefined,
        endpoint_kind: endpointKind ? [endpointKind] : undefined,
        link_state: linkState ? [linkState] : undefined,
        trace_state: traceState ? [traceState] : undefined,
        issues_only: issuesOnly || undefined,
        limit: 50,
      }),
  });

  const items = useMemo(() => endpointQuery.data?.items ?? [], [endpointQuery.data?.items]);
  const selected = items.find((item) => endpointKey(item) === selectedKey) ?? items[0] ?? null;
  const inspected = items.find((item) => endpointKey(item) === inspectedKey);

  const traceQuery = useQuery({
    queryKey: ["inventory", "cabling-workstation", "trace", selected?.endpoint.kind, selected?.endpoint.id],
    enabled: Boolean(selected),
    queryFn: () => {
      if (!selected) throw new Error("missing selected endpoint");
      return traceCablingEndpoint(selected.endpoint);
    },
  });

  const trace = traceQuery.data ?? null;

  const resetFilters = () => {
    setSearch("");
    setEndpointKind("");
    setLinkState("");
    setTraceState("");
    setIssuesOnly(false);
    setSelectedKey(null);
    setInspectedKey(null);
    setMobilePane("find");
    searchRef.current?.focus();
  };

  const selectItem = (item: CablingEndpointItem) => {
    setSelectedKey(endpointKey(item));
    setMobilePane("trace");
    const bar = paneBar.current;
    if (bar?.getClientRects().length) bar.querySelectorAll<HTMLButtonElement>('[role="tab"]')[1]?.focus();
  };

  const inspect = (item: CablingEndpointItem, button: HTMLButtonElement) => {
    inspectorTriggerRef.current = button;
    setInspectedKey(endpointKey(item));
  };

  const statePanel = (() => {
    if (!hasCriteria) {
      return searchTooShort
        ? <WorkstationState icon={Search} title={t("inventory.cablingWorkstation.searchTooShortTitle")} description={t("inventory.cablingWorkstation.searchTooShortDescription")} />
        : <WorkstationState icon={Search} title={t("inventory.cablingWorkstation.startTitle")} description={t("inventory.cablingWorkstation.startDescription")} />;
    }
    if (endpointQuery.isError) {
      return <WorkstationState
        icon={AlertTriangle}
        title={t("inventory.cablingWorkstation.errorTitle")}
        description={t("inventory.cablingWorkstation.errorDescription")}
        actionLabel={t("retry")}
        actionIcon={RefreshCw}
        onAction={() => {
          searchRef.current?.focus();
          void endpointQuery.refetch();
        }}
      />;
    }
    if (!endpointQuery.data) {
      return (
        <FormSection className="flex min-h-0 flex-1 flex-col" contentClassName="flex flex-1 items-center justify-center gap-2 p-6 text-sm text-muted-foreground">
          <Loader2 className="h-4 w-4 motion-safe:animate-spin" aria-hidden="true" />
          <span role="status">{t("loading")}</span>
        </FormSection>
      );
    }
    if (items.length === 0) {
      return <WorkstationState
        icon={Cable}
        title={t("inventory.cablingWorkstation.emptyTitle")}
        description={t("inventory.cablingWorkstation.emptyDescription")}
      />;
    }
    return null;
  })();

  return (
    <div className="@container flex min-h-0 flex-1 flex-col gap-3">
      <PageActions>
          <div className="flex items-center gap-2">
            {hasCriteria && !endpointQuery.isError ? (
              <Button
                type="button"
                variant="outline"
                size="sm"
                className="h-9 gap-1.5"
                disabled={endpointQuery.isFetching || traceQuery.isFetching}
                onClick={() => {
                  void endpointQuery.refetch();
                  if (selected) void traceQuery.refetch();
                }}
              >
                <RefreshCw className={cn("h-3.5 w-3.5", endpointQuery.isFetching && "motion-safe:animate-spin")} />
                {t("refresh")}
              </Button>
            ) : null}
            <Button asChild variant="outline" size="sm" className="h-9">
              <Link to={`/inventory/resources?${inventoryEntityParams("Cables")}`}>{t("inventory.cablingWorkstation.openCables")}</Link>
            </Button>
          </div>
      </PageActions>

      <div className="grid grid-cols-1 gap-2 sm:grid-cols-2 @5xl:flex @5xl:flex-row @5xl:flex-wrap @5xl:items-center">
          <SearchInput
            ref={searchRef}
            value={search}
            onValueChange={setSearch}
            onKeyDown={(event) => {
              if (event.key === "Enter" && selected && !endpointQuery.isError) selectItem(selected);
            }}
            placeholder={t("inventory.cablingWorkstation.filters.search")}
            containerClassName="sm:col-span-2 sm:w-full @5xl:w-72"
          />
        <FilterSelect
          compact
          label={t("inventory.cablingWorkstation.filters.allKinds")}
          value={endpointKind}
          onChange={(value) => setEndpointKind(value as CablingEndpointKind | "")}
          emptyLabel={t("inventory.cablingWorkstation.filters.allKinds")}
          options={ENDPOINT_KINDS.map((kind) => ({ value: kind, label: t(labelKey("inventory.cablingWorkstation.endpointKind", kind)) }))}
        />
        <FilterSelect
          compact
          label={t("inventory.cablingWorkstation.filters.allLinkStates")}
          value={linkState}
          onChange={(value) => setLinkState(value as CablingLinkState | "")}
          emptyLabel={t("inventory.cablingWorkstation.filters.allLinkStates")}
          options={LINK_STATES.map((state) => ({ value: state, label: t(labelKey("inventory.cablingWorkstation.linkState", state)) }))}
        />
        <FilterSelect
          compact
          label={t("inventory.cablingWorkstation.filters.allTraceStates")}
          value={traceState}
          onChange={(value) => setTraceState(value as CablingTraceState | "")}
          emptyLabel={t("inventory.cablingWorkstation.filters.allTraceStates")}
          options={TRACE_STATES.map((state) => ({ value: state, label: t(labelKey("inventory.cablingWorkstation.traceState", state)) }))}
        />
        <div className="flex flex-wrap items-center gap-x-2 sm:col-span-2">
        <label className="flex min-h-9 cursor-pointer items-center gap-2 py-1.5 text-sm [overflow-wrap:anywhere] max-md:min-h-11 pointer-coarse:min-h-11">
          <Checkbox checked={issuesOnly} onCheckedChange={(value) => setIssuesOnly(Boolean(value))} />
          <span>{t("inventory.cablingWorkstation.filters.issuesOnly")}</span>
        </label>
        {(search || hasStructuredFilter) && <Button type="button" variant="ghost" size="sm" className="min-h-9 gap-1.5 max-md:min-h-11 pointer-coarse:min-h-11" onClick={resetFilters}>
          <RotateCcw className="h-3.5 w-3.5" />
          {t("inventory.cablingWorkstation.filters.reset")}
        </Button>}
        </div>
      </div>

      {statePanel ?? (
      <Tabs value={mobilePane} onValueChange={(value) => setMobilePane(value as MobilePane)} className="contents">
        <div ref={paneBar} className="flex flex-wrap items-center gap-2 @5xl:hidden">
          <SectionTabs aria-label={t("inventory.cablingWorkstation.navLabel")} wrapperClassName="min-w-0 grow" items={(["find", "trace"] as const).map((pane) => ({
            value: pane, label: t(`inventory.cablingWorkstation.mobile.${pane}`),
          }))} />
          {selected ? (
          <Button
            type="button"
            variant="outline"
            size="sm"
            className="h-9 shrink-0 gap-1.5"
            aria-haspopup="dialog"
            aria-expanded={inspected === selected}
            onClick={event => inspect(selected, event.currentTarget)}
          >
            <Eye className="h-3.5 w-3.5" />
            {t("inventory.cablingWorkstation.mobile.inspect")}
          </Button>
          ) : null}
        </div>

      <div className="grid min-h-0 flex-1 grid-cols-1 items-start gap-3 @5xl:grid-cols-[minmax(18rem,22rem)_minmax(0,1fr)] @6xl:grid-cols-[minmax(18rem,22rem)_minmax(0,1fr)_minmax(16rem,19rem)]">
        <TabsContent value="find" forceMount tabIndex={-1} className={mobilePane === "find" ? "contents" : "hidden @5xl:contents"}>
        <FormSection title={<output className="tabular-nums">{t("inventory.cablingWorkstation.resultCount", { count: endpointQuery.data?.total })}</output>}>
          <FinderPane
            items={items}
            selectedKey={selected ? endpointKey(selected) : null}
            onSelect={selectItem}
            onInspect={inspect}
          />
        </FormSection>
        </TabsContent>

        <TabsContent value="trace" forceMount tabIndex={-1} className={mobilePane === "trace" ? "contents" : "hidden @5xl:contents"}>
        <FormSection title={t("inventory.cablingWorkstation.trace.title")}>
          <TracePane
            trace={trace}
            selected={selected}
            isLoading={traceQuery.isFetching}
            isError={traceQuery.isError}
            onRetry={() => {
              searchRef.current?.focus();
              void traceQuery.refetch();
            }}
          />
        </FormSection>
        </TabsContent>

        <FormSection title={t("inventory.cablingWorkstation.inspector.title")} className="hidden min-w-0 @5xl:col-span-2 @5xl:block @6xl:col-span-1">
          <Inspector item={selected} trace={trace} />
        </FormSection>
      </div>
      </Tabs>
      )}

      <Sheet open={Boolean(inspected)} onOpenChange={open => { if (!open) setInspectedKey(null); }}>
        <SheetContent
          side="right"
          className="flex w-full flex-col p-0 sm:max-w-md"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            inspectorTriggerRef.current?.focus();
            if (document.activeElement === document.body) searchRef.current?.focus();
          }}
        >
          <DialogHeader className="min-h-[60px] shrink-0 justify-center border-b border-border py-3 pl-4 pr-[60px] max-md:pr-[60px] pointer-coarse:pr-[60px]">
            <SheetTitle>{t("inventory.cablingWorkstation.inspector.title")}</SheetTitle>
            <SheetDescription className="sr-only">{inspected?.endpoint.label}</SheetDescription>
          </DialogHeader>
          <div className="min-h-0 flex-1 overflow-auto p-4">
            {inspected && <Inspector item={inspected} trace={inspected === selected ? trace : null} />}
          </div>
          <SheetFooter className="border-t border-border p-4">
            <Button type="button" variant="outline" onClick={() => setInspectedKey(null)}>
              {t("close")}
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    </div>
  );
};

function WorkstationState(props: ComponentProps<typeof EmptyState>) {
  return (
    <FormSection className="flex min-h-0 flex-1 flex-col" contentClassName="flex flex-1 items-center justify-center">
      <EmptyState {...props} />
    </FormSection>
  );
}

function FinderPane({
  items,
  selectedKey,
  onSelect,
  onInspect,
}: {
  items: CablingEndpointItem[];
  selectedKey: string | null;
  onSelect: (item: CablingEndpointItem) => void;
  onInspect: (item: CablingEndpointItem, button: HTMLButtonElement) => void;
}) {
  const { t } = useTranslation();
  const unavailable = t("inventory.cablingWorkstation.labels.nameUnavailable");
  return (
    <ul aria-label={t("inventory.cablingWorkstation.finder.title")} className="space-y-2">
      {items.map((item) => (
        <li key={endpointKey(item)} className="flex min-w-0 items-center gap-1">
          <button type="button" aria-pressed={selectedKey === endpointKey(item)} onClick={() => onSelect(item)}
            className="flex min-w-0 flex-1 cursor-pointer flex-col items-start gap-1 rounded-md p-2 text-left [overflow-wrap:anywhere] hover:bg-accent/50 aria-pressed:bg-accent aria-pressed:text-accent-foreground">
            <span className="flex w-full flex-wrap items-center justify-between gap-x-2 gap-y-1">
              <span className="text-sm font-semibold">{item.endpoint.label}</span>
              <StatusChip status={stateTone(item.link_state)} label={t(labelKey("inventory.cablingWorkstation.linkState", item.link_state))} />
            </span>
            <span className="text-xs text-muted-foreground">
                {item.parent
                  ? readableName(item.parent.label, unavailable)
                  : t("inventory.cablingWorkstation.labels.noParent")}
            </span>
            <span className="text-xs text-muted-foreground">{endpointLocation(item, unavailable) || t("inventory.cablingWorkstation.labels.noLocation")}</span>
          </button>
          <Button type="button" variant="ghost" size="icon-sm" className="shrink-0" aria-haspopup="dialog"
            aria-label={t("inventory.cablingWorkstation.inspect", { name: item.endpoint.label })}
            onClick={event => onInspect(item, event.currentTarget)}>
            <Eye className="size-4" aria-hidden />
          </Button>
        </li>
      ))}
    </ul>
  );
}

function TracePane({
  trace,
  selected,
  isLoading,
  isError,
  onRetry,
}: {
  trace: CablingTrace | null;
  selected: CablingEndpointItem | null;
  isLoading: boolean;
  isError: boolean;
  onRetry: () => void;
}) {
  const { t } = useTranslation();
  if (!selected) {
    return <EmptyState icon={CircleDot} title={t("inventory.cablingWorkstation.trace.emptyTitle")} description={t("inventory.cablingWorkstation.trace.emptyDescription")} />;
  }
  if (isError) {
    return <EmptyState icon={AlertTriangle} title={t("inventory.cablingWorkstation.trace.errorTitle")} description={t("inventory.cablingWorkstation.trace.errorDescription")} actionLabel={t("retry")} actionIcon={RefreshCw} onAction={onRetry} />;
  }
  if (isLoading && !trace) {
    return <div role="status" className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="size-4 motion-safe:animate-spin" />{t("loading")}</div>;
  }
  if (!trace) return null;
  return (
    <div className="min-w-0 space-y-3">
      <div className="flex flex-wrap items-center gap-2">
        <StatusChip status={stateTone(trace.state)} label={t(labelKey("inventory.cablingWorkstation.traceState", trace.state))} />
        <span className="text-xs text-muted-foreground">
          {t("inventory.cablingWorkstation.trace.summary", {
            hops: trace.summary.hop_count,
            issues: trace.summary.issue_count,
          })}
        </span>
      </div>
      {trace.issues.length > 0 ? (
        <div className="space-y-2">
          {trace.issues.map((issue) => (
            <p key={`${issue.code}:${issue.endpoint?.id ?? issue.message}`} className="text-sm [overflow-wrap:anywhere]">
              {t(labelKey("inventory.cablingWorkstation.issue", issue.code), { defaultValue: issue.message })}
              {issue.endpoint && <span className="block text-muted-foreground">{issue.endpoint.label}</span>}
            </p>
          ))}
        </div>
      ) : null}
      <ol className="space-y-2">
        {trace.segments.length === 0 && !trace.issues.length ? (
          <li className="text-sm text-muted-foreground">
            {t("inventory.cablingWorkstation.trace.noSegments")}
          </li>
        ) : (
          trace.segments.map((segment) => <TraceSegment key={`${segment.index}:${segment.from.id}`} segment={segment} />)
        )}
      </ol>
    </div>
  );
}

function TraceSegment({ segment }: { segment: CablingTraceSegment }) {
  const { t } = useTranslation();
  return (
    <li className="rounded-md border border-border p-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <span className="text-xs font-semibold uppercase text-muted-foreground">
          {segment.index + 1}. {t(labelKey("inventory.cablingWorkstation.traversal", segment.traversal))}
        </span>
        {segment.cable ? (
          <StatusChip
            status="info"
            label={readableName(segment.cable.label, t("inventory.cablingWorkstation.labels.nameUnavailable"))}
          />
        ) : null}
      </div>
      <div className="mt-2 grid gap-2 text-sm sm:grid-cols-[1fr_auto_1fr] sm:items-center">
        <span className="min-w-0 [overflow-wrap:anywhere]">{segment.from.label}</span>
        <span className="text-muted-foreground">→</span>
        <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{segment.to?.label ?? "—"}</span>
      </div>
      {segment.note ? <p className="mt-2 text-xs text-muted-foreground">{segment.note}</p> : null}
    </li>
  );
}

function Inspector({
  item,
  trace,
}: {
  item: CablingEndpointItem | null;
  trace: CablingTrace | null;
}) {
  const { t } = useTranslation();
  if (!item) {
    return <EmptyState icon={Eye} title={t("inventory.cablingWorkstation.inspector.emptyTitle")} description={t("inventory.cablingWorkstation.inspector.emptyDescription")} />;
  }
  const unavailable = t("inventory.cablingWorkstation.labels.nameUnavailable");
  return (
    <div className="min-w-0 space-y-4 [overflow-wrap:anywhere]">
      <div>
        <p className="text-sm font-semibold">{item.endpoint.label}</p>
        <p className="text-xs text-muted-foreground">{t(labelKey("inventory.cablingWorkstation.endpointKind", item.endpoint.kind))}</p>
      </div>
      <dl className="grid grid-cols-1 gap-3 text-sm">
        <Field label={t("inventory.cablingWorkstation.inspector.parent")} value={item.parent ? readableName(item.parent.label, unavailable) : undefined} />
        <Field label={t("inventory.cablingWorkstation.inspector.location")} value={endpointLocation(item, unavailable)} />
        <Field label={t("inventory.cablingWorkstation.inspector.cable")} value={item.cable ? readableName(item.cable.label, unavailable) : undefined} />
        <Field label={t("inventory.cablingWorkstation.inspector.traceState")} value={trace ? t(labelKey("inventory.cablingWorkstation.traceState", trace.state)) : item.trace_state ? t(labelKey("inventory.cablingWorkstation.traceState", item.trace_state)) : undefined} />
      </dl>
      <div className="space-y-2">
        <h3 className="text-sm font-medium text-muted-foreground">{t("inventory.cablingWorkstation.inspector.related")}</h3>
        {item.related_links.length === 0 ? (
          <p className="text-xs text-muted-foreground">{t("inventory.cablingWorkstation.inspector.noRelated")}</p>
        ) : (
          item.related_links.map((link) => link.id && isInventoryEntityKey(link.entity) ? (
            <Link key={`${link.entity}:${link.id}`} to={inventoryResourceEditPath(link.entity, link.id)}
              className="flex min-h-9 w-fit max-w-full items-center text-sm font-medium underline underline-offset-4 pointer-coarse:min-h-11">
              {readableName(link.label, unavailable)}
            </Link>
          ) : <p key={`${link.entity}:${link.id}`} className="text-sm">{readableName(link.label, unavailable)}</p>)
        )}
      </div>
    </div>
  );
}

function Field({ label, value }: { label: string; value?: string | null }) {
  return (
    <div>
      <dt className="text-muted-foreground">{label}</dt>
      <dd className="mt-1 font-medium">{value || "—"}</dd>
    </div>
  );
}

export default CablingWorkstation;
