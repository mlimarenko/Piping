import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import "@xterm/xterm/css/xterm.css";
import { ActionGroup } from "@/shared/ui-primitives/action-group";
import { Button } from "@/shared/ui-primitives/button";
import { DropdownMenu, DropdownMenuTrigger, DropdownMenuContent, DropdownMenuItem } from "@/shared/ui-primitives/dropdown-menu";
import { ApiError } from "@/shared/api/client";
import { writeBrowserClipboardText } from "@/shared/lib/clipboard";
import SearchInput from "@/shared/ui-shared/SearchInput";
import { getRunGroupConsole } from "./api";
import { findConsoleText } from "./NativeRunConsoleModel";
import { ConsoleConflict, DurableConsoleModel } from "./DurableConsoleModel";

const EXPORT_LIMIT = 64 * 1024 * 1024;

export function NativeRunConsole({ groupId, label, finished = false }: {
  groupId: string;
  label: string;
  finished?: boolean;
}) {
  return <ConsoleSession key={groupId} groupId={groupId} label={label} finished={finished} />;
}

function ConsoleSession({ groupId, label, finished }: {
  groupId: string;
  label: string;
  finished: boolean;
}) {
  const { t } = useTranslation();
  const element = useRef<HTMLDivElement>(null);
  const searchField = useRef<HTMLInputElement>(null);
  const statusLine = useRef<HTMLParagraphElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const modelRef = useRef<DurableConsoleModel | null>(null);
  const followRef = useRef(true);
  const replayRef = useRef(true);
  const pendingFit = useRef<{ frame: number; row?: number } | null>(null);
  const pausedRow = useRef(0);
  const searchRow = useRef(0);
  const [following, setFollowing] = useState(true);
  const [query, setQuery] = useState("");
  const [notice, setNotice] = useState<"match" | "notFound" | "exported" | "prefixExported" | "exportFailed">();
  const [error, setError] = useState<"failed" | "conflict" | null>(null);
  const [retry, setRetry] = useState(0);
  const [complete, setComplete] = useState(false);
  const [hasDispatch, setHasDispatch] = useState(false);
  const [hasBytes, setHasBytes] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [loading, setLoading] = useState(true);
  const [outputHeight, setOutputHeight] = useState<number>();
  const hasOutput = outputHeight !== undefined;
  const exportAbort = useRef<AbortController | null>(null);
  const restoreRetryFocus = useRef(false);

  const pauseForNavigation = useCallback((row?: number) => {
    if (pendingFit.current) {
      if (row === undefined) {
        cancelAnimationFrame(pendingFit.current.frame);
        pendingFit.current = null;
      } else pendingFit.current.row = row;
    }
    replayRef.current = false;
    if (followRef.current) {
      followRef.current = false;
      setFollowing(false);
      pausedRow.current = terminalRef.current?.buffer.active.viewportY ?? 0;
    }
  }, []);

  const scrollBy = useCallback((terminal: Terminal, lines: number) => {
    const { viewportY, baseY } = terminal.buffer.active;
    const start = pendingFit.current?.row ?? viewportY;
    pauseForNavigation(Math.max(0, Math.min(start + lines, baseY)));
    if (!pendingFit.current) terminal.scrollLines(lines);
  }, [pauseForNavigation]);

  const navigate = (event: KeyboardEvent) => {
    const terminal = terminalRef.current;
    if (!terminal || event.altKey || event.metaKey || event.ctrlKey) return;
    const { baseY, length } = terminal.buffer.active;
    const pageSize = Math.max(1, terminal.rows - 1);
    let lines: number;
    switch (event.key) {
      case "Home": lines = -length; break;
      case "End": lines = length; break;
      case "ArrowUp": lines = -1; break;
      case "ArrowDown": lines = 1; break;
      case "PageUp": lines = -pageSize; break;
      case "PageDown": lines = pageSize; break;
      default: return;
    }
    if (!baseY) return;
    event.preventDefault();
    scrollBy(terminal, lines);
  };

  useEffect(() => {
    const host = element.current;
    if (!host) return;
    const fontSize = () => parseFloat(getComputedStyle(host).fontSize);
    const terminal = new Terminal({
      disableStdin: true, scrollback: 5000, convertEol: true, reflowCursorLine: true, minimumContrastRatio: 4.5,
      cursorInactiveStyle: "none", scrollOnUserInput: false, screenReaderMode: true,
      fontSize: fontSize(), lineHeight: 1.15, theme: {
        background: "#0b0d10", cursor: "#0b0d10", scrollbarSliderBackground: "#727780",
        scrollbarSliderHoverBackground: "#959ba5", scrollbarSliderActiveBackground: "#bcc1ca",
      },
    });
    const fit = new FitAddon();
    terminal.loadAddon(fit); terminal.open(host); fit.fit();
    // This is a read-only log. Let the browser handle Tab, shortcuts and selection.
    terminal.attachCustomKeyEventHandler(() => false);
    terminalRef.current = terminal;
    terminal.onScroll((row) => { if (!followRef.current) pausedRow.current = row; });
    // xterm paints whole rows, but its wheel handler moves the thumb in pixels.
    // Carry fractional motion until the text can move too. At either edge, scroll the page.
    let remainder = 0;
    const scroll = (event: TouchEvent | WheelEvent, rows: number) => {
      const { viewportY, baseY } = terminal.buffer.active;
      if (!event.cancelable || !rows || !Number.isFinite(rows)) return;
      if (rows * remainder < 0) remainder = 0;
      if (rows > 0 ? viewportY >= baseY : viewportY <= 0) {
        remainder = 0;
        return;
      }
      event.preventDefault();
      remainder += rows;
      const lines = Math.trunc(remainder);
      if (!lines) return;
      remainder -= lines;
      scrollBy(terminal, lines);
    };
    const scrollWheel = (event: WheelEvent) => {
      event.stopPropagation();
      if (event.ctrlKey || event.shiftKey) return;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 1
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? terminal.rows : terminal.rows / host.clientHeight;
      scroll(event, event.deltaY * unit);
    };
    let touchY = 0;
    const startTouch = (event: TouchEvent) => {
      remainder = 0;
      touchY = event.touches[0]?.clientY ?? 0;
    };
    const scrollTouch = (event: TouchEvent) => {
      const touch = event.touches[0];
      if (!touch || event.touches.length !== 1) return;
      scroll(event, (touchY - touch.clientY) * terminal.rows / host.clientHeight);
      touchY = touch.clientY;
    };
    host.addEventListener("wheel", scrollWheel, { passive: false, capture: true });
    host.addEventListener("touchstart", startTouch, { passive: true });
    host.addEventListener("touchmove", scrollTouch, { passive: false });
    let written = false;
    const fitToOutput = () => {
      if (!written) return;
      const { baseY, cursorY } = terminal.buffer.active;
      // xterm rounds its cell size after measuring the current font.
      const cellHeight = (terminal.element?.clientHeight ?? 0) / terminal.rows;
      setOutputHeight(Math.ceil((baseY + cursorY + 1) * cellHeight));
    };
    let pendingBreak = "";
    modelRef.current = new DurableConsoleModel((text) => {
      // Defer the final line break so an empty cursor row never adds a scrollbar.
      const output = pendingBreak + text;
      pendingBreak = output.endsWith("\n") ? "\n" : "";
      terminal.write(output.slice(0, output.length - pendingBreak.length), () => {
        written = true;
        if (replayRef.current) terminal.scrollToLine(0);
        else if (followRef.current) terminal.scrollToBottom(); else terminal.scrollToLine(pausedRow.current);
        fitToOutput();
      });
    });
    const observer = new ResizeObserver(() => {
      const { cols, rows } = terminal;
      const { viewportY, baseY } = terminal.buffer.active;
      const selection = terminal.getSelectionPosition();
      const size = fontSize();
      if (size !== terminal.options.fontSize) terminal.options.fontSize = size;
      fit.fit();
      fitToOutput();
      const vertical = cols === terminal.cols && rows !== terminal.rows;
      if (vertical && selection) {
        const { start, end } = selection;
        terminal.select(start.x, start.y, (end.y - start.y) * cols + end.x - start.x);
      }
      const requested = pendingFit.current?.row;
      if (pendingFit.current) cancelAnimationFrame(pendingFit.current.frame);
      // xterm can report the right row while its thumb still uses the old pixel range.
      // Anchor both from a known edge after the new range has been painted.
      const frame = requestAnimationFrame(() => {
        const target = pendingFit.current?.row;
        pendingFit.current = null;
        const buffer = terminal.buffer.active;
        if (!buffer.baseY) return;
        const row = target ?? (replayRef.current ? 0
          : followRef.current || viewportY === baseY ? buffer.baseY : vertical ? viewportY : buffer.viewportY);
        if (row >= buffer.baseY) return terminal.scrollLines(buffer.length);
        terminal.scrollLines(-buffer.length);
        if (row) terminal.scrollLines(row);
      });
      pendingFit.current = { frame, row: requested };
    });
    observer.observe(host);
    return () => {
      host.removeEventListener("wheel", scrollWheel, true);
      host.removeEventListener("touchstart", startTouch);
      host.removeEventListener("touchmove", scrollTouch);
      exportAbort.current?.abort();
      observer.disconnect();
      if (pendingFit.current) cancelAnimationFrame(pendingFit.current.frame);
      pendingFit.current = null;
      modelRef.current = null;
      terminalRef.current = null;
      terminal.dispose();
    };
  }, [groupId, scrollBy]);

  useEffect(() => {
    terminalRef.current?.textarea?.setAttribute("aria-label", label);
  }, [label]);

  useEffect(() => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const model = modelRef.current;
    if (!model) return () => controller.abort();
    const poll = async () => {
      try {
        const data = await getRunGroupConsole(groupId, {
          fromSequence: model.cursor, dispatchId: model.dispatchId ?? undefined, signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        const received = model.accept(data);
        setLoading(false);
        if (replayRef.current && !model.complete && received.chunks.length === 0) {
          replayRef.current = false;
          if (followRef.current) terminalRef.current?.scrollToBottom();
        }
        setError(null); setComplete(model.complete); setHasDispatch(model.dispatchId !== null); setHasBytes(model.cursor > 0);
        if (!model.complete) timer = setTimeout(() => { void poll(); }, received.chunks.length ? 0 : 1500);
      } catch (err) {
        if (!controller.signal.aborted) {
          const conflict = err instanceof ConsoleConflict || (err instanceof ApiError && err.status === 409);
          if (conflict) { exportAbort.current?.abort(); exportAbort.current = null; setExporting(false); }
          setLoading(false); setError(conflict ? "conflict" : "failed");
        }
      }
    };
    void poll();
    return () => { controller.abort(); if (timer) clearTimeout(timer); };
  }, [groupId, retry]);

  useLayoutEffect(() => {
    if (loading || !restoreRetryFocus.current) return;
    if (error === "failed" || (document.activeElement !== document.body && document.activeElement !== statusLine.current)) {
      restoreRetryFocus.current = false;
      return;
    }
    if (searchField.current) {
      restoreRetryFocus.current = false;
      searchField.current.focus({ preventScroll: true });
    } else {
      statusLine.current?.focus({ preventScroll: true });
    }
  }, [error, hasOutput, loading]);

  const exportPrefix = async (download: boolean) => {
    const source = modelRef.current;
    if (!source || source.dispatchId === null || error === "conflict" || exporting || exportAbort.current) return;
    const target = source.cursor;
    const dispatch = source.dispatchId;
    const sealed = source.complete;
    const controller = new AbortController(); exportAbort.current = controller; setExporting(true);
    try {
      const reader = new DurableConsoleModel(() => {});
      const parts: Uint8Array[] = [];
      let size = 0;
      while (reader.cursor < target) {
        const result = reader.accept(await getRunGroupConsole(groupId, {
          fromSequence: reader.cursor, dispatchId: dispatch, signal: controller.signal,
        }));
        if (controller.signal.aborted) return;
        if (reader.dispatchId !== dispatch || reader.dispatchAttempt !== source.dispatchAttempt || result.chunks.length === 0) throw new Error("Console prefix changed");
        for (const chunk of result.chunks) { if (chunk.sequence >= target) break; size += chunk.bytes.length; if (size > EXPORT_LIMIT) throw new Error("Export limit exceeded"); parts.push(chunk.bytes); }
      }
      const bytes = new Uint8Array(size); let offset = 0;
      for (const part of parts) { bytes.set(part, offset); offset += part.length; }
      if (download) {
        const url = URL.createObjectURL(new Blob([bytes.buffer], { type: "application/octet-stream" }));
        const link = document.createElement("a"); link.href = url; link.download = sealed ? "run-output.bin" : `run-output-prefix-${target}.bin`; link.click(); setTimeout(() => URL.revokeObjectURL(url), 1000);
      } else await writeBrowserClipboardText(new TextDecoder().decode(bytes));
      if (!controller.signal.aborted) setNotice(sealed ? "exported" : "prefixExported");
    } catch { if (!controller.signal.aborted) setNotice("exportFailed"); }
      finally { if (exportAbort.current === controller) { exportAbort.current = null; if (!controller.signal.aborted) setExporting(false); } }
  };

  const findNext = () => {
    const terminal = terminalRef.current;
    if (!terminal || !query) return;
    const row = findConsoleText(terminal, query, searchRow.current);
    searchRow.current = row === null ? 0 : row + 1;
    if (row !== null) pauseForNavigation(row);
    setNotice(row === null ? "notFound" : "match");
  };
  const consoleHeight = `calc(1rem + clamp(3.5rem, ${outputHeight ?? 0}px, min(65dvh, 42rem)))`;
  const updateQuery = (value: string) => {
    setQuery(value);
    searchRow.current = 0;
    setNotice(undefined);
    terminalRef.current?.clearSelection();
  };
  const status = loading ? t("playbooks.nativeConsole.loading", { defaultValue: "Loading output…" })
    : error === "conflict" ? t("playbooks.nativeConsole.conflict", { defaultValue: "Console dispatch changed. Output was stopped to avoid mixing runs." })
    : error === "failed" ? hasOutput
      ? t("playbooks.nativeConsole.refreshFailed", { defaultValue: "Could not load the rest of the output." })
      : t("playbooks.nativeConsole.loadFailed", { defaultValue: "Could not load output." })
    : !hasOutput ? complete
      ? t("playbooks.nativeConsole.empty", { defaultValue: "This run produced no console output." })
      : finished
        ? t("playbooks.nativeConsole.notReceived", { defaultValue: "No output has been received for this run." })
        : t("playbooks.nativeConsole.waiting", { defaultValue: "Waiting for output." })
    : null;
  const exportControl = (hasBytes || (hasDispatch && complete)) && <DropdownMenu>
    <DropdownMenuTrigger asChild>
      <Button variant="outline" type="button" className="max-sm:min-h-11" disabled={error === "conflict"} aria-busy={exporting}>
        {t("playbooks.nativeConsole.export", { defaultValue: "Export" })}
      </Button>
    </DropdownMenuTrigger>
    <DropdownMenuContent align="end">
      <DropdownMenuItem className="max-sm:min-h-11" disabled={exporting} onSelect={() => void exportPrefix(false)}>{t("playbooks.nativeConsole.copy", { defaultValue: "Copy" })}</DropdownMenuItem>
      <DropdownMenuItem className="max-sm:min-h-11" disabled={exporting} onSelect={() => void exportPrefix(true)}>{t("playbooks.nativeConsole.download", { defaultValue: "Download raw" })}</DropdownMenuItem>
    </DropdownMenuContent>
  </DropdownMenu>;
  return <section aria-label={label} className="contents">
    {hasOutput && <div className="flex flex-wrap items-center gap-2">
      <SearchInput ref={searchField} placeholder={t("playbooks.nativeConsole.search", { defaultValue: "Search output" })}
        containerClassName="w-full flex-1 basis-36 sm:max-w-sm" className="h-10 max-sm:h-11" value={query}
        onValueChange={updateQuery}
        onKeyDown={event => { if (event.key === "Enter" && query) { event.preventDefault(); findNext(); } }} />
      <ActionGroup align="start" className="max-sm:[&_button]:h-11">
        {query && <Button variant="outline" type="button" onClick={findNext}>{t("playbooks.nativeConsole.findNext", { defaultValue: "Find next" })}</Button>}
        {!complete && !error && <Button variant="outline" type="button" aria-pressed={following} onClick={() => { const next = !followRef.current; followRef.current = next; setFollowing(next); if (next) { replayRef.current = false; terminalRef.current?.scrollToBottom(); } else pausedRow.current = terminalRef.current?.buffer.active.viewportY ?? 0; }}>{following ? t("playbooks.nativeConsole.pause", { defaultValue: "Pause follow" }) : t("playbooks.nativeConsole.follow", { defaultValue: "Follow" })}</Button>}
        {exportControl}
      </ActionGroup>
    </div>}
    {status && <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 py-1">
      <p ref={statusLine} role={error && !loading ? "alert" : "status"} tabIndex={-1}
        className="rounded-sm text-sm text-muted-foreground focus-visible:outline-1 focus-visible:outline-offset-2 focus-visible:outline-current">{status}</p>
      {error === "failed" && <Button variant="outline" type="button" size="sm" className="max-sm:min-h-11" aria-disabled={loading}
        onClick={event => {
          if (loading) return;
          restoreRetryFocus.current = document.activeElement === event.currentTarget;
          setLoading(true);
          setRetry(value => value + 1);
        }}>{t("playbooks.nativeConsole.retry", { defaultValue: "Retry loading" })}</Button>}
      {!hasOutput && exportControl}
    </div>}
    {notice && <p role="status" className={notice === "match" ? "sr-only" : "text-sm"}>{t(`playbooks.nativeConsole.${notice}`)}</p>}
    <div className="min-w-0 rounded-md bg-[#0b0d10] p-2 focus-within:outline-1 focus-within:-outline-offset-1 focus-within:outline-white" hidden={!hasOutput}
      style={{ height: consoleHeight, minHeight: `min(11rem, ${consoleHeight})` }}
      onPointerDownCapture={event => { if (event.target instanceof Element && event.target.closest(".scrollbar")) pauseForNavigation(); }}
      onKeyDown={navigate}>
      <div className="h-full min-w-0 overflow-clip text-[0.875rem]" ref={element} />
    </div>
  </section>;
}
