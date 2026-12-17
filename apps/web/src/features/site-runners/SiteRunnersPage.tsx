import { useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Ban, Plus, RefreshCw, RotateCw, ServerCog } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";

import { usePermissions } from "@/shared/auth/permissionsContext";
import DataTable, { type Column } from "@/shared/ui-shared/DataTable";
import PageChrome from "@/shared/ui-shared/PageChrome";
import PageState from "@/shared/ui-shared/PageState";
import { Badge } from "@/shared/ui-primitives/badge";
import { formatDateTime } from "@/features/playbooks/playbookPageFormat";
import {
  listOutboundRunners,
  type OutboundRunnerRegistration,
  type OutboundRunnerStatus,
} from "./runners-api";
import {
  SiteRunnerDialog,
  type SiteRunnerDialogTarget,
} from "./SiteRunnerDialog";

type StatusVariant =
  | "status-active"
  | "status-planned"
  | "status-offline"
  | "status-staging"
  | "status-neutral";

const STATUS_PRESENTATION: Readonly<
  Record<OutboundRunnerStatus, { labelKey: string; variant: StatusVariant }>
> = {
  pending_enrollment: {
    labelKey: "siteRunners.status.pendingEnrollment",
    variant: "status-planned",
  },
  enrollment_expired: {
    labelKey: "siteRunners.status.enrollmentExpired",
    variant: "status-staging",
  },
  online: { labelKey: "siteRunners.status.online", variant: "status-active" },
  offline: { labelKey: "siteRunners.status.offline", variant: "status-offline" },
  revoked: { labelKey: "siteRunners.status.revoked", variant: "status-neutral" },
};

function siteLabel(runner: OutboundRunnerRegistration, released: string): string {
  return runner.site_name ?? runner.site_slug ?? released;
}

export default function SiteRunnersPage() {
  const { t, i18n } = useTranslation();
  const permissions = usePermissions();
  const { can } = permissions;
  const [dialog, setDialog] = useState<{
    target: SiteRunnerDialogTarget;
    opener: HTMLButtonElement;
  } | null>(null);
  const refreshButtonRef = useRef<HTMLButtonElement>(null);

  const query = useQuery({
    queryKey: ["site-runners", "list", permissions.scopeKey],
    queryFn: () => listOutboundRunners({ limit: 100, offset: 0 }),
    // A heartbeat moves the state without a page action; keep the list honest.
    refetchInterval: 15_000,
  });

  const canManage =
    can("UPDATE", "SETTINGS", "entry") &&
    can("SECRET", "SECRET_VARIABLE", "entry");
  const canReadSites = can("READ", "INVENTORY");
  const canGrant = canManage && canReadSites;
  const runners = query.data?.items ?? [];

  const columns: Column<OutboundRunnerRegistration>[] = [
    {
      key: "runner",
      label: t("siteRunners.name"),
      getSortValue: (runner) => runner.name,
      render: (runner) => (
        <div className="min-w-0">
          <div className="truncate text-sm font-medium text-foreground">
            {runner.name}
          </div>
          <p className="mt-0.5 truncate text-[11px] text-muted-foreground">
            {siteLabel(runner, t("siteRunners.siteReleased"))}
            {runner.site_slug ? ` · ${runner.site_slug}` : ""}
          </p>
        </div>
      ),
    },
    {
      key: "status",
      label: t("siteRunners.state"),
      getSortValue: (runner) => runner.status,
      render: (runner) => {
        const presentation = STATUS_PRESENTATION[runner.status];
        return (
          <Badge variant={presentation.variant} className="rounded-md">
            {t(presentation.labelKey)}
          </Badge>
        );
      },
    },
    {
      key: "last_seen_at",
      label: t("siteRunners.lastSignal"),
      getSortValue: (runner) => runner.last_seen_at ?? "",
      render: (runner) => (
        <span className="text-xs text-muted-foreground">
          {runner.last_seen_at
            ? formatDateTime(runner.last_seen_at, i18n.resolvedLanguage)
            : t("siteRunners.lastSignalUnavailable")}
        </span>
      ),
    },
    {
      key: "actions",
      label: "",
      excludeFromSettings: true,
      className: "text-right",
      render: (runner) =>
        canManage && runner.status !== "revoked" ? (
          <div className="flex justify-end gap-1">
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-9 gap-1.5"
              aria-label={t("siteRunners.actions.rotateLabel", {
                name: runner.name,
                site: siteLabel(runner, t("siteRunners.siteReleased")),
              })}
              onClick={(event) => setDialog({ target: { kind: "rotate", runner }, opener: event.currentTarget })}
            >
              <RotateCw className="h-3.5 w-3.5" />
              {t("siteRunners.actions.rotate")}
            </Button>
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="h-9 gap-1.5 text-status-negative"
              aria-label={t("siteRunners.actions.revokeLabel", {
                name: runner.name,
                site: siteLabel(runner, t("siteRunners.siteReleased")),
              })}
              onClick={(event) => setDialog({ target: { kind: "revoke", runner }, opener: event.currentTarget })}
            >
              <Ban className="h-3.5 w-3.5" />
              {t("siteRunners.actions.revoke")}
            </Button>
          </div>
        ) : null,
    },
  ];

  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-4">
      <PageChrome
        icon={ServerCog}
        title={t("siteRunners.title")}
        description={t("siteRunners.description")}
        actions={
          <>
            <Button ref={refreshButtonRef} variant="outline" onClick={() => void query.refetch()}>
              <RefreshCw className="size-4" />
              {t("refresh")}
            </Button>
            {canGrant && (
              <Button onClick={(event) => setDialog({ target: { kind: "grant" }, opener: event.currentTarget })}>
                <Plus className="size-4" />
                {t("siteRunners.connect")}
              </Button>
            )}
          </>
        }
      />

      {canManage && !canReadSites && (
        <p className="text-xs text-muted-foreground">
          {t("siteRunners.inventoryRequired")}
        </p>
      )}

      <DataTable
        tableId="administration.siteRunners"
        className="min-h-0 flex-1"
        columns={columns}
        data={runners}
        getRowKey={(runner) => runner.runner_id}
        loading={query.isPending}
        error={query.isError ? query.error : undefined}
        onRetry={() => void query.refetch()}
        emptyState={
          <PageState
            kind="empty"
            title={t("siteRunners.empty.title")}
            description={t("siteRunners.empty.description")}
          />
        }
      />

      {dialog && (
        <SiteRunnerDialog
          target={dialog.target}
          onOpenChange={(open) => {
            if (!open) setDialog(null);
          }}
          onCloseAutoFocus={(event) => {
            const button = dialog.opener.isConnected ? dialog.opener : refreshButtonRef.current;
            if (button?.isConnected) {
              event.preventDefault();
              button.focus();
            }
          }}
          onCompleted={() => void query.refetch()}
        />
      )}
    </div>
  );
}
