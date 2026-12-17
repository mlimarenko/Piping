import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Link, useLocation } from "react-router";
import { ApiError } from "@/shared/api/client";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { InspectorCopyButton } from "@/shared/ui-shared/InspectorAction";
import { isCanonicalNotFound } from "./sync-api";
import { isSyncId, syncProviderQuery, syncSourceDetailHref } from "./syncSections";

interface SyncSourceReferenceProps {
  providerId: string;
  linkToSource?: boolean;
  copyLabel?: string;
}

export default function SyncSourceReference({
  providerId,
  linkToSource = false,
  copyLabel,
}: Readonly<SyncSourceReferenceProps>) {
  const { t } = useTranslation();
  const { scopeKey } = usePermissions();
  const location = useLocation();
  const valid = isSyncId(providerId);
  const provider = useQuery(syncProviderQuery(providerId, scopeKey));
  const status = provider.error instanceof ApiError ? provider.error.status : undefined;
  const label = !valid || isCanonicalNotFound(provider.error)
    ? t("inventory.sync.sourceDetail.notFound")
    : status === 401 || status === 403
      ? t("inventory.sync.sourceDetail.readForbidden")
      : provider.isError
        ? t("sync.mapping.sourceNameUnavailable")
        : provider.isSuccess
          ? provider.data.name
          : t("loading");

  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      {linkToSource ? (
        <Link
          to={syncSourceDetailHref(providerId, "overview", location)}
          className="truncate text-sm font-medium text-foreground hover:text-primary"
        >
          {label}
        </Link>
      ) : <span className="break-words">{label}</span>}
      <span className="group/inspector-row inline-flex min-w-0 items-center gap-1">
        <span className="break-all font-mono text-[11px] text-muted-foreground">{providerId}</span>
        <InspectorCopyButton label={copyLabel ?? t("sync.mapping.providerLabel")} value={providerId} />
      </span>
    </span>
  );
}
