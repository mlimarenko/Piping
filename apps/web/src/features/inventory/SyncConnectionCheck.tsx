import { useId } from "react";
import { useTranslation } from "react-i18next";
import { Link2, Loader2 } from "lucide-react";
import { useApiMutation } from "@/shared/api/hooks";
import { Button } from "@/shared/ui-primitives/button";
import type { SyncProvider } from "@/shared/api/types";
import { validateProvider } from "./sync-api";
import { sourcePreflightMissing } from "./sourceConnectionGuard";

export default function SyncConnectionCheck({ provider, canExecute, blockedReason }: Readonly<{
  provider: SyncProvider;
  canExecute: boolean;
  blockedReason?: string;
}>) {
  const { t } = useTranslation();
  const statusId = useId();
  const disabledReason = blockedReason ?? (sourcePreflightMissing(provider)
    ? t("inventory.sync.preflightRequiredForCheck")
    : undefined);
  const check = useApiMutation({ mutationFn: () => validateProvider(provider.id) });
  const status = check.error?.status;
  const blocked = Boolean(disabledReason);
  const label = !canExecute || status === 401 || status === 403
    ? "inventory.sync.sourceDetail.checkForbidden"
    : check.isPending
      ? "inventory.sync.sourceDetail.checkPending"
      : check.data?.ok === true
        ? "inventory.sync.sourceDetail.checkPassed"
        : check.isError || check.isSuccess
          ? "inventory.sync.sourceDetail.checkFailed"
          : "inventory.sync.sourceDetail.checkUnknown";

  return (
    <div className="flex flex-wrap items-center gap-2">
      <span id={statusId} role="status" className="text-sm">{blocked ? disabledReason : t(label)}</span>
      {canExecute && (
        <Button type="button" size="sm" variant="outline" onClick={() => check.mutate()} disabled={check.isPending || blocked}
          aria-describedby={statusId}>
          {check.isPending ? <Loader2 className="size-4 animate-spin" aria-hidden /> : <Link2 className="size-4" aria-hidden />}
          {t("inventory.sync.testConnection")}
        </Button>
      )}
    </div>
  );
}
