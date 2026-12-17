import { memo, useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { ArrowDown, CheckCircle2, ChevronDown, Circle, Loader2, XCircle } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/shared/ui-primitives/collapsible";

import { cn } from "@/shared/lib/utils";
import { type PlaybookRun, type PlaybookRunEvent } from "@/features/playbooks/api";
import { runStatusLabelKey } from "@/features/playbooks/runPhase";
import { parseAnsiLine } from "@/features/playbooks/runOutput";
import { classifyEvent, keySegmentsByOffset, scopedEventMessage } from "./runEventText";

export function RunDisclosure({ label, children }: { label: string; children: ReactNode }) {
  return <Collapsible className="min-w-0 border-t border-border">
    <CollapsibleTrigger asChild>
      <Button type="button" variant="ghost" className="group h-auto min-h-11 w-full justify-start whitespace-normal px-2 py-2 text-left">
        <ChevronDown className="size-4 shrink-0 group-data-[state=closed]:-rotate-90" aria-hidden="true" />{label}
      </Button>
    </CollapsibleTrigger>
    <CollapsibleContent className="min-w-0 px-2 pb-2">{children}</CollapsibleContent>
  </Collapsible>;
}

export function RunEventLog({ children, follow = false, regionRef }: {
  children: ReactNode;
  follow?: boolean;
  regionRef?: RefObject<HTMLDivElement | null>;
}) {
  const { t } = useTranslation();
  const localRef = useRef<HTMLDivElement>(null);
  const viewport = regionRef ?? localRef;
  const [overflowing, setOverflowing] = useState(false);
  const [paused, setPaused] = useState(false);

  const sync = useEffectEvent(() => {
    const el = viewport.current;
    if (!el) return;
    const overflow = el.scrollHeight > el.clientHeight;
    setOverflowing(overflow);
    if (!overflow) setPaused(false);
    else if (follow && !paused) el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
  });
  useLayoutEffect(() => {
    const el = viewport.current;
    if (!el) return;
    const observer = new ResizeObserver(() => sync());
    observer.observe(el);
    if (el.firstElementChild) observer.observe(el.firstElementChild);
    return () => observer.disconnect();
  }, [viewport]);

  return <>
    <div ref={viewport} role="region" aria-label={t("playbooks.nativeConsole.events")}
      tabIndex={overflowing ? 0 : -1}
      className="max-h-[min(24rem,55dvh)] min-w-0 overflow-auto rounded-md bg-card p-2 focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring"
      onKeyDown={event => {
        if (!overflowing || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
        if (event.key !== "Home" && event.key !== "End") return;
        event.preventDefault();
        const home = event.key === "Home";
        if (follow) setPaused(home);
        event.currentTarget.scrollTo({ top: home ? 0 : event.currentTarget.scrollHeight, behavior: "instant" });
      }}
      onScroll={event => {
        const el = event.currentTarget;
        if (follow) setPaused(el.scrollHeight - el.scrollTop - el.clientHeight > 1);
      }}>
      <div className="flow-root">{children}</div>
    </div>
    {follow && paused && overflowing && <div className="flex justify-end p-2">
      <Button type="button" variant="outline" size="sm" onClick={() => {
        const el = viewport.current;
        if (!el) return;
        el.scrollTo({ top: el.scrollHeight, behavior: "instant" });
        el.focus({ preventScroll: true });
        el.scrollIntoView({ block: "nearest" });
        setPaused(false);
      }}>
        <ArrowDown className="size-4" aria-hidden="true" />
        {t("playbooks.runDetail.scrollToBottom")}
      </Button>
    </div>}
  </>;
}

export const AnsibleEventLine = memo(function AnsibleEventLine({
  event,
  message,
  selectedHost,
  selectedRunId,
}: {
  event: PlaybookRunEvent;
  message?: string;
  selectedHost?: string | null;
  selectedRunId?: string | null;
}) {
  const { colorClass, prefix, isHeader } = classifyEvent(event);
  const renderedMessage = message ?? scopedEventMessage(event, selectedHost, selectedRunId);
  // Raw console lines carry ansible's own ANSI colouring — render it verbatim as
  // coloured spans. Mapped/clean lines have no escapes and keep the semantic
  // classifyEvent colour. Memoised so growing the log doesn't re-parse every line.
  const segments = parseAnsiLine(renderedMessage);
  const colored = segments.length > 1 || segments[0]?.className !== "";
  // Key by cumulative character offset (content-derived, stable across renders)
  // rather than the array index, which the reconciler treats as positional.
  const keyedSegments = keySegmentsByOffset(segments);
  return (
    <div
      className={cn(
        "flex max-w-full gap-1 overflow-hidden font-mono text-sm leading-relaxed",
        !colored && colorClass,
        isHeader && "mt-3 border-t border-border/20 pt-2",
      )}
    >
      {prefix ? <span className="shrink-0 select-none">{prefix}</span> : null}
      <span className="min-w-0 whitespace-pre-wrap break-words [overflow-wrap:anywhere]">
        {/* Always render parsed segments: their text is escape-stripped, so a
            line that carries ANSI but no colour (only resets, or an all-escape
            separator) can never leak literal `[0;31m` codes. Coloured segments
            carry ANSI classes; uncoloured ones inherit the semantic
            `classifyEvent` colour from the container above. */}
        {keyedSegments.map(({ key, segment }) => (
          <span key={key} className={segment.className || undefined}>
            {segment.text}
          </span>
        ))}
      </span>
    </div>
  );
});

export function OutputEndMarker({
  status,
  canceled: canceledOverride = false,
}: {
  status: PlaybookRun["status"];
  canceled?: boolean;
}) {
  const { t } = useTranslation();
  const failed = status === "failed" || status === "timed_out";
  const canceled = !failed && (canceledOverride || status === "canceled");
  const unreported = !failed && !canceled && status === "unreported";
  let state: "failed" | "canceled" | "unreported" | "succeeded" = "succeeded";
  if (failed) state = "failed";
  else if (canceled) state = "canceled";
  else if (unreported) state = "unreported";
  let toneClass = "text-muted-foreground";
  if (failed) toneClass = "text-status-negative";
  else if (canceled) toneClass = "text-status-warning";
  let stateIcon = <CheckCircle2 className="h-3 w-3 shrink-0" />;
  if (failed) stateIcon = <XCircle className="h-3 w-3 shrink-0" />;
  else if (canceled || unreported) stateIcon = <Circle className="h-3 w-3 shrink-0" />;
  return (
    <div
      data-testid="run-output-end-marker"
      data-state={state}
      className={cn(
        "mt-3 flex items-center gap-2 border-t border-border pt-2 text-xs",
        toneClass,
      )}
    >
      {stateIcon}
      <span>
        {t("playbooks.runDetail.outputFinished", {
          status: t(canceled ? runStatusLabelKey("canceled") : runStatusLabelKey(status)),
        })}
      </span>
    </div>
  );
}

export function EmptyOutputState({
  spinning,
  message,
}: Readonly<{
  spinning: boolean;
  message: string;
}>) {
  return (
    <div className="flex flex-wrap items-center gap-2 px-2 py-3 text-sm text-muted-foreground">
      {spinning ? <Loader2 className="size-3 animate-spin" /> : null}
      <span>{message}</span>
    </div>
  );
}
