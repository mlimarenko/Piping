import { useMemo } from "react";
import { useTranslation } from "react-i18next";

import type { PlaybookRun } from "@/features/playbooks/api";
import { asJsonObject } from "@/features/playbooks/playbookPageFormat";
import { isTerminalStatus } from "@/features/playbooks/runPhase";
import { consoleOutputEvents, formatRunOutputEvent } from "@/features/playbooks/runOutput";
import { AnsibleEventLine, EmptyOutputState, RunDisclosure, RunEventLog } from "./RunOutputView";
import { useAccumulatedRunGroupEvents } from "./useAccumulatedRunGroupEvents";
import { RunOutcomeSummary } from "./RunOutcomeSummary";

export function RunGroupEventsPanel({ groupId, groupStatus, stopping, panelActive }: {
  groupId: string;
  groupStatus: PlaybookRun["status"] | null;
  stopping: boolean;
  panelActive: boolean;
}) {
  const { t } = useTranslation();
  const terminal = groupStatus !== null && isTerminalStatus(groupStatus);
  const emptyLabel = groupStatus === "canceled" ? "outputEmptyCanceled"
    : stopping ? "outputEmptyStopping"
    : terminal ? "noEvents" : "outputEmptyRunning";
  const { events, isPending, isError } = useAccumulatedRunGroupEvents(groupId, panelActive, terminal);
  const dependencyFailure = events.find(event => event.event_type === "run_group_completed" &&
    asJsonObject(event.payload).reason_code === "dependency_install_failed");
  const output = useMemo(() => consoleOutputEvents(events).flatMap(event => {
    if (event === dependencyFailure) return [];
    const message = formatRunOutputEvent(event);
    return message === null ? [] : [{ event, message }];
  }), [events, dependencyFailure]);

  return <>
    <RunOutcomeSummary events={events} loading={isPending} failed={isError} />
    {dependencyFailure && <p role="status" className="text-sm text-status-warning">{t("playbooks.runDetail.dependencyInstallFailed")}</p>}
    <RunDisclosure label={t("playbooks.nativeConsole.events")}>
      <RunEventLog>
        {isError ? <p role="alert" className="text-sm text-status-negative">{t("playbooks.runDetail.outputLoadFailed")}</p>
          : output.length === 0 ? <EmptyOutputState spinning={isPending || !terminal} message={t(`playbooks.runDetail.${emptyLabel}`)} />
          : output.map(({ event, message }) => <AnsibleEventLine key={event.id} event={event} message={message} />)}
      </RunEventLog>
    </RunDisclosure>
  </>;
}
