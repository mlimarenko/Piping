import { useLayoutEffect, useRef, useState } from "react";
import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { ExternalLink, X } from "lucide-react";
import { inventoryEntityHasStatus, type InventoryEntityKey } from "@/shared/api/types";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { Button } from "@/shared/ui-primitives/button";
import InspectorPane from "@/shared/ui-shared/InspectorPane";
import StatusChip from "@/shared/ui-shared/StatusChip";
import type { useCollectionPreviewFocus } from "@/shared/ui-shared/useCollectionPreviewFocus";
import { inventoryResourceDetailHref, inventoryResourceEditPath } from "../../resourceLinks";
import { inventoryResourceDisplayName } from "../../resourceOptions";
import { inventoryResourceStatusLabel, inventoryResourceStatusTone } from "../../resourceStatus";
import type { ResourceWithRaw } from "../../api";
import { useInventoryResourceRow } from "../../useInventoryResourceRow";
import { useInventoryDetailFields } from "./InventoryResourceDetails";

/** Read-only inspector body: the persisted row's saved fields, not the card's related sections. */
function ExplorerFields({ entity, item }: Readonly<{ entity: InventoryEntityKey; item: ResourceWithRaw }>) {
  const fields = useInventoryDetailFields(entity, item);
  // Status leads the identity block; the identifier stays last as on the card.
  const ordered = [
    ...fields.filter(field => field.key !== "status" && field.key !== "id"),
    ...fields.filter(field => field.key === "id"),
  ];
  return <dl className="grid min-w-0 gap-3 text-sm">
    {ordered.map(field => <div key={field.key} className="grid min-w-0 gap-0.5">
      <dt className="text-xs text-muted-foreground">{field.label}</dt>
      <dd className="min-w-0 break-words">{field.value}</dd>
    </div>)}
  </dl>;
}

/**
 * Compact resource preview for the registry. It reads the same confirmed row
 * as the persisted card through one owner, keeps filters and pagination in the
 * URL, and leaves the full card as its own standard link.
 */
export default function ResourceExplorer({ entity, resourceId, returnTo, canEdit, stacked, outsideFilter, onClose, previewFocus }: Readonly<{
  entity: InventoryEntityKey;
  resourceId: string | null;
  returnTo: string;
  canEdit: boolean;
  stacked: boolean;
  outsideFilter: boolean;
  onClose: () => void;
  previewFocus: ReturnType<typeof useCollectionPreviewFocus>;
}>) {
  const { t } = useTranslation();
  const mobile = useIsMobile();
  const [width, setWidth] = useState(360);
  const title = useRef<HTMLHeadingElement>(null);
  const inlineOpen = useRef(false);
  const { focusInline, restoreFocus, onCloseAutoFocus } = previewFocus;
  useLayoutEffect(() => {
    // The sheet restores focus only after Radix reveals the collection again.
    if (!mobile && title.current?.parentElement) focusInline(title.current, title.current.parentElement);
    if (inlineOpen.current && !resourceId && document.activeElement === document.body) restoreFocus();
    inlineOpen.current = !mobile && !!resourceId;
  }, [mobile, resourceId, focusInline, restoreFocus]);
  const row = useInventoryResourceRow(entity, resourceId);
  const data = row.data && row.idMatches ? row.data : undefined;
  if (!resourceId) return null;
  const status = data?.resource.status && inventoryEntityHasStatus(entity) ? data.resource.status : undefined;
  const detailHref = data ? inventoryResourceDetailHref(entity, data.resource.id, returnTo) : null;
  const editHref = data && canEdit ? inventoryResourceEditPath(entity, data.resource.id, returnTo) : null;
  const heading = data ? inventoryResourceDisplayName(data.resource) : t("inventory.resources.title");
  const body = !row.readable ? (
    <p className="text-sm text-muted-foreground">{t("accessDenied.title")}</p>
  ) : row.errorStatus === 403 || row.errorStatus === 404 || (row.data && !row.idMatches) ? (
    <p className="text-sm text-muted-foreground">{t("inventory.resources.notFound")}</p>
  ) : row.isPending ? (
    <p className="text-sm text-muted-foreground">{t("loading")}</p>
  ) : row.isError ? (
    <div className="flex flex-col gap-3">
      <p className="text-sm text-destructive">{t("inventory.resources.form.loadFailed")}</p>
      {row.retryable && <Button variant="outline" size="sm" className="w-fit" onClick={row.retry}>{t("retry")}</Button>}
    </div>
  ) : data ? <ExplorerFields entity={entity} item={data} /> : null;
  return <InspectorPane width={width} onResize={setWidth} overlay={false} mobile={mobile} stacked={stacked}
    title={heading} outsideFilter={outsideFilter} onClose={onClose}
    onOpenAutoFocus={event => { event.preventDefault(); title.current?.focus(); }} onCloseAutoFocus={onCloseAutoFocus}>
    <div className="@container/detail min-h-0 overflow-y-auto [overflow-wrap:anywhere]">
      <header className="grid scroll-mt-4 grid-cols-[minmax(0,1fr)_auto] items-start gap-x-3 gap-y-1 px-4 pt-4">
        <div className="grid min-w-0 gap-1">
          <h2 ref={title} tabIndex={-1} className="min-w-0 max-w-full justify-self-start rounded-sm text-balance text-base font-semibold outline-offset-4">{heading}</h2>
          {status && <div className="justify-self-start"><StatusChip status={inventoryResourceStatusTone(status)} label={inventoryResourceStatusLabel(t, status)} /></div>}
        </div>
        <Button variant="ghost" size="icon" className="size-[44px]" aria-label={t("close")} onClick={onClose}><X className="size-4" aria-hidden="true" /></Button>
      </header>
      <div className="flex flex-col gap-4 p-4 text-foreground">
        {body}
        {data && <div className="flex flex-wrap items-center gap-2 border-t border-border pt-4">
          {detailHref && <Button asChild variant="outline" size="sm" className="gap-2">
            <Link to={detailHref}><ExternalLink className="size-4" aria-hidden="true" />{t("view")}</Link>
          </Button>}
          {editHref && <Button asChild variant="ghost" size="sm"><Link to={editHref}>{t("edit")}</Link></Button>}
        </div>}
      </div>
    </div>
  </InspectorPane>;
}
