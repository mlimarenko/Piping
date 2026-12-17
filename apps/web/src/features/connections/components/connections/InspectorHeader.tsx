import { useId, type ComponentProps, type ReactNode } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ActionGroup } from "@/shared/ui-primitives/action-group";
import { Button } from "@/shared/ui-primitives/button";
import { AlertTriangle, ChevronDown, Eye, Link2, Pencil, X } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router";
import { prefetchConnectionLaunchOptions } from "@/features/connections/hooks";
import { connectionsHostUrl } from "@/features/connections/workspaceLinks";
import { inventoryResourceDetailHref, inventoryResourceEditPath } from "@/features/inventory/resourceLinks";
import { inventoryResourceStatusLabel } from "@/features/inventory/resourceStatus";
import type { ConnectionTarget, InventoryEntityKey } from "@/shared/api/types";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { EntityIcon } from "@/shared/entity-icons";
import { connectionTargetFallbackIcon } from "@/shared/entity-icon-utils";
import { writeBrowserClipboardText } from "@/shared/lib/clipboard";
import { notify } from "@/shared/lib/notifications";
import { Hint } from "@/shared/ui-shared/Hint";
import { InspectorAction } from "@/shared/ui-shared/InspectorAction";
import ConnectButtons from "./ConnectButtons";

type Props = {
  name: string;
  host?: ConnectionTarget;
  group?: { label: string; icon: ComponentProps<typeof EntityIcon> };
  entity?: InventoryEntityKey | null;
  entityId?: string;
  onClose: () => void;
  connectExpanded: boolean;
  onToggleConnect: () => void;
  settingsAction?: ReactNode;
} & Partial<Pick<ComponentProps<typeof ConnectButtons>, "onConnect" | "onOpenAdHoc">>;

export default function InspectorHeader({
  name, host, group, entity, entityId, onClose,
  connectExpanded, onToggleConnect, onConnect, onOpenAdHoc, settingsAction,
}: Props) {
  const { t } = useTranslation();
  const { can } = usePermissions();
  const location = useLocation();
  const queryClient = useQueryClient();
  const optionsId = useId();
  const returnTo = `${location.pathname}${location.search}${location.hash}`;
  const editHref = entity && entityId && can("UPDATE", "INVENTORY") && inventoryResourceEditPath(entity, entityId, returnTo);
  const objectHref = editHref || (can("READ", "INVENTORY") && inventoryResourceDetailHref(entity, entityId, returnTo));
  const ObjectIcon = editHref ? Pencil : Eye;
  const connect = host && onConnect && can("CONNECT", "CONNECTION_TARGET");
  const warmOptions = () => { if (host) void prefetchConnectionLaunchOptions(queryClient, host.id); };
  const icon = host
    ? { fallback: connectionTargetFallbackIcon(host), iconName: host.roleIconName, customDataUrl: host.roleIconDataUrl }
    : group?.icon;
  const kind = host ? t(`connections.filtersPanel.targetKinds.${host.targetKind}`) : group?.label;
  const status = inventoryResourceStatusLabel(t, host?.status);

  return (
    <header className="group/inspector-row space-y-2 border-b border-border p-3">
      <div className="flex items-start justify-between gap-2">
        <div className="min-w-0">
          <h2 className="text-base font-semibold leading-snug text-foreground [overflow-wrap:anywhere]">{name}</h2>
          {kind && (
            <p className="mt-1 flex flex-wrap items-baseline gap-x-1.5 text-xs text-muted-foreground">
              <span className="inline-flex min-w-0 items-baseline gap-1.5 [overflow-wrap:anywhere]">
                {icon && <EntityIcon {...icon} aria-hidden="true" className="self-center" iconClassName="size-3.5" />}
                {kind}
              </span>
              {status && <span><span aria-hidden="true">· </span><span className="sr-only">{t("connections.columns.inventoryStatus")}: </span>{status}</span>}
            </p>
          )}
        </div>
        <div className="flex shrink-0 gap-1">
          {settingsAction}
          <Hint content={t("close")}>
            <Button type="button" variant="ghost" size="icon-sm" className="shrink-0 text-muted-foreground pointer-coarse:size-11" aria-label={t("close")} onClick={onClose}>
              <X aria-hidden="true" />
            </Button>
          </Hint>
        </div>
      </div>
      {host?.addressBound === false && (
        <p className="flex items-start gap-2 text-xs text-foreground">
          <AlertTriangle aria-hidden="true" className="size-4 shrink-0 text-status-warning" />
          {t("connections.noBoundAddress")}
        </p>
      )}
      {(connect || objectHref || host) && (
        <ActionGroup align="start" className="gap-1">
          {connect && (
            <Button type="button" size="sm" className="min-h-9 pointer-coarse:min-h-11" aria-expanded={connectExpanded} aria-controls={optionsId}
              onFocus={warmOptions} onPointerEnter={warmOptions} onClick={onToggleConnect}>
              {t("connections.inspector.openConnection")}
              <ChevronDown aria-hidden="true" className={connectExpanded ? "rotate-180" : undefined} />
            </Button>
          )}
          {objectHref && (
            <InspectorAction asChild label={t(editHref ? "connections.inspector.openEdit" : "connections.inspector.openInInventory")}
              className="text-muted-foreground pointer-coarse:size-11 [&_svg]:size-4">
              <Link to={objectHref}><ObjectIcon aria-hidden="true" /></Link>
            </InspectorAction>
          )}
          {host && (
            <InspectorAction label={t("connections.inspector.copyLink")} className="text-muted-foreground pointer-coarse:size-11 [&_svg]:size-4"
              onClick={() => {
                void writeBrowserClipboardText(connectionsHostUrl(host.id)).then(
                  () => notify("success", t("connections.inspector.linkCopied")),
                  () => notify("warning", t("connections.clipboard.receiveUnavailable"), { description: t("connections.clipboard.receiveFailedDescription"), source: "connections" }),
                );
              }}>
              <Link2 aria-hidden="true" />
            </InspectorAction>
          )}
        </ActionGroup>
      )}
      {connect && (
        <div id={optionsId} hidden={!connectExpanded}>
          {connectExpanded && <ConnectButtons host={host} onConnect={onConnect} onOpenAdHoc={onOpenAdHoc} />}
        </div>
      )}
    </header>
  );
}
