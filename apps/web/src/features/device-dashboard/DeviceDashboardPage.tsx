import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "react-router";
import { useTranslation } from "react-i18next";
import { MonitorCog, Settings2 } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";

import { CctvConsole } from "@/features/device-dashboard/CctvConsole";
import { connectionFailureFromApiError } from "@/features/connections/connectionFailure";
import {
  CONNECTION_TARGETS_QUERY_KEY,
  getConnectionTarget,
} from "@/features/connections/api";
import ConnectionFailureOverlay from "@/features/connections/components/connections/ConnectionFailureOverlay";
import { connectionsHostHref } from "@/features/connections/workspaceLinks";
import { useVideoFamilyOptions } from "@/features/connections/videoFamily";
import { retryOn5xx } from "@/shared/api/hooks";
import { Skeleton } from "@/shared/ui-primitives/skeleton";
import EmptyState from "@/shared/ui-shared/EmptyState";
import PageChrome from "@/shared/ui-shared/PageChrome";

const DeviceDashboardSkeleton = () => (
  <div className="flex h-full min-h-0 flex-col gap-4" aria-busy="true">
    <div className="flex items-center gap-3">
      <Skeleton className="h-9 w-9 shrink-0" />
      <div className="space-y-2">
        <Skeleton className="h-5 w-48" />
        <Skeleton className="h-3 w-72" />
      </div>
    </div>
    <Skeleton className="min-h-0 flex-1" />
  </div>
);

/**
 * Standalone route (`/connections/devices/:targetId`) wrapper around the
 * {@link CctvConsole} device mini-admin. It serves both a CCTV recorder (opened
 * from the `CCTV` connect button) and a Linux host (opened from the neutral
 * `Accounts` button); the capabilities response decides which tabs appear. The
 * primary way to reach the console is the connections workspace connect panel,
 * which opens it as a session tab; this route stays for deep-links and direct
 * navigation.
 *
 * A target without a device family is not a device the console can address: its
 * platform carries no driver, so `capabilities` would answer
 * `CONNECTION_UNSUPPORTED` and the retry would never help. That configuration
 * gap is explained here and handed to the host card, where the platform and
 * connection setup live.
 */
const DeviceDashboardPage = () => {
  const { t } = useTranslation();

  const videoFamilyOptions = useVideoFamilyOptions();
  const { targetId } = useParams<{ targetId: string }>();
  const targetQuery = useQuery({
    queryKey: [...CONNECTION_TARGETS_QUERY_KEY, targetId],
    queryFn: () => getConnectionTarget(targetId ?? ""),
    enabled: Boolean(targetId),
    retry: retryOn5xx,
  });

  if (targetQuery.isPending) {
    return <DeviceDashboardSkeleton />;
  }

  if (targetQuery.isError || !targetQuery.data) {
    return (
      <div className="flex min-h-0 flex-1 flex-col gap-4">
        <PageChrome
          title={t("deviceDashboard.title", "Device dashboard")}
          icon={MonitorCog}
          description={t(
            "deviceDashboard.description",
            "Management view of the selected device.",
          )}
        />
        <div className="relative min-h-48 flex-1">
          <ConnectionFailureOverlay
            failure={connectionFailureFromApiError(targetQuery.error)}
            onRetry={() => {
              targetQuery.refetch().catch(() => {
                // The overlay stays and the button can be pressed again; a
                // rejected refetch needs no separate report.
              });
            }}
          />
        </div>
      </div>
    );
  }

  const target = targetQuery.data;
  const targetKind =
    target.targetKind === "device"
      ? t("connections.targetKind.device", "Device")
      : t("connections.targetKind.virtualMachine", "Virtual machine");
  const targetAddress = target.primaryIp ?? "—";
  const targetFamilyLabel = videoFamilyOptions.find((option) => option.value === target.family)?.label ?? "—";

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-4">
      <PageChrome
        title={target.name}
        icon={MonitorCog}
        description={`${targetAddress} · ${targetKind}`}
        badge={targetFamilyLabel}
      />
      {target.family ? (
        <CctvConsole targetId={targetId ?? ""} className="min-h-0 flex-1" />
      ) : (
        <div className="flex min-h-0 flex-1 items-center justify-center">
          <EmptyState
            icon={Settings2}
            title={t("deviceDashboard.unmanagedTitle", "Management is not configured")}
            description={t(
              "deviceDashboard.unmanagedDescription",
              "This target has no device family. Assign a platform with the Linux or video device driver in the host card to open the management console.",
            )}
            actions={
              <Button asChild variant="outline" size="sm">
                <Link to={connectionsHostHref(target.id)}>
                  {t("deviceDashboard.openHostCard", "Open host card")}
                </Link>
              </Button>
            }
          />
        </div>
      )}
    </div>
  );
};

export default DeviceDashboardPage;
