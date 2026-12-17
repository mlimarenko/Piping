import { useMemo, useRef, useState } from "react";
import { useCollectionPreviewFocus } from "@/shared/ui-shared/useCollectionPreviewFocus";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { FileText } from "lucide-react";

import { Badge } from "@/shared/ui-primitives/badge";
import { usePermissions } from "@/shared/auth/permissionsContext";
import {
  listPlaybookRunArtifacts,
  type PlaybookArtifact,
  type PlaybookRun,
  type PlaybookRunEvent,
} from "@/features/playbooks/api";
import {
  isTerminalStatus,
  isStopping,
  runStatusLabelKey,
  runStatusVariant,
} from "@/features/playbooks/runPhase";
import {
  consoleOutputEvents,
  formatRunOutputEvent,
} from "@/features/playbooks/runOutput";
import { usePlaybookRunStream } from "@/features/playbooks/usePlaybookRunStream";
import { ArtifactViewer } from "./ArtifactViewer";
import {
  AnsibleEventLine,
  EmptyOutputState,
  OutputEndMarker,
  RunEventLog,
} from "./RunOutputView";
import { formatArtifactTypeLabel, formatSize } from "./artifactFormat";
import { latestReadableStatusMessage } from "./runEventText";
import { useLiveRun } from "./useLiveRun";
import { RunOutcomeSummary } from "./RunOutcomeSummary";
import { useAccumulatedRunEvents } from "./useAccumulatedRunGroupEvents";

// ---------------------------------------------------------------------------
// RunEventsPanel — event stream with ansible-native colouring and auto-scroll
// ---------------------------------------------------------------------------

export function RunEventsPanel({
  run,
  panelActive,
  pollPerRun,
  addressed = false,
  blockedBeforeDispatch = false,
}: {
  run: PlaybookRun;
  panelActive: boolean;
  pollPerRun: boolean;
  addressed?: boolean;
  blockedBeforeDispatch?: boolean;
}) {
  const { t } = useTranslation();
  const { scopeKey } = usePermissions();
  const [viewingArtifact, setViewingArtifact] = useState<PlaybookArtifact | null>(null);

  const seedTerminal = isTerminalStatus(run.status);
  const live = useLiveRun(run, panelActive, pollPerRun);

  // Live WS stream while the run is non-terminal.
  const stream = usePlaybookRunStream(run.id, panelActive && !seedTerminal && !blockedBeforeDispatch && !addressed);

  const effectiveStatus = stream.status ?? live.status;
  const terminal = isTerminalStatus(effectiveStatus);
  const canceled = effectiveStatus === "canceled";
  // Stopping: cancel_requested_at is available from the polled live run data.
  const runIsStopping = isStopping(effectiveStatus, live.cancel_requested_at);
  const effectiveExitCode = stream.exitCode ?? live.exit_code ?? null;
  const eventsQuery = useAccumulatedRunEvents(run.id, panelActive && !blockedBeforeDispatch && (!stream.isLive || terminal), terminal);
  const polledEvents = useMemo(() => addressed
    ? eventsQuery.events.filter(event => event.run_id === run.id && event.run_group_id === run.run_group_id)
    : eventsQuery.events, [addressed, eventsQuery.events, run.id, run.run_group_id]);
  const events = useMemo(
    () => (eventsQuery.isError || blockedBeforeDispatch ? [] : stream.events.length > 0 ? stream.events : polledEvents),
    [eventsQuery.isError, blockedBeforeDispatch, stream.events, polledEvents],
  );
  const outputEvents = useMemo(() => consoleOutputEvents(events), [events]);
  const renderedOutputEvents = useMemo(
    () =>
      outputEvents
        .map((event) => ({
          event,
          message: formatRunOutputEvent(event),
        }))
        .filter(
          (item): item is { event: PlaybookRunEvent; message: string } =>
            item.message !== null,
        ),
    [outputEvents],
  );
  const statusMessage = useMemo(() => latestReadableStatusMessage(events), [events]);
  const showSpinner =
    !blockedBeforeDispatch && !eventsQuery.isError && renderedOutputEvents.length === 0 &&
    (stream.isLive ||
      (!terminal && !eventsQuery.isError) ||
      (!stream.isLive && eventsQuery.isPending));
  let emptyOutputMessage = t("playbooks.runDetail.noEvents");
  if (canceled) emptyOutputMessage = t("playbooks.runDetail.outputEmptyCanceled");
  else if (runIsStopping) emptyOutputMessage = t("playbooks.runDetail.outputEmptyStopping");
  else if (!terminal) emptyOutputMessage = t("playbooks.runDetail.outputEmptyRunning");

  const artifactsQuery = useQuery({
    queryKey: ["playbooks", "run-artifacts", run.id, scopeKey],
    queryFn: () => listPlaybookRunArtifacts(run.id, { limit: 50 }),
    enabled: panelActive && !blockedBeforeDispatch && !eventsQuery.isError,
    refetchInterval: terminal ? false : 5000,
  });
  const artifacts = blockedBeforeDispatch || eventsQuery.isError || artifactsQuery.isError ? [] : artifactsQuery.data?.items ?? [];
  const activeArtifact = addressed && viewingArtifact
    ? artifacts.find(artifact => artifact.id === viewingArtifact.id) ?? null
    : viewingArtifact;

  const regionRef = useRef<HTMLDivElement>(null);
  const artifactFocus = useCollectionPreviewFocus(regionRef, panelActive);

  return (
    <div className="min-w-0 shrink-0 space-y-2">
      {!blockedBeforeDispatch && <RunOutcomeSummary events={polledEvents} loading={eventsQuery.isPending} failed={eventsQuery.isError} />}
      <div className="rounded-md bg-card">
        <div className="flex flex-wrap items-center gap-2 px-3 py-2">
          <h3 className="text-sm font-medium">{t("playbooks.nativeConsole.events")}</h3>
          <Badge variant={runIsStopping ? "status-staging" : runStatusVariant(effectiveStatus)} className="rounded-md">
            {t(runIsStopping ? "playbooks.runStatus.stopping" : runStatusLabelKey(effectiveStatus))}
          </Badge>
          {stream.isLive && !terminal && <span className="text-xs font-medium text-status-positive">{t("playbooks.runDetail.live")}</span>}
          {effectiveExitCode !== null && <span className="text-xs tabular-nums text-muted-foreground">
            {t("playbooks.runDetail.exitCode", { code: effectiveExitCode })}
          </span>}
          {statusMessage && <p className="basis-full text-sm text-muted-foreground [overflow-wrap:anywhere]">{statusMessage}</p>}
        </div>
        <RunEventLog follow regionRef={regionRef}>
          {eventsQuery.isError ? (
            <p role="alert" className="text-sm text-status-negative">{t("playbooks.runDetail.outputLoadFailed")}</p>
          ) : showSpinner ? (
            <EmptyOutputState spinning message={emptyOutputMessage} />
          ) : renderedOutputEvents.length === 0 ? (
            <EmptyOutputState spinning={false} message={emptyOutputMessage} />
          ) : (
            renderedOutputEvents.map(({ event, message }) => (
              <AnsibleEventLine
                key={event.event_sequence}
                event={event}
                message={message}
              />
            ))
          )}
          {terminal && renderedOutputEvents.length > 0 && <OutputEndMarker status={effectiveStatus} />}
        </RunEventLog>
      </div>

      {artifacts.length > 0 ? (
        <div className="rounded-md bg-card">
          <div className="flex items-center gap-1.5 px-3 py-2">
            <FileText className="h-3 w-3 text-muted-foreground" />
            <span className="text-sm font-medium text-foreground">
              {t("playbooks.runDetail.artifacts", { count: artifacts.length })}
            </span>
          </div>
          <div className="divide-y divide-border/25">
            {artifacts.map((artifact) => (
              <button
                key={artifact.id}
                type="button"
                onClick={event => { artifactFocus.capture(event.currentTarget); setViewingArtifact(artifact); }}
                className="flex min-h-11 w-full flex-wrap items-center justify-between gap-2 px-3 py-2 text-left transition-colors hover:bg-accent focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring"
              >
                <span className="min-w-0 text-sm font-medium text-foreground [overflow-wrap:anywhere]">
                  {artifact.name}
                </span>
                <span className="flex min-w-0 flex-wrap items-center gap-1.5 [overflow-wrap:anywhere]">
                  <span className="text-xs text-muted-foreground">
                    {formatSize(artifact.content_size_bytes)}
                  </span>
                  <span className="rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground">
                    {formatArtifactTypeLabel(artifact.artifact_type, t)}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {activeArtifact !== null ? (
        <ArtifactViewer
          artifact={activeArtifact}
          onClose={() => setViewingArtifact(null)}
          onCloseAutoFocus={artifactFocus.onCloseAutoFocus}
        />
      ) : null}
    </div>
  );
}
