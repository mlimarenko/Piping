import { useId, useMemo, useRef, useState } from "react";
import { useWorkspaceWidth } from "@/shared/ui-shared/useWorkspaceWidth";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { Download, List, Network, Plus, SlidersHorizontal } from "lucide-react";
import { useApiMutation } from "@/shared/api/hooks";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { Button } from "@/shared/ui-primitives/button";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/shared/ui-primitives/dropdown-menu";
import ConfirmDeleteDialog from "@/shared/ui-shared/ConfirmDeleteDialog";
import { Popover, PopoverContent, PopoverTrigger } from "@/shared/ui-primitives/popover";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from "@/shared/ui-primitives/dialog";
import PageChrome from "@/shared/ui-shared/PageChrome";
import { Sheet, SheetContent, SheetDescription, SheetTitle, SheetTrigger } from "@/shared/ui-primitives/sheet";
import RowActions from "@/shared/ui-shared/RowActions";
import { useInventoryRowActionFocus } from "./useInventoryRowActionFocus";
import { useCollectionPreviewFocus } from "@/shared/ui-shared/useCollectionPreviewFocus";
import SearchInput from "@/shared/ui-shared/SearchInput";
import FilterSelect from "@/shared/ui-shared/FilterSelect";
import DataflowCatalogSelect from "./DataflowCatalogSelect";
import SectionLinks from "@/shared/ui-shared/SectionLinks";
import SurfaceCard from "@/shared/ui-shared/SurfaceCard";
import PageState from "@/shared/ui-shared/PageState";
import DataTable, { type Column } from "@/shared/ui-shared/DataTable";
import { CatalogNameButton } from "@/shared/ui-shared/CatalogNameButton";
import { EndpointSummary, FlowStatus, FlowTraffic } from "./DataflowConnection";
import { DATAFLOW_ENDPOINTS, endpointDisplayName } from "./dataflowEndpoints";
import { bulkDataflows, dataflowEndpoints, deleteDataflow, listDataflows, updateDataflow } from "./dataflows-api";
import type { Dataflow, DataflowBulkAction, DataflowTransport } from "./dataflows-api";
import { dataflowGroupDescendants, listApplications, listDataflowGroups } from "./dataflowCatalog-api";
import { inventoryResourceOptionsQuery } from "./resourceOptions";
import DataflowPolicyPanel from "./DataflowPolicyPanel";
import DataflowDetail from "./DataflowDetail";
import { dataflowCatalogEditPath } from "./dataflowCatalogRoutes";
import { useDataflowCatalogParams } from "./useDataflowCatalogParams";
import { useCatalogRows } from "./useCatalogRows";
import DataflowExplorer, { type DataflowExplorerContextChange } from "./DataflowExplorer";
import DataflowCatalogNav from "./DataflowCatalogNav";
import type { DataflowView } from "./dataflowVisualization";
import { FLOW_STATUSES, parseDataflowNeighborPage, transportLabel } from "./dataflowVisualization";
import SavedFiltersBar from "./components/inventory/SavedFiltersBar";
import { dataflowContextToQueryAst, queryAstToDataflowParams } from "./savedFilters";

const VIEWS = ["topology", "list"] as const;
const TRANSPORTS: DataflowTransport[] = ["any", "tcp", "udp", "tcp_udp", "sctp", "icmp", "icmpv6"];
const CLEAR_VALUE = "__none__";

export default function DataflowsPage() {
  const { t } = useTranslation();
  const searchInput = useRef<HTMLInputElement>(null);
  const { workspace, workspaceWidth } = useWorkspaceWidth();
  const stacked = workspaceWidth !== null && workspaceWidth < 1100;
  const { can } = usePermissions();
  const qc = useQueryClient();
  const { triggerProps, restoreFocus } = useInventoryRowActionFocus();
  const previewFocus = useCollectionPreviewFocus(searchInput);
  const bulkFocus = useCollectionPreviewFocus(searchInput);
  const moveDescriptionId = useId();
  const { params, search, searchField, focusUnavailable, target: catalogTarget, changeParams } = useDataflowCatalogParams();
  const focusedNode = params.get("focus");
  const neighborPage = parseDataflowNeighborPage(params.get("page"));
  const requestedView = params.get("view");
  const invalidView = requestedView !== null && !VIEWS.includes(requestedView as (typeof VIEWS)[number]);
  const view: DataflowView = !invalidView && requestedView ? requestedView as DataflowView : "topology";
  const status = params.get("status") ?? "all";
  const invalidStatus = !["all", ...FLOW_STATUSES].includes(status);
  const application = params.get("application") ?? "";
  const group = params.get("group") ?? "";
  const transport = params.get("transport") ?? "";
  const tag = params.get("tag") ?? "";
  const invalidTransport = !!transport && !TRANSPORTS.includes(transport as DataflowTransport);
  const endpointType = params.get("endpointType");
  const endpointId = params.get("endpointId");
  const endpointSide = params.get("endpointSide") ?? "any";
  const endpointTagObjectType = params.get("endpointTagObjectType") ?? "";
  const validEndpointSide = ["any", "source", "destination"].includes(endpointSide);
  const validEndpointTagScope = !endpointTagObjectType || ["dcim.device", "virtualization.virtualmachine"].includes(endpointTagObjectType);
  const hasEndpointFilter = endpointType !== null || endpointId !== null;
  const validEndpointFilter = !!endpointType && Object.hasOwn(DATAFLOW_ENDPOINTS, endpointType) && !!endpointId && validEndpointSide && validEndpointTagScope && (!endpointTagObjectType || endpointType === "extras.tag");
  const changeTopologyContext: DataflowExplorerContextChange = (changes, options) => {
    const next: Record<string, string | null> = {};
    if (changes.focus !== undefined) next.focus = changes.focus;
    if (changes.page !== undefined) next.page = changes.page === null ? null : String(changes.page);
    if (Object.keys(next).length > 0) {
      changeParams(next, options?.replace ?? false, options?.focusUnavailable ? { topologyFocusUnavailable: true } : undefined);
    }
  };
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const [bulkDialog, setBulkDialog] = useState<{ action: "move" | "delete"; selection: ReadonlySet<string> } | null>(null);
  const [moveGroup, setMoveGroup] = useState("");
  const [moveApplication, setMoveApplication] = useState("");
  const [bulkResult, setBulkResult] = useState<number | null>(null);
  const policyParam = params.get("policy") === "1";
  const [policyOpen, setPolicyOpen] = useState(policyParam);
  const [lastPolicyParam, setLastPolicyParam] = useState(policyParam);
  if (lastPolicyParam !== policyParam) {
    setLastPolicyParam(policyParam);
    if (policyParam) setPolicyOpen(true);
  }
  const { query: flows, items, target, setTargetId } = useCatalogRows(["inventory", "dataflows", "list"], listDataflows);
  const resetMove = () => {
    setMoveGroup("");
    setMoveApplication("");
  };
  const changeSelection = (keys: Set<string>) => {
    setSelectedKeys(keys);
    setBulkDialog(null);
    resetMove();
  };
  const selectedIds = useMemo(() => selectedKeys.size
    ? items.filter(flow => selectedKeys.has(flow.id)).map(flow => flow.id) : [], [items, selectedKeys]);
  // A refusal suspends the selection; only a successful read can remove missing rows.
  if (!flows.isSuccess && bulkDialog) setBulkDialog(null);
  if (flows.isSuccess && selectedIds.length !== selectedKeys.size) changeSelection(new Set(selectedIds));
  const [retryingFlows, setRetryingFlows] = useState(false);
  const retryFlows = async (trigger: HTMLButtonElement) => {
    if (retryingFlows) return;
    setRetryingFlows(true);
    try {
      const result = await flows.refetch();
      if (result.isSuccess && document.activeElement === trigger) searchInput.current?.focus({ preventScroll: true });
    } finally {
      setRetryingFlows(false);
    }
  };
  const applications = useQuery({ queryKey: ["inventory", "applications", "list"], queryFn: () => listApplications() });
  const groups = useQuery({ queryKey: ["inventory", "dataflow-groups", "list"], queryFn: () => listDataflowGroups() });
  const topologyResultSettled = search === searchField.value && flows.isSuccess && flows.fetchStatus === "idle"
    && (!group || (groups.isSuccess && groups.fetchStatus === "idle"));
  const tags = useQuery(inventoryResourceOptionsQuery("Tags"));
  const currentApplications = applications.isSuccess ? applications.data : undefined;
  const currentGroups = groups.isSuccess ? groups.data : undefined;
  const currentTags = tags.isSuccess ? tags.data.items : undefined;
  const applicationNames = useMemo(() => new Map(currentApplications?.map(item => [item.id, item.name])), [currentApplications]);
  const groupNames = useMemo(() => new Map(currentGroups?.map(item => [item.id, item.name])), [currentGroups]);
  const groupFilterIds = useMemo(() => group ? dataflowGroupDescendants(currentGroups ?? [], group) : null, [group, currentGroups]);
  const tagNames = useMemo(() => new Map(currentTags?.map(item => [item.id, item.name])), [currentTags]);
  const invalidApplication = !!application && applications.isSuccess && !applicationNames.has(application);
  const invalidGroup = !!group && groups.isSuccess && !groupNames.has(group);
  const invalidTag = !!tag && tags.isSuccess && !tagNames.has(tag);
  const invalidFilter = invalidTransport || invalidApplication || invalidGroup || invalidTag || (hasEndpointFilter && !validEndpointFilter);
  const activeFilterCount = [application, group, transport, tag, status !== "all" ? status : ""].filter(Boolean).length;
  const applicationOptions = Array.from(applicationNames, ([value, label]) => ({ value, label }));
  const groupOptions = Array.from(groupNames, ([value, label]) => ({ value, label }));
  const filterControls = <div className="grid grid-cols-1 gap-3">
    <FilterSelect label={t("dataflows.applicationFilter")} value={application} onChange={value => changeParams({ application: value || null })}
      emptyLabel={t("dataflows.allApplications")} options={applicationOptions} />
    <FilterSelect label={t("dataflows.groupFilter")} value={group} onChange={value => changeParams({ group: value || null })}
      emptyLabel={t("dataflows.allGroups")} options={groupOptions} />
    <FilterSelect label={t("dataflows.transportFilter")} value={transport} onChange={value => changeParams({ transport: value || null })}
      emptyLabel={t("dataflows.allTransports")} options={TRANSPORTS.map(value => ({ value, label: transportLabel(value, t) }))} />
    <FilterSelect label={t("dataflows.effectiveStatusFilter")} value={status} onChange={value => changeParams({ status: value === "all" ? null : value })}
      options={[{ value: "all", label: t("dataflows.allStatuses") }, ...FLOW_STATUSES.map(value => ({ value, label: t(`dataflows.statuses.${value}`) }))]} />
    <FilterSelect label={t("dataflows.tagFilter")} value={tag} onChange={value => changeParams({ tag: value || null })}
      emptyLabel={t("dataflows.allTags")} options={Array.from(tagNames, ([value, label]) => ({ value, label }))} />
    {activeFilterCount > 0 && <Button size="sm" variant="ghost" className="self-start md:self-auto" onClick={() => changeParams({ application: null, group: null, transport: null, status: null, tag: null })}>{t("resetFilters")}</Button>}
  </div>;
  const refresh = async () => {
    await qc.invalidateQueries({ queryKey: ["inventory", "dataflows"] });
    await qc.invalidateQueries({ queryKey: ["inventory", "dataflow-policy"] });
  };
  const disable = useApiMutation({ mutationFn: (flow: Dataflow) => updateDataflow(flow.id, { status: "disabled" }), onSuccess: refresh });
  const remove = useApiMutation({ mutationFn: deleteDataflow, onSuccess: async () => { setTargetId(null); await refresh(); } });
  const bulk = useApiMutation({
    mutationFn: (body: DataflowBulkAction) => bulkDataflows(body),
    onSuccess: async result => {
      setBulkResult(result.affected.length);
      changeSelection(new Set());
      changeParams({ flow: null }, true);
      await refresh();
    },
  });
  const runBulk = (body: DataflowBulkAction) => { bulk.reset(); setBulkResult(null); bulk.mutate(body); };
  const openBulkDialog = (action: "move" | "delete", trigger: HTMLButtonElement) => {
    bulkFocus.capture(trigger);
    bulk.reset();
    setBulkDialog({ action, selection: selectedKeys });
  };
  const closeBulkDialog = () => {
    if (bulk.isPending) return;
    if (bulkDialog?.action === "move") resetMove();
    setBulkDialog(null);
    bulk.reset();
  };
  const bulkTooLarge = selectedIds.length > 1000;
  const canUpdate = can("UPDATE", "INVENTORY");
  const canDelete = can("DELETE", "INVENTORY");
  const canCreate = can("CREATE", "INVENTORY");
  const selectable = canUpdate || canDelete;
  const rows = items.filter(flow =>
    (status === "all" || flow.effective_status === status) &&
    (!application || flow.application_id === application) &&
    (!group || !!groupFilterIds?.has(flow.group_id ?? "")) &&
    (!transport || flow.transport === transport) &&
    (!tag || flow.effective_tags.includes(tag)) &&
    (!hasEndpointFilter || validEndpointFilter && (endpointSide === "source" ? flow.sources : endpointSide === "destination" ? flow.destinations : dataflowEndpoints(flow))
      .some(endpoint => endpoint.object_type === endpointType && endpoint.object_id === endpointId && (!endpointTagObjectType || endpoint.object_type === "extras.tag" && endpoint.tag_object_type === endpointTagObjectType))) &&
    [flow.name, transportLabel(flow.transport, t), ...(flow.destination_ports ?? []).map(String), ...(flow.source_ports ?? []).map(String), ...dataflowEndpoints(flow).map(endpoint => endpointDisplayName(endpoint, t))]
      .some(value => value.toLocaleLowerCase().includes(search.trim().toLocaleLowerCase())));
  const selectedId = params.get("flow");
  const selected = items.find(flow => flow.id === selectedId);
  const filteredEndpoint = items.flatMap(dataflowEndpoints).find(endpoint => endpoint.object_type === endpointType && endpoint.object_id === endpointId);
  const blockedTitle = (flow: Dataflow) => flow.blocked_by_group_id
    ? t("dataflows.blockedByGroup", { name: groupNames.get(flow.blocked_by_group_id) ?? t("dataflows.unresolved") })
    : undefined;
  const inspect = (flow: Dataflow, opener: HTMLElement) => {
    previewFocus.capture(opener);
    disable.reset();
    changeParams({ flow: flow.id });
  };
  const closeDetail = () => {
    disable.reset();
    changeParams({ flow: null });
  };
  const renderActions = (flow: Dataflow) => canUpdate || canDelete || canCreate ? <RowActions label={t("dataflows.flowActions", { name: flow.name })} {...triggerProps(flow.id)}>
      {(canUpdate || canCreate) && <>
        {canUpdate && <DropdownMenuItem asChild><Link to={dataflowCatalogEditPath("flows", flow.id)}>{t("edit")}</Link></DropdownMenuItem>}
        {canCreate && <DropdownMenuItem asChild><Link to={`/inventory/dataflows/new?clone=${flow.id}`}>{t("dataflows.cloneFlow")}</Link></DropdownMenuItem>}
        {canUpdate && flow.effective_status !== "disabled" && <DropdownMenuItem disabled={disable.isPending} onSelect={() => disable.mutate(flow)}>{t("dataflows.disable")}</DropdownMenuItem>}
      </>}
      {canDelete && <>
        {canUpdate && <DropdownMenuSeparator />}
        <DropdownMenuItem data-variant="destructive" disabled={remove.isPending} onSelect={() => { remove.reset(); setTargetId(flow.id); }}>{t("delete")}</DropdownMenuItem>
      </>}
  </RowActions> : null;
  const columns: Column<Dataflow>[] = [
    { key: "flow", label: t("name"), render: flow => <span className="flex min-w-0 flex-col gap-0.5">
      <CatalogNameButton aria-label={t("dataflows.inspectFlow", { name: flow.name })} onClick={event => inspect(flow, event.currentTarget)}>{flow.name}</CatalogNameButton>
      {[flow.application_id ? applicationNames.get(flow.application_id) : undefined, flow.group_id ? groupNames.get(flow.group_id) : undefined].filter(Boolean).length > 0 && <span className="max-w-(--table-name-width) whitespace-normal text-xs text-muted-foreground [overflow-wrap:anywhere]">
        {[flow.application_id ? applicationNames.get(flow.application_id) : undefined, flow.group_id ? groupNames.get(flow.group_id) : undefined].filter(Boolean).join(" · ")}
      </span>}
    </span> },
    { key: "source", label: t("dataflows.source"), render: flow => <EndpointSummary endpoints={flow.sources} /> },
    { key: "destination", label: t("dataflows.destination"), render: flow => <EndpointSummary endpoints={flow.destinations} /> },
    { key: "traffic", label: t("dataflows.transport"), render: flow => <FlowTraffic flow={flow} compact /> },
    { key: "status", label: t("dataflows.effectiveStatus"), render: flow => <FlowStatus flow={flow} title={blockedTitle(flow)} /> },
    { key: "actions", label: t("actions"), excludeFromSettings: true, render: renderActions },
  ];
  const confirmationBody = (): DataflowBulkAction | null => {
    if (!bulkDialog || bulk.isPending || !flows.isSuccess || bulkTooLarge || !selectedIds.length) return null;
    const { selection, action } = bulkDialog;
    if (selection.size !== selectedIds.length || !selectedIds.every(id => selection.has(id))) return null;
    if (action === "delete") return canDelete ? { ids: selectedIds, action } : null;
    if (!canUpdate || (!moveGroup && !moveApplication)) return null;
    if (moveGroup && moveGroup !== CLEAR_VALUE && !groupNames.has(moveGroup)) return null;
    if (moveApplication && moveApplication !== CLEAR_VALUE && !applicationNames.has(moveApplication)) return null;
    const body: DataflowBulkAction = { ids: selectedIds, action: "move" };
    if (moveGroup !== "") body.group_id = moveGroup === CLEAR_VALUE ? null : moveGroup;
    if (moveApplication !== "") body.application_id = moveApplication === CLEAR_VALUE ? null : moveApplication;
    return body;
  };
  const confirmation = confirmationBody();
  return <div ref={workspace} className="flex min-w-0 flex-col gap-3">
    <DataflowCatalogNav />
    <PageChrome title={t("dataflows.title")} description={t("dataflows.description")} icon={Network} actions={<>
      <Sheet open={policyOpen} onOpenChange={open => { setPolicyOpen(open); if (!open && policyParam) changeParams({ policy: null }); }}><SheetTrigger asChild><Button variant="outline"><Download aria-hidden="true" className="size-4" />{t("dataflows.exportPolicy")}</Button></SheetTrigger>
        <SheetContent className="flex w-full flex-col gap-6 overflow-y-auto sm:max-w-2xl"><DialogHeader><SheetTitle>{t("dataflows.policyTitle")}</SheetTitle><SheetDescription>{t("dataflows.policyHint")}</SheetDescription></DialogHeader><DataflowPolicyPanel /></SheetContent>
      </Sheet>
      {canCreate && <Button asChild><Link to="/inventory/dataflows/new"><Plus aria-hidden="true" className="size-4" />{t("dataflows.newTitle")}</Link></Button>}
    </>} />
    {(disable.isError || remove.isError) && <p role="alert" className="text-destructive">{t("dataflows.writeFailed")}</p>}
    {(invalidView || invalidStatus) && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">{t("dataflows.invalidViewFilter")}<Button variant="outline" size="sm" onClick={() => changeParams({ view: "list", status: "all" })}>{t("dataflows.resetViewFilters")}</Button></div>}
    {invalidFilter && <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-destructive">{t("dataflows.invalidFilter", { defaultValue: t("dataflows.invalidViewFilter") })}<Button variant="outline" size="sm" onClick={() => changeParams({ application: null, group: null, transport: null, status: null, tag: null, endpointType: null, endpointId: null, endpointSide: null, endpointTagObjectType: null })}>{t("dataflows.resetViewFilters")}</Button></div>}
    <div className="flex flex-col gap-3">
      <div className="flex flex-wrap items-center gap-3">
        <SectionLinks label={t("dataflows.viewLabel")} activeValue={view} variant="inline" items={[
          { value: "topology", label: t("dataflows.topologyView"), icon: Network }, { value: "list", label: t("dataflows.listView"), icon: List },
        ].map(item => ({ ...item, to: catalogTarget({ view: item.value }) }))} />
        <SearchInput ref={searchInput} {...searchField} placeholder={t("dataflows.search")} containerClassName="min-w-[min(100%,12rem)] flex-1" />
        <SavedFiltersBar
          objectType="inventory.dataflow"
          buildQueryAst={() =>
            dataflowContextToQueryAst({
              search,
              view,
              focus: focusedNode,
              status,
              application,
              group,
              transport,
              tag,
            })
          }
          onApplyFilter={(saved) => {
            const applied = queryAstToDataflowParams(saved.query_ast, {
              applicationIds: applications.isSuccess ? new Set(applicationNames.keys()) : undefined,
              groupIds: groups.isSuccess ? new Set(groupNames.keys()) : undefined,
            });
            if (!applied.valid) {
              return t("inventory.savedFilters.invalidAstWarning", {
                details: applied.invalidIssues.join("; "),
              });
            }
            changeParams(applied.params);
            if (applied.missingSelectors.length > 0) {
              return t("inventory.savedFilters.missingFieldsWarning", {
                fields: applied.missingSelectors.join(", "),
              });
            }
            return null;
          }}
        />
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" aria-label={activeFilterCount > 0 ? t("dataflows.filtersWithCount", { count: activeFilterCount }) : t("dataflows.filters")}>
              <SlidersHorizontal aria-hidden="true" className="size-4" />{t("dataflows.filters")}
              {activeFilterCount > 0 && <span className="rounded-full bg-primary px-1.5 text-[11px] font-semibold leading-5 text-primary-foreground">{activeFilterCount}</span>}
            </Button>
          </PopoverTrigger>
          <PopoverContent align="end" aria-label={t("dataflows.filters")} className="max-h-[min(70dvh,var(--radix-popover-content-available-height))] w-[min(20rem,calc(100vw-32px))] overflow-y-auto p-[16px]">{filterControls}</PopoverContent>
        </Popover>
        {!flows.isPending && !flows.isError && <output className="shrink-0 text-sm tabular-nums text-muted-foreground">{t("dataflows.flowCount", { count: rows.length })}</output>}
      </div>
      {activeFilterCount > 0 && <div className="flex flex-wrap items-center gap-2 text-sm">
        <span className="text-muted-foreground">{[
          application && (applicationNames.get(application) ?? t("dataflows.unresolved")),
          group && (groupNames.get(group) ?? t("dataflows.unresolved")),
          transport && transportLabel(transport as DataflowTransport, t),
          status !== "all" && t(`dataflows.statuses.${status}`),
          tag && (tagNames.get(tag) ?? t("dataflows.unresolved")),
        ].filter(Boolean).join(" · ")}</span>
        <Button size="sm" variant="ghost" onClick={() => changeParams({ application: null, group: null, transport: null, status: null, tag: null })}>{t("resetFilters")}</Button>
      </div>}
      {hasEndpointFilter && <div className="flex flex-wrap items-center justify-between gap-2">
      <div className="flex min-w-0 flex-col gap-1"><p className="break-words text-sm font-medium">{validEndpointFilter ? t("dataflows.endpointFilter", { name: filteredEndpoint?.label ?? endpointId }) : t("dataflows.invalidEndpointFilter")}</p><p className="text-xs text-muted-foreground">{t("dataflows.exactEndpointHint")}</p></div>
      <div className="flex flex-wrap items-center gap-2">
        {endpointType === "extras.tag" && <FilterSelect label={t("dataflows.tagScope")} value={endpointTagObjectType} onChange={value => changeParams({ endpointTagObjectType: value || null })}
          emptyLabel={t("dataflows.allScopes")} options={[
            { value: "dcim.device", label: t("dataflows.tagScopeDevice") },
            { value: "virtualization.virtualmachine", label: t("dataflows.tagScopeVm") },
          ]} />}
        <FilterSelect label={t("dataflows.endpointSide")} value={endpointSide} onChange={value => changeParams({ endpointSide: value === "any" ? null : value })}
          options={[
            { value: "any", label: t("dataflows.allSides") },
            { value: "source", label: t("dataflows.source") },
            { value: "destination", label: t("dataflows.destination") },
          ]} />
        <Button variant="outline" size="sm" onClick={() => changeParams({ endpointType: null, endpointId: null, endpointSide: null, endpointTagObjectType: null })}>{t("dataflows.clearEndpointFilter")}</Button>
      </div>
      </div>}
    </div>
      {selectedId && !flows.isPending && !flows.isError && !selected && <div className="flex items-center gap-2 text-sm text-muted-foreground"><output>{t("dataflows.selectionUnavailable")}</output><Button variant="ghost" size="sm" onClick={() => changeParams({ flow: null })}>{t("close")}</Button></div>}
      {bulkResult !== null && <output role="status" className="text-sm text-muted-foreground">{t("dataflows.bulkSucceeded", { count: bulkResult })}</output>}
      {selectable && selectedIds.length > 0 && <SurfaceCard role="region" aria-label={t("dataflows.bulkSelected", { count: selectedIds.length })} className="flex flex-wrap items-center gap-2 p-3">
        <span className="text-sm font-medium">{t("dataflows.bulkSelected", { count: selectedIds.length })}</span>
        {canUpdate && <Button size="sm" disabled={bulk.isPending || bulkTooLarge} onClick={() => runBulk({ ids: selectedIds, action: "set_status", status: "active" })}>{t("dataflows.bulkActivate")}</Button>}
        {canUpdate && <Button size="sm" variant="outline" disabled={bulk.isPending || bulkTooLarge} onClick={() => runBulk({ ids: selectedIds, action: "set_status", status: "disabled" })}>{t("dataflows.bulkDisable")}</Button>}
        {canUpdate && <Button size="sm" variant="outline" disabled={bulk.isPending || bulkTooLarge} onClick={event => openBulkDialog("move", event.currentTarget)}>{t("dataflows.bulkMove")}</Button>}
        {canDelete && <Button size="sm" variant="destructive" disabled={bulk.isPending || bulkTooLarge} onClick={event => openBulkDialog("delete", event.currentTarget)}>{t("dataflows.bulkDelete")}</Button>}
        <Button size="sm" variant="ghost" onClick={() => changeSelection(new Set())}>{t("clear")}</Button>
      </SurfaceCard>}
      {bulkTooLarge && <p role="alert" className="text-sm text-destructive">{t("dataflows.bulkLimit", { count: 1000, defaultValue: "Select no more than 1000 flows for one bulk action." })}</p>}
      {bulk.isError && !bulkDialog && <p role="alert" className="text-sm text-destructive">{t("dataflows.bulkFailed")}</p>}
      <div className={`flex min-w-0 items-stretch gap-3 ${stacked ? "flex-col" : "flex-row"}`}>
      <div className="min-w-0 flex-1">
      {flows.isError || retryingFlows ? <PageState kind="error" title={t("dataflows.loadFailed")} action={
        <Button type="button" variant="outline" aria-disabled={retryingFlows} aria-busy={retryingFlows}
          onClick={event => void retryFlows(event.currentTarget)}>{t(retryingFlows ? "loading" : "retry")}</Button>
      } /> : flows.isPending ? <PageState kind="loading" title={t("dataflows.overviewLoading")} />
        : view === "list"
          ? <DataTable<Dataflow> data={rows} columns={columns} getRowKey={flow => flow.id} tableId="dataflow-catalog" getSelectionLabel={selectable ? flow => flow.name : undefined} selectedKeys={selectedKeys} onSelectionChange={changeSelection} selectedRow={selected ?? null} emptyState={<PageState kind="empty" title={t("dataflows.empty")} />} />
          : <DataflowExplorer flows={rows} topologyContext={{ focus: focusedNode, page: neighborPage, settled: topologyResultSettled, focusUnavailable }} onTopologyContextChange={changeTopologyContext} selected={selected} onSelect={inspect} />}
      </div>
      <DataflowDetail flow={selected} stacked={stacked} outsideFilter={!!selected && !rows.some(row => row.id === selected.id)} renderActions={canUpdate || canDelete || canCreate ? renderActions : undefined} writeFailed={disable.isError || remove.isError} onClose={closeDetail} previewFocus={previewFocus} />
      </div>
    <Dialog open={bulkDialog?.action === "move"} onOpenChange={open => { if (!open) closeBulkDialog(); }}>
      <DialogContent aria-describedby={moveDescriptionId} closeDisabled={bulk.isPending} onCloseAutoFocus={bulkFocus.onCloseAutoFocus}>
        <DialogHeader><DialogTitle>{t("dataflows.bulkMoveTitle")}</DialogTitle><DialogDescription id={moveDescriptionId}>{t("dataflows.bulkSelected", { count: selectedIds.length })}</DialogDescription></DialogHeader>
        <div className="grid gap-3">
          <DataflowCatalogSelect label={t("dataflows.bulkGroup")} value={moveGroup} onValueChange={setMoveGroup}
            catalogue={groups} disabled={bulk.isPending} emptyLabel={t("dataflows.bulkKeep")} options={groupOptions}
            clearOption={{ value: CLEAR_VALUE, label: t("dataflows.bulkClearGroup") }} />
          <DataflowCatalogSelect label={t("dataflows.bulkApplication")} value={moveApplication} onValueChange={setMoveApplication}
            catalogue={applications} disabled={bulk.isPending} emptyLabel={t("dataflows.bulkKeep")} options={applicationOptions}
            clearOption={{ value: CLEAR_VALUE, label: t("dataflows.bulkClearApplication") }} />
        </div>
        {bulk.isError && <p role="alert" className="text-sm text-destructive">{t("dataflows.bulkFailed")}</p>}
        <DialogFooter>
          <Button variant="outline" onClick={closeBulkDialog} disabled={bulk.isPending}>{t("cancel")}</Button>
          <Button disabled={confirmation?.action !== "move"} onClick={() => { if (confirmation?.action === "move") runBulk(confirmation); }}>{t("dataflows.bulkMove")}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <ConfirmDeleteDialog open={bulkDialog?.action === "delete"} onOpenChange={open => { if (!open) closeBulkDialog(); }}
      title={t("dataflows.bulkDeleteTitle")} cancelLabel={t("cancel")} confirmLabel={t("delete")} cancelDisabled={bulk.isPending}
      description={<>{t("dataflows.bulkDeleteDescription", { count: selectedIds.length })}
        {bulk.isError && <span role="alert" className="mt-2 block text-destructive">{t("dataflows.bulkFailed")}</span>}</>}
      onCloseAutoFocus={bulkFocus.onCloseAutoFocus}
      confirmProps={{ disabled: confirmation?.action !== "delete", onClick: event => {
        event.preventDefault();
        if (confirmation?.action === "delete") runBulk(confirmation);
      } }} />
    <ConfirmDeleteDialog open={!!target} onOpenChange={open => { if (!open && !remove.isPending) setTargetId(null); }}
      title={t("dataflows.deleteTitle")} cancelLabel={t("cancel")} confirmLabel={t("delete")} cancelDisabled={remove.isPending}
      description={<>{t("dataflows.deleteDescription", { name: target?.name })}
        {remove.isError && <span role="alert" className="mt-2 block text-destructive">{t("dataflows.writeFailed")}</span>}</>}
      onCloseAutoFocus={event => { event.preventDefault(); restoreFocus(); }}
      confirmProps={{ disabled: remove.isPending || !target || !canDelete, onClick: event => {
        event.preventDefault();
        if (target && canDelete && !remove.isPending) remove.mutate(target.id);
      } }} />
  </div>;
}
