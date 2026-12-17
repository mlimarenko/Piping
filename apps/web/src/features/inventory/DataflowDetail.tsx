import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router";
import { useQuery } from "@tanstack/react-query";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronRight, X } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/shared/ui-primitives/collapsible";
import InspectorPane from "@/shared/ui-shared/InspectorPane";
import type { useCollectionPreviewFocus } from "@/shared/ui-shared/useCollectionPreviewFocus";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import type { Dataflow, DataflowEndpointResponse } from "./dataflows-api";
import { FlowStatus, FlowTraffic } from "./DataflowConnection";
import DataflowEndpointMembers from "./DataflowEndpointMembers";
import { dataflowEndpointInput, dataflowEndpointKey, endpointDisplayName, endpointTypeLabel } from "./dataflowEndpoints";
import { listApplications, listDataflowGroups } from "./dataflowCatalog-api";
import { inventoryResourceOptionsQuery } from "./resourceOptions";
import { useDataflowEndpointDetailLink } from "./useDataflowEndpointDetailLink";

function lookupName(items: readonly { id: string; name: string }[] | undefined, id: string | null | undefined, pending: boolean, unresolved: string, loading: string): string | null {
  if (!id) return null;
  if (pending) return loading;
  return items?.find(item => item.id === id)?.name ?? unresolved;
}

function TagList({ ids, label, tags, pending }: Readonly<{
  ids: readonly string[];
  label: string;
  tags: ReadonlyMap<string, string>;
  pending: boolean;
}>) {
  const { t } = useTranslation();
  return <section className="flex min-w-0 flex-col gap-1">
    <h3 className="text-sm font-semibold">{label}</h3>
    {ids.length > 0 ? <ul className="flex flex-wrap gap-1.5" aria-label={label}>
      {ids.map(id => <li key={id} className="surface-inset rounded-md px-2 py-0.5 text-xs">{tags.get(id) ?? (pending ? t("loading") : t("dataflows.unresolved"))}</li>)}
    </ul> : <p className="text-xs text-muted-foreground">{t("dataflows.noTags")}</p>}
  </section>;
}

function ExpandedEndpoint({ endpoint, name }: Readonly<{ endpoint: DataflowEndpointResponse; name: string }>) {
  const { t } = useTranslation();
  const location = useLocation();
  const link = useDataflowEndpointDetailLink(endpoint, `${location.pathname}${location.search}${location.hash}`);
  return <>
    {link.status === "ready" && <Link className="inline-flex min-h-11 w-fit items-center rounded-sm text-sm font-medium text-primary underline underline-offset-4" to={link.href} aria-label={t("dataflows.openInventoryRecordFor", { name: link.name })}>{t("dataflows.openInventoryRecord")}</Link>}
    <DataflowEndpointMembers value={dataflowEndpointInput(endpoint)} label={name} fresh showLabel={false} />
  </>;
}

function EndpointResolution({ endpoint }: Readonly<{ endpoint: DataflowEndpointResponse }>) {
  const { t } = useTranslation();
  const name = endpointDisplayName(endpoint, t);
  return <div className="min-w-0">
    <h3 className="break-words text-sm font-medium">{name}</h3>
    <span className="text-xs text-muted-foreground">{endpointTypeLabel(endpoint, t)}</span>
    <Collapsible className="mt-1 text-sm">
      <CollapsibleTrigger aria-label={t("dataflows.resolveEndpoint", { name })}
        className="flex min-h-11 w-full cursor-pointer items-center gap-2 rounded-sm py-1 text-start text-muted-foreground hover:text-foreground [&[aria-expanded=true]>svg]:rotate-90">
        <ChevronRight className="size-4 shrink-0" aria-hidden />
        {t("dataflows.membersAndAddresses")}
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-2 pt-2">
        <ExpandedEndpoint endpoint={endpoint} name={name} />
      </CollapsibleContent>
    </Collapsible>
  </div>;
}

function EndpointSide({ label, endpoints, flowId }: Readonly<{ label: string; endpoints: DataflowEndpointResponse[]; flowId: string }>) {
  const { t } = useTranslation();
  return <section aria-label={label} className="flex min-w-0 flex-col gap-2 border-t border-border pt-4">
    <h2 className="text-sm font-semibold">{label}</h2>
    {endpoints.length > 0 ? endpoints.map(endpoint => <EndpointResolution key={`${flowId}:${dataflowEndpointKey(endpoint)}`} endpoint={endpoint} />)
      : <p className="text-sm text-muted-foreground">{t("dataflows.endpointRequired")}</p>}
  </section>;
}

export default function DataflowDetail({ flow, onClose, previewFocus, renderActions, writeFailed, stacked = false, outsideFilter = false }: Readonly<{
  flow?: Dataflow; onClose: () => void; previewFocus: ReturnType<typeof useCollectionPreviewFocus>; renderActions?: (flow: Dataflow) => ReactNode; writeFailed: boolean;
  stacked?: boolean;
  outsideFilter?: boolean;
}>) {
  const { t } = useTranslation();
  const mobile = useIsMobile();
  const [width, setWidth] = useState(360);
  const title = useRef<HTMLHeadingElement>(null);
  const inlineOpen = useRef(false);
  const flowId = flow?.id;
  const { focusInline, restoreFocus, onCloseAutoFocus } = previewFocus;
  useLayoutEffect(() => {
    // The sheet restores focus only after Radix reveals the collection again.
    if (!mobile && title.current?.parentElement) focusInline(title.current, title.current.parentElement);
    if (inlineOpen.current && !flowId && document.activeElement === document.body) restoreFocus();
    inlineOpen.current = !mobile && !!flowId;
  }, [mobile, flowId, focusInline, restoreFocus]);
  const location = useLocation();
  const applications = useQuery({ queryKey: ["inventory", "applications", "list"], queryFn: () => listApplications(), enabled: !!flow?.application_id });
  const groups = useQuery({
    queryKey: ["inventory", "dataflow-groups", "list"],
    queryFn: () => listDataflowGroups(),
    enabled: !!flow && (!!flow.group_id || !!flow.blocked_by_group_id),
  });
  const tags = useQuery({ ...inventoryResourceOptionsQuery("Tags"), enabled: !!flow && (flow.tags.length > 0 || flow.inherited_tags.length > 0) });
  const tagNames = new Map(tags.isSuccess ? tags.data.items.map(item => [item.id, item.name]) : []);
  const applicationName = lookupName(applications.isSuccess ? applications.data : undefined, flow?.application_id, applications.isPending, t("dataflows.unresolved"), t("loading"));
  const groupName = (id?: string | null) => lookupName(groups.isSuccess ? groups.data : undefined, id, groups.isPending, t("dataflows.unresolved"), t("loading"));
  const assignedGroupName = groupName(flow?.group_id);
  const blockedGroupName = groupName(flow?.blocked_by_group_id);
  const policySearch = new URLSearchParams(location.search);
  policySearch.delete("flow");
  policySearch.set("policy", "1");
  if (!flow) return null;
  return <InspectorPane width={width} onResize={setWidth} overlay={false} mobile={mobile} stacked={stacked}
    title={flow.name} outsideFilter={outsideFilter} onClose={onClose}
    onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus(); }} onCloseAutoFocus={onCloseAutoFocus}>
    <div className="@container/detail min-h-0 overflow-y-auto [overflow-wrap:anywhere]">
      <header className="grid scroll-mt-[16px] grid-cols-[minmax(0,1fr)_auto] items-center gap-x-3 gap-y-1 px-[16px] pt-[16px] @max-[16rem]/detail:grid-cols-1">
        <h2 ref={title} tabIndex={-1} className="min-w-0 max-w-full justify-self-start rounded-sm text-balance text-base font-semibold outline-offset-4">{flow.name}</h2>
        <div className="row-span-2 flex items-center self-start justify-self-end gap-1 @max-[16rem]/detail:row-span-1 @max-[16rem]/detail:row-start-1">
          {renderActions?.(flow)}
          <Button variant="ghost" size="icon" className="size-[44px]" aria-label={t("close")} onClick={onClose}><X className="size-4" aria-hidden="true" /></Button>
        </div>
        <FlowTraffic flow={flow} />
      </header>
      <div className="flex flex-col gap-5 p-[16px] text-foreground">
        {writeFailed && <p role="alert" className="text-sm text-destructive">{t("dataflows.writeFailed")}</p>}
        <dl className="grid min-w-0 gap-2 text-sm">
          <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
            <dt className="text-muted-foreground">{t("dataflows.effectiveStatus")}</dt>
            <dd><FlowStatus flow={flow} /></dd>
          </div>
          {applicationName && <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
            <dt className="text-muted-foreground">{t("dataflows.bulkApplication")}</dt>
            <dd className="min-w-0 break-words text-right">{applicationName}</dd>
          </div>}
          {assignedGroupName && <div className="flex min-w-0 flex-wrap items-baseline justify-between gap-2">
            <dt className="text-muted-foreground">{t("dataflows.bulkGroup")}</dt>
            <dd className="min-w-0 break-words text-right">{assignedGroupName}</dd>
          </div>}
        </dl>
        {blockedGroupName && <p role="status" className="rounded-md border border-border p-3 text-sm">{t("dataflows.blockedByGroup", { name: blockedGroupName })}</p>}
        <EndpointSide label={t("dataflows.sources")} endpoints={flow.sources} flowId={flow.id} />
        <EndpointSide label={t("dataflows.destinations")} endpoints={flow.destinations} flowId={flow.id} />
        {(flow.tags.length > 0 || flow.inherited_tags.length > 0) && <div className="grid min-w-0 gap-4 border-t border-border pt-4">
          {flow.tags.length > 0 && <TagList label={t("dataflows.directTags")} ids={flow.tags} tags={tagNames} pending={tags.isPending} />}
          {flow.inherited_tags.length > 0 && <TagList label={t("dataflows.inheritedTags")} ids={flow.inherited_tags} tags={tagNames} pending={tags.isPending} />}
        </div>}
        {flow.comments && <section className="flex flex-col gap-1 border-t border-border pt-4">
          <h3 className="text-sm font-semibold">{t("dataflows.comments", { defaultValue: "Comments" })}</h3>
          <p className="whitespace-pre-wrap break-words text-sm text-muted-foreground">{flow.comments}</p>
        </section>}
        {flow.description && <details className="border-t border-border pt-4"><summary className="cursor-pointer rounded-sm text-sm font-medium focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">{t("dataflows.evidence")}</summary><p className="mt-4 whitespace-pre-wrap break-words text-sm text-muted-foreground">{flow.description}</p></details>}
        <Link className="inline-flex min-h-11 w-fit items-center rounded-sm text-sm font-medium text-primary underline-offset-4 hover:underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring" to={{ pathname: "/inventory/dataflows", search: `?${policySearch}`, hash: location.hash }}>{t("dataflows.policyTitle")}</Link>
        <p className="text-xs text-muted-foreground">{t("dataflows.detailHint")}</p>
      </div>
    </div>
  </InspectorPane>;
}
