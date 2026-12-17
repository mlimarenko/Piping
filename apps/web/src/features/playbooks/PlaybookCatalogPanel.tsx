import { useId, useLayoutEffect, useRef, useState } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, ChevronRight, X } from "lucide-react";
import { surfaceAccess } from "@/app/access";
import { ApiError } from "@/shared/api/client";
import { usePermissions, type PermissionsValue } from "@/shared/auth/permissionsContext";
import { useDebouncedValue } from "@/shared/hooks/useDebouncedValue";
import { useSearchParam } from "@/shared/search/useSearchParam";
import { useTablePageSize } from "@/shared/hooks/useTablePageSize";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { cn } from "@/shared/lib/utils";
import DataTable, { type Column } from "@/shared/ui-shared/DataTable";
import { Hint } from "@/shared/ui-shared/Hint";
import PageState from "@/shared/ui-shared/PageState";
import SearchInput from "@/shared/ui-shared/SearchInput";
import SectionTabs from "@/shared/ui-shared/SectionTabs";
import { useCollectionPreviewFocus } from "@/shared/ui-shared/useCollectionPreviewFocus";
import { ActionGroup } from "@/shared/ui-primitives/action-group";
import { Button } from "@/shared/ui-primitives/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/shared/ui-primitives/dropdown-menu";
import { Tabs, TabsContent } from "@/shared/ui-primitives/tabs";
import { Badge } from "@/shared/ui-primitives/badge";
import { listPlaybookCatalog, type CatalogSubset, type PlaybookCatalogItem } from "./api";
import { PLAYBOOK_TAB_ROUTES, playbookJobRunHistoryHref } from "./playbookNavigation";
import { playbookReturnEntryState, withPlaybookReturn } from "./playbookDetailRoutes";
import { jobTemplateEditorEditHref, projectEditorNewForSourceHref, scheduleEditorNewHref } from "./playbookEditorRoutes";
import { projectFilesHref, projectSectionHref } from "./projectRoutes";
import ManagedLaunchPreparation from "./ManagedLaunchPreparation";
import { PlaybookLaunchFrame } from "./PlaybookLaunchDialog";

const MAX_OFFSET = 0xFFFF_FFFF; // The catalog API accepts a u32 offset.

const statusVariant = {
  configured: "status-active",
  requires_setup: "status-neutral",
  disabled: "status-neutral",
  read_access_required: "status-staging",
  unavailable: "status-staging",
} as const;

/**
 * Product-authored playbooks ship with long upstream descriptions. The catalogue
 * shows one short, already-translated sentence for a known slug and keeps the
 * exact API text for anything the product did not author.
 */
const KNOWN_DESCRIPTIONS: Record<string, string> = {
  "bounded-diagnostics-collection": "playbooks.catalog.knownDescription.boundedDiagnostics",
  "x509-certificate-inspection": "playbooks.catalog.knownDescription.x509CertificateInspection",
  "read-only-service-health": "playbooks.catalog.knownDescription.readOnlyServiceHealth",
  "system-auto-update-inventory": "playbooks.catalog.knownDescription.autoUpdateInventory",
  "system-exporter-discovery": "playbooks.catalog.knownDescription.exporterDiscovery",
};

function catalogDescription(item: PlaybookCatalogItem, t: TFunction) {
  const key = (item.source === "system" || item.source === "example") && item.slug
    ? KNOWN_DESCRIPTIONS[item.slug] : undefined;
  return key ? t(key) : item.description?.trim();
}

function CatalogStatus({ configuration }: { configuration: PlaybookCatalogItem["configuration"] }) {
  const { t } = useTranslation();
  return <Badge variant={statusVariant[configuration.status]} className="max-w-full whitespace-normal rounded-md">
    {t(`playbooks.catalog.status.${configuration.status}`)}
  </Badge>;
}

function executable(permissions: PermissionsValue) {
  return permissions.can("EXECUTE", "PLAYBOOK_JOB_TEMPLATE") && permissions.can("EXECUTE_NATIVE", "PLAYBOOK_JOB_TEMPLATE");
}

function preparation(item: PlaybookCatalogItem, permissions: PermissionsValue) {
  return item.configuration.status === "configured" && item.template_id && item.revision && executable(permissions)
    ? { templateId: item.template_id, projectId: item.project_id, revisionId: item.revision.id } : null;
}

function CatalogItemDetails({ item, onPrepare, returnHref, stalePreparation, compact }: Readonly<{
  item: PlaybookCatalogItem;
  onPrepare?: () => void;
  returnHref: string;
  stalePreparation: boolean;
  compact: boolean;
}>) {
  const { t } = useTranslation();
  const permissions = usePermissions();
  const { can } = permissions;
  const status = item.configuration.status;
  const templateId = item.template_id;
  const description = catalogDescription(item, t);
  const actionSize = compact ? "lg" : "default";
  const canOpenFiles = Boolean(item.revision) && can("READ", "PLAYBOOK_PROJECT_REVISION");
  const sourceHref = canOpenFiles ? (item.source === "git"
    ? projectSectionHref(item.project_id, "source") : projectFilesHref(item.project_id)) : null;
  const sourceLabel = item.source === "git" ? "gitSource" : "files";
  const configureHref = templateId && can("UPDATE", "PLAYBOOK_JOB_TEMPLATE")
    ? withPlaybookReturn(jobTemplateEditorEditHref(templateId), returnHref) : null;
  const explanation = item.configuration.status === "unavailable"
    ? t(`playbooks.catalog.unavailable.${item.configuration.reason}`)
    : status === "disabled" && !configureHref ? t("playbooks.catalog.explanation.disabledNoRights")
      : status !== "configured" ? t(`playbooks.catalog.explanation.${status}`) : undefined;
  const environmentMissing = item.configuration.status === "unavailable" &&
    (item.configuration.reason === "execution_environment_not_configured" || item.configuration.reason === "execution_environment_unavailable");
  const canOpenEnvironment = environmentMissing && surfaceAccess.playbookExecutionEnvironments(permissions);
  const environmentHref = canOpenEnvironment ? PLAYBOOK_TAB_ROUTES["execution-environments"] : null;
  const historyHref = templateId && surfaceAccess.playbookRuns(permissions)
    ? playbookJobRunHistoryHref(templateId) : null;
  const scheduleHref = templateId && status === "configured" && executable(permissions) && can("CREATE", "PLAYBOOK_SCHEDULE")
    ? withPlaybookReturn(scheduleEditorNewHref(templateId), returnHref) : null;
  const primaryHref = status === "disabled" ? configureHref
    : environmentMissing ? environmentHref ?? configureHref : null;
  // The card entry stays the editor's return target, so its Back can pop to it
  // instead of pushing a duplicate that leaves the closed editor in history.
  const returnEntryState = playbookReturnEntryState(returnHref);
  const links = [
    { href: scheduleHref, label: t("playbooks.scheduleDraft.createAction"), state: returnEntryState },
    { href: historyHref, label: t("playbooks.catalog.history"), state: undefined },
    { href: sourceHref && withPlaybookReturn(sourceHref, returnHref), label: t(`playbooks.catalog.${sourceLabel}`), state: returnEntryState },
    { href: configureHref, label: t("playbooks.catalog.editJob"), state: returnEntryState },
  ].flatMap(({ href, label, state }) => href && href !== primaryHref ? [{ href, label, state }] : []);

  return <>
    <div className="flex flex-wrap items-center gap-2">
      <CatalogStatus configuration={item.configuration} />
      {(item.source === "system" || item.source === "example") &&
        <span className="text-xs text-muted-foreground">{t(`playbooks.catalog.source.${item.source}`)}</span>}
    </div>
    {description && <p className="text-sm [overflow-wrap:anywhere]">{description}</p>}
    {explanation && <p className="text-sm text-muted-foreground">{explanation}</p>}
    {stalePreparation && <p role="alert" className="text-sm text-status-warning">{t("playbooks.catalog.prepareAgain")}</p>}
    {status === "configured" && !executable(permissions) && <p className="text-sm text-muted-foreground">{t("playbooks.catalog.noExecute")}</p>}
    {onPrepare ? <Button data-catalog-prepare size={actionSize} onClick={onPrepare}>{t("playbooks.catalog.prepare")}</Button>
      : primaryHref && <Button asChild size={actionSize}>
        <Link to={primaryHref} state={primaryHref === configureHref ? returnEntryState : undefined}>{t(primaryHref === environmentHref ? "playbooks.catalog.openEnvironments" : "playbooks.catalog.editJob")}</Link>
      </Button>}
    {links.length > 0 && <ActionGroup className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,8.75rem),1fr))] gap-x-3 gap-y-1">
      {links.map(({ href, label, state }) => <Button key={href} asChild variant="link" size={actionSize}
        className="justify-start whitespace-normal px-0 text-left font-medium text-foreground hover:text-primary">
        <Link to={href} state={state}>{label}</Link>
      </Button>)}
    </ActionGroup>}
  </>;
}

export default function PlaybookCatalogPanel() {
  const { t } = useTranslation();
  const permissions = usePermissions();
  const navigate = useNavigate();
  const location = useLocation();
  const historyState: unknown = location.state;
  const compact = useIsMobile();
  const [params, setParams] = useSearchParams();
  const source: CatalogSubset = params.get("source") === "own" ? "own" : "builtin";
  const { search, searchField } = useSearchParam("search", "page", "item", "prepare");
  const submittedSearch = useDebouncedValue(search.trim());
  const pageSizePreference = useTablePageSize();
  const limit = pageSizePreference.value;
  const pageNumber = Number(params.get("page"));
  const page = Number.isInteger(pageNumber) && pageNumber >= 1 && (pageNumber - 1) * limit <= MAX_OFFSET
    ? pageNumber - 1 : 0;
  const selectedId = params.get("item");
  const openedFromList = selectedId !== null && typeof historyState === "object" && historyState !== null
    && "openedCatalogItem" in historyState && historyState.openedCatalogItem === selectedId;
  const listAnchor = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const detail = useRef<HTMLElement>(null);
  const previousSelection = useRef<string | null>(null);
  const headingId = useId();
  const [launchBusy, setLaunchBusy] = useState(false);
  const { capture, restoreFocus } = useCollectionPreviewFocus(listAnchor);
  const catalog = useQuery({
    queryKey: ["playbooks", "catalog", permissions.scopeKey, source, submittedSearch, limit, page],
    queryFn: ({ signal }) => listPlaybookCatalog({ source, search: submittedSearch || undefined, limit, offset: page * limit }, signal),
    retry: false,
    gcTime: 0,
    refetchOnWindowFocus: false,
    enabled: !pageSizePreference.isLoading,
  });

  const setPage = (index: number) => {
    setParams(previous => {
      const next = new URLSearchParams(previous);
      next.delete("item");
      next.delete("prepare");
      if (index > 0) next.set("page", String(index + 1));
      else next.delete("page");
      return next;
    }, { preventScrollReset: true });
  };
  const changeSource = (next: CatalogSubset) => {
    if (next === source) return;
    setParams(previous => {
      const nextParams = new URLSearchParams(previous);
      if (next === "own") nextParams.set("source", "own");
      else nextParams.delete("source");
      nextParams.delete("page");
      nextParams.delete("item");
      nextParams.delete("prepare");
      return nextParams;
    }, { preventScrollReset: true });
  };
  const select = (item: PlaybookCatalogItem, opener: HTMLElement) => {
    capture(opener);
    if (item.id === selectedId) {
      heading.current?.focus();
      return;
    }
    const next = new URLSearchParams(params);
    next.set("item", item.id);
    next.delete("prepare");
    setParams(next, {
      replace: selectedId !== null, preventScrollReset: true,
      state: !selectedId || openedFromList ? { openedCatalogItem: item.id } : null,
    });
  };
  const closeCard = () => {
    if (openedFromList) {
      void navigate(-1);
      return;
    }
    const next = new URLSearchParams(params);
    next.delete("item");
    next.delete("prepare");
    setParams(next, { replace: true, preventScrollReset: true });
  };

  const waiting = catalog.isPending || catalog.isFetching || submittedSearch !== search.trim();
  const data = catalog.isError ? undefined : catalog.data;
  const unavailable = data?.builtin_unavailable;
  const showDetails = selectedId && !catalog.isError && !unavailable;
  const items = waiting || unavailable ? [] : data?.items ?? [];
  const selected = selectedId ? items.find(item => item.id === selectedId) : undefined;
  const expectedRevisionId = params.get("prepare");
  const availablePreparation = selected ? preparation(selected, permissions) : null;
  const prepared = expectedRevisionId === availablePreparation?.revisionId ? availablePreparation : null;
  const stalePreparation = expectedRevisionId !== null && availablePreparation !== null && prepared === null;
  const setPreparing = (revisionId: string | null) => {
    const next = new URLSearchParams(params);
    if (revisionId !== null) next.set("prepare", revisionId);
    else next.delete("prepare");
    setParams(next, { replace: true, preventScrollReset: true, state: historyState });
  };
  const visibleSelectionId = selected?.id;
  useLayoutEffect(() => {
    const previous = previousSelection.current;
    previousSelection.current = selectedId;
    const targetId = visibleSelectionId ?? (selectedId === null ? previous : null);
    const row = [...(list.current?.querySelectorAll<HTMLElement>("[data-catalog-item]") ?? [])]
      .find(marker => marker.dataset.catalogItem === targetId)?.closest("tr");
    if (selectedId) {
      if (row) capture(row);
      if (previous !== selectedId || document.activeElement === document.body) heading.current?.focus();
    } else if (previous && !list.current?.contains(document.activeElement)) {
      if (row) {
        row.scrollIntoView?.({ block: "nearest", inline: "nearest" });
        capture(row);
      }
      restoreFocus();
    }
  }, [capture, restoreFocus, selectedId, visibleSelectionId]);
  const denied = catalog.error instanceof ApiError && catalog.error.status === 403;
  const reload = <Button variant="outline" size={compact ? "lg" : "default"} onClick={() => void catalog.refetch()}>{t("retry")}</Button>;
  const empty = unavailable ? <PageState kind="error" title={t("playbooks.catalog.loadFailed")}
    description={t(`playbooks.catalog.unavailable.${unavailable}`)} action={reload} />
    : search.trim() && !data?.total ? <PageState kind="empty" title={t("playbooks.catalog.noMatches")} />
    : page > 0 && !items.length ? <PageState kind="empty" title={t("playbooks.catalog.pageGone")}
      action={<Button variant="outline" size={compact ? "lg" : "default"} onClick={() => setPage(0)}>{t("playbooks.catalog.firstPage")}</Button>} />
    : <PageState kind="empty" title={t(source === "own" ? "playbooks.catalog.emptyOwn" : "playbooks.catalog.emptyBuiltin")} />;

  const columns: Column<PlaybookCatalogItem>[] = [{
    key: "name", label: t("playbooks.catalog.item"), className: "whitespace-normal",
    render: item => {
      const description = catalogDescription(item, t);
      const current = item.id === selectedId;
      return <div data-catalog-item={item.id} className="flex min-w-0 items-center justify-between gap-3">
        <div className={cn("min-w-0 flex-1 [overflow-wrap:anywhere]", current && "-ml-2 border-l-2 border-primary pl-1.5")}>
          <span className={cn("font-medium", current && "font-semibold")}>{item.name}</span>
          {description && <p className="mt-0.5 line-clamp-2 text-xs leading-relaxed text-muted-foreground">{description}</p>}
          <div className="mt-2 flex flex-wrap items-center gap-2 text-xs text-muted-foreground @[36rem]/catalog-list:hidden">
            <span>{t(`playbooks.catalog.source.${item.source}`)}</span>
            <CatalogStatus configuration={item.configuration} />
          </div>
        </div>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground @[36rem]/catalog-list:hidden" aria-hidden />
      </div>;
    },
  }, {
    key: "source", label: t("playbooks.catalog.sourceLabel"), className: "whitespace-normal @max-[36rem]/catalog-list:hidden",
    render: item => t(`playbooks.catalog.source.${item.source}`),
  }, {
    key: "configuration", label: t("status"), className: "whitespace-normal @max-[36rem]/catalog-list:hidden",
    render: item => (
      <div className="flex min-w-0 items-center justify-between gap-2">
        <div className="min-w-min"><CatalogStatus configuration={item.configuration} /></div>
        <ChevronRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
      </div>
    ),
  }];
  const searchLabel = t(source === "own" ? "playbooks.catalog.searchOwn" : "playbooks.catalog.searchBuiltin");
  const canCreateProject = source === "own" && permissions.can("CREATE", "PLAYBOOK_PROJECT");
  const canAuthor = canCreateProject && permissions.can("CREATE", "PLAYBOOK_PROJECT_REVISION");
  const canConnectGit = canCreateProject &&
    permissions.can("UPDATE", "PLAYBOOK_PROJECT") && permissions.can("EXECUTE_NATIVE", "PLAYBOOK_PROJECT") &&
    permissions.can("READ", "PLAYBOOK_EXECUTION_ENVIRONMENT");
  const returnHref = location.pathname + location.search;
  const returnEntryState = playbookReturnEntryState(returnHref);
  const createItems = [
    ...(canAuthor ? [{ href: projectEditorNewForSourceHref("editable", returnHref), label: t("playbooks.author.create"), state: returnEntryState }] : []),
    ...(canConnectGit ? [{ href: projectEditorNewForSourceHref("git", returnHref), label: t("playbooks.gitSource.connect"), state: returnEntryState }] : []),
  ];
  const createVariant = showDetails ? "outline" : "default";
  const toolbar = <>
    <SearchInput ref={listAnchor} {...searchField} containerClassName="@max-[30rem]/catalog-list:grow"
      clearLabel={t("playbooks.catalog.clearSearch")} placeholder={searchLabel} />
    {createItems.length > 1 ? <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <Button variant={createVariant} className="ml-auto @max-[30rem]/catalog-list:w-full">
          {t("create")}<ChevronDown aria-hidden />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        {createItems.map(({ href, label, state }) => <DropdownMenuItem key={href} asChild><Link to={href} state={state}>{label}</Link></DropdownMenuItem>)}
      </DropdownMenuContent>
    </DropdownMenu> : createItems.map(({ href, label, state }) => (
      <Button asChild key={href} variant={createVariant} className="ml-auto @max-[30rem]/catalog-list:w-full">
        <Link to={href} state={state}>{label}</Link>
      </Button>
    ))}
  </>;

  const table = <DataTable className="min-h-0 flex-1 rounded-none bg-transparent" columns={columns} data={items} getRowKey={item => item.id}
    onRowClick={select} selectedRow={selected} virtualizeRows={false} loading={waiting} emptyState={empty}
    error={catalog.error} errorDescription={catalog.isError ? t(denied ? "playbooks.catalog.denied" : "playbooks.catalog.loadFailed") : undefined}
    onRetry={denied ? undefined : () => void catalog.refetch()}
    toolbar={toolbar}
    pagination={data && !unavailable && (data.total > limit || page > 0) && (items.length > 0 || page === 0)
      ? { page, pageSize: limit, total: data.total, compact, onPageChange: setPage,
        onPageSizeChange: (size) => { pageSizePreference.setValue(size); setPage(0); } }
      : undefined} />;

  return <div className="@container/catalog flex min-h-0 min-w-0 flex-1 gap-4">
    <section ref={list} aria-label={t("playbooks.catalog.list")} className={cn("@container/catalog-list flex min-h-0 min-w-0 flex-1 flex-col", showDetails && "@max-[62rem]/catalog:hidden")}>
      <Tabs value={source} onValueChange={value => changeSource(value as CatalogSubset)}
        className="flex min-h-0 min-w-0 flex-1 flex-col">
        <SectionTabs aria-label={t("playbooks.catalog.sources")} items={[
          { value: "builtin", label: t("playbooks.catalog.builtin") },
          { value: "own", label: t("playbooks.catalog.own") },
        ]} />
        <TabsContent value="builtin" className="flex min-h-0 flex-1 flex-col overflow-hidden p-0">
          {source === "builtin" ? table : null}
        </TabsContent>
        <TabsContent value="own" className="flex min-h-0 flex-1 flex-col overflow-hidden p-0">
          {source === "own" ? table : null}
        </TabsContent>
      </Tabs>
    </section>
    {showDetails && <section ref={detail} aria-labelledby={headingId} className="min-w-0 w-full shrink-0 space-y-3 self-start @[62rem]/catalog:w-[22rem] @[62rem]/catalog:border-l @[62rem]/catalog:border-border @[62rem]/catalog:pl-4"
      onKeyDown={event => {
        if (event.key === "Escape" && !event.defaultPrevented && !launchBusy) { event.preventDefault(); closeCard(); }
      }}>
      <div className="flex min-w-0 flex-col items-start gap-2 @[62rem]/catalog:flex-row @[62rem]/catalog:justify-between">
        <Hint content={t("playbooks.catalog.backToCatalog")}>
          <Button type="button" variant="ghost" size="sm" className="-ml-2 shrink-0 text-muted-foreground @[62rem]/catalog:order-last @[62rem]/catalog:ml-0 @[62rem]/catalog:-mt-1 @[62rem]/catalog:w-8 @[62rem]/catalog:px-0" onClick={closeCard}>
            <ArrowLeft className="@[62rem]/catalog:hidden" aria-hidden /><X className="hidden @[62rem]/catalog:block" aria-hidden />
            <span className="@[62rem]/catalog:sr-only">{t("playbooks.catalog.backToCatalog")}</span>
          </Button>
        </Hint>
        <h2 id={headingId} ref={heading} tabIndex={-1} className="min-w-0 scroll-m-2 rounded-sm text-lg font-semibold [overflow-wrap:anywhere] focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-current">
          {selected?.name ?? t(waiting ? "loading" : "playbooks.catalog.noLongerVisible")}
        </h2>
      </div>
      {selected ? <CatalogItemDetails item={selected} compact={compact}
          stalePreparation={stalePreparation}
          onPrepare={availablePreparation ? () => setPreparing(availablePreparation.revisionId) : undefined}
          returnHref={returnHref} /> : !waiting && <p className="text-sm text-muted-foreground">{t("playbooks.catalog.noLongerVisibleHint")}</p>}
    </section>}
    {prepared && <PlaybookLaunchFrame open busy={launchBusy} onOpenChange={open => { if (!open) setPreparing(null); }}
      returnFocus={() => detail.current?.querySelector<HTMLElement>("[data-catalog-prepare]") ?? heading.current}>
      <ManagedLaunchPreparation {...prepared} returnHref={returnHref} onBusyChange={setLaunchBusy} onBack={() => setPreparing(null)} onRefresh={() => {
        setPreparing(null);
        void catalog.refetch();
      }} />
    </PlaybookLaunchFrame>}
  </div>;
}
