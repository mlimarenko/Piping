import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { History, Loader2 } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import { listAuditLogs } from "@/features/audit/api";
import { resolveAuditAction } from "@/features/audit/lib/auditActions";
import { formatAuditTimestamp } from "@/features/audit/lib/auditTime";
import { usePermissions } from "@/shared/auth/permissionsContext";
import InspectorSection from "./InspectorSection";

export const HOST_ACTIVITY_SECTION_KEY = "activity";

interface Props {
  hostId: string;
  expanded: string[];
  onToggle: (key: string) => void;
}

/**
 * Recent audit events for one connection target. The feed stays idle until its
 * section is expanded, so opening a host card does not issue an audit request.
 */
export default function HostActivitySection({ hostId, expanded, onToggle }: Props) {
  const { t, i18n } = useTranslation();
  const { can, scopeKey } = usePermissions();
  // The audit route and its API share the entry-level VIEW_AUDIT contract.
  const canViewAudit = can("VIEW_AUDIT", "AUDIT_EVENT", "entry");
  const enabled = canViewAudit && expanded.includes(HOST_ACTIVITY_SECTION_KEY);
  const query = useQuery({
    // The authorization scope is part of the key so a cached feed from another
    // principal or capability grid can never be shown to this one.
    queryKey: ["audit", "host", scopeKey, hostId],
    queryFn: () => listAuditLogs({ targetIds: [hostId], limit: 20 }),
    enabled,
  });
  const entries = query.data?.items ?? [];

  if (!canViewAudit) return null;

  return (
    <InspectorSection
      title={t("connections.inspector.events")}
      icon={History}
      sectionKey={HOST_ACTIVITY_SECTION_KEY}
      expanded={expanded}
      onToggle={onToggle}
    >
      {query.isPending ? (
        <div role="status" className="flex items-center justify-center py-6 text-xs text-muted-foreground">
          <Loader2 className="mr-2 h-3.5 w-3.5 animate-spin" /> {t("auditLog.loadingEvents")}
        </div>
      ) : query.isError ? (
        <div className="flex flex-wrap items-center justify-center gap-2 py-4">
          <p role="alert" className="text-xs text-muted-foreground">{t("auditLog.loadError")}</p>
          <Button size="sm" variant="outline" disabled={query.isFetching} onClick={() => void query.refetch()}>
            {t("retry")}
          </Button>
        </div>
      ) : entries.length === 0 ? (
        <div role="status" className="py-6 text-center">
          <p className="text-xs text-muted-foreground">{t("auditLog.noEntries")}</p>
          <p className="text-xs text-muted-foreground">{t("auditLog.noEntriesDescription")}</p>
        </div>
      ) : (
        <div className="space-y-1">
          {entries.map((entry) => (
            <div key={entry.id} className="flex items-start gap-3 rounded-md px-3 py-2 hover:bg-accent">
              <div className="mt-0.5 flex h-6 w-6 shrink-0 items-center justify-center rounded-md surface-inset">
                <History className="h-3 w-3 text-muted-foreground" />
              </div>
              <div className="min-w-0 flex-1">
                <p className="text-sm text-foreground [overflow-wrap:anywhere]">
                  {resolveAuditAction(entry.action, t, (key) => i18n.exists(key)).label}
                </p>
                <p className="text-xs text-muted-foreground [overflow-wrap:anywhere]">
                  {entry.actorRef?.label || entry.actor || "—"} · {formatAuditTimestamp(entry.timestamp, i18n.resolvedLanguage ?? i18n.language)}
                </p>
              </div>
            </div>
          ))}
        </div>
      )}
    </InspectorSection>
  );
}
