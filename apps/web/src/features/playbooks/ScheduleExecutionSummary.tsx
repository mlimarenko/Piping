import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { surfaceAccess } from "@/app/access";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { Button } from "@/shared/ui-primitives/button";
import { listPlaybookRunGroups, type PlaybookSchedule } from "./api";
import { playbookScheduleRunHistoryHref } from "./playbookNavigation";
import { asJsonObject, formatDateTime } from "./playbookPageFormat";
import { runGroupOutcome, runGroupOutcomeLabelKey, runStatusLabelKey } from "./runPhase";

export function ScheduleExecutionSummary({ schedule, showLastResult = false }: Readonly<{ schedule: PlaybookSchedule; showLastResult?: boolean }>) {
  const { t, i18n } = useTranslation();
  const permissions = usePermissions();
  const metadata = asJsonObject(schedule.metadata);
  const ownerRevoked = !schedule.enabled && metadata.owner_migration_paused === true
    && metadata.owner_migration_pause_reason === "owner_access_revoked";
  const timeOptions = { timeZone: schedule.timezone, timeZoneName: "short" } as const;
  const canReadHistory = surfaceAccess.playbookRuns(permissions);
  const lastRun = useQuery({
    queryKey: ["playbooks", "run-groups", permissions.scopeKey, "schedule-latest", schedule.id],
    queryFn: () => listPlaybookRunGroups({ schedule_id: schedule.id, limit: 1 }),
    enabled: showLastResult && canReadHistory,
    retry: false,
  });
  const lastGroup = !lastRun.isError ? lastRun.data?.items.find(group => group.schedule_id === schedule.id) : undefined;
  const outcome = lastGroup ? runGroupOutcome(lastGroup) : null;
  const localTime = (at: string) => formatDateTime(at, i18n.language, timeOptions);
  const servicePrincipal = schedule.service_principal_id;
  return <div className="flex min-w-0 flex-wrap gap-x-3 gap-y-1 text-xs text-muted-foreground">
    {showLastResult && <span className="flex min-w-0 flex-wrap items-baseline gap-1">
      {t("playbooks.scheduleDraft.owner")}:{" "}
      {t(servicePrincipal ? "playbooks.scheduleDraft.ownerServicePrincipal" : "playbooks.scheduleDraft.ownerUser")}
    </span>}
    {schedule.enabled && schedule.next_run_at && <span>{t("playbooks.page.schedules.nextRun")}: {localTime(schedule.next_run_at)}</span>}
    {schedule.last_run_at && <span>{t("playbooks.page.schedules.lastEvaluation")}: {localTime(schedule.last_run_at)}</span>}
    {showLastResult && canReadHistory && (lastGroup
      ? <span>{t("playbooks.page.schedules.lastResult")}: {localTime(lastGroup.started_at ?? lastGroup.created_at)} · {t(outcome ? runGroupOutcomeLabelKey(outcome) : runStatusLabelKey(lastGroup.status))}</span>
      : lastRun.isSuccess && lastRun.data.items.length === 0 && <span>{t("playbooks.page.schedules.noRuns")}</span>)}
    {ownerRevoked && <p role="status" className="basis-full text-status-warning">{t("playbooks.scheduleDraft.ownerRevoked")}</p>}
    {canReadHistory && <Button asChild variant="link" size="sm"
      className="h-auto min-h-6 max-w-full justify-start whitespace-normal break-words px-0 text-left text-xs underline">
      <Link to={playbookScheduleRunHistoryHref(schedule.id)} aria-label={t("playbooks.scheduleDraft.runHistory", { name: schedule.name })}>{t("playbooks.page.runs.tab")}</Link>
    </Button>}
  </div>;
}
