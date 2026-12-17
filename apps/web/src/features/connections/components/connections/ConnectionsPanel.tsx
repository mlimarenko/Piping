import { Suspense, useId, useRef, useCallback, useEffect, useEffectEvent, useLayoutEffect, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { X, XCircle, ChevronUp, ChevronDown, ChevronLeft, ChevronRight, WifiOff, Loader2, RotateCcw, ExternalLink, PanelBottom, PanelRight, SquareStack, ListChecks } from "lucide-react";
import { beginPanelPointerResize } from "@/shared/ui-shared/panelPointerResize";
import SessionPaneChrome, { PaneActionItems } from "./SessionPaneChrome";
import { paneRectStyle, defaultSessionPaneLayout, normalizeSessionPaneLayout, reconcilePaneLayout, selectPaneSession, sessionPanes, paneGeometry, paneSplitBounds, resizePaneSplit, MIN_SESSION_PANE_SIZE, type SessionPaneLayout } from "./sessionPaneLayout";
import SessionProtocolIcon from "./SessionProtocolIcon";
import { Button } from "@/shared/ui-primitives/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/shared/ui-primitives/tabs";
import { Hint, TooltipText } from "@/shared/ui-shared/Hint";
import { ErrorBoundary } from "@/shared/ui-shared/ErrorBoundary";
import PageState from "@/shared/ui-shared/PageState";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/shared/ui-primitives/tooltip";
import SurfaceCard from "@/shared/ui-shared/SurfaceCard";
import PaneResizer from "@/shared/ui-shared/PaneResizer";
import TabStrip from "@/shared/ui-shared/TabStrip";
import { clampConnectionsPanelSize, CONNECTIONS_PANEL_MIN_SIZES } from "./panelState";
import LiveSessionViewer from "@/features/connections/components/connections/LiveSessionViewer";
import SessionHealthBar from "@/features/connections/components/connections/SessionHealthBar";
import SessionToolsMenu from "@/features/connections/components/connections/SessionToolsMenu";
import SessionViewMenu from "@/features/connections/components/connections/SessionViewMenu";
import RdpFileBrowserPanel from "@/features/connections/components/connections/RdpFileBrowserPanel";
import SshFileBrowserPanel from "@/features/connections/components/connections/SshFileBrowserPanel";
import type { RdpFilesystem } from "@/features/connections/adapters/ws/rdpFilesystem";
import {
  writeBrowserClipboardText,
  type RemoteClipboardController,
} from "@/features/connections/adapters/ws/remoteClipboard";
import {
  clampSshFileBrowserSize,
  getSshFileBrowserMaxSize,
  loadSshFileBrowserState,
  saveSshFileBrowserState,
  SSH_FILE_BROWSER_MIN_SIZES,
  type FileBrowserPlacement,
  type PersistedSshFileBrowserState,
} from "@/features/connections/components/connections/fileBrowserState";
import { cn } from "@/shared/lib/utils";
import { useSessionViewport } from "@/features/connections/hooks/useSessionViewport";
import { notify } from "@/shared/lib/notifications";
import type { LiveSession } from "@/features/connections/ConnectionsWorkspace";
import { isSessionWsConnectable } from "@/features/connections/adapters/ws/urls";
import { lazyRoute } from "@/shared/lib/routeLazy";
import { playbookStatusDotClassName, type PlaybookTab } from "@/features/playbooks/playbookTabs";
import type { ManagedLaunchCreatedHandler } from "@/features/playbooks/ManagedLaunchPreparation";
import { runStatusLabelKey } from "@/features/playbooks/runPhase";
import { playbookRunGroupHref } from "@/features/playbooks/playbookNavigation";

const PlaybookTabViewer = lazyRoute(() => import("@/features/playbooks/PlaybookTabViewer"));

export type DockPosition = "bottom" | "right";

const FILE_BROWSER_TERMINAL_RESERVED_SIZE: Record<FileBrowserPlacement, number> = {
  bottom: 160,
  right: 320,
};

const FILE_BROWSER_KEYBOARD_STEP = 24;
const FILE_BROWSER_KEYBOARD_LARGE_STEP = 96;

interface FileBrowserSplitBounds {
  width: number;
  height: number;
}

function fileBrowserAvailableSize(
  placement: FileBrowserPlacement,
  bounds: FileBrowserSplitBounds | null,
): number | undefined {
  if (!bounds) return undefined;
  const axisSize = placement === "right" ? bounds.width : bounds.height;
  if (!Number.isFinite(axisSize) || axisSize <= 0) return undefined;
  return axisSize - FILE_BROWSER_TERMINAL_RESERVED_SIZE[placement];
}

interface Props {
  onInspectSession?: (session: LiveSession) => void;
  canInspectSession?: (session: LiveSession) => boolean;
  focusRequest?: number;
  paneLayout?: SessionPaneLayout | null;
  onPaneLayoutChange?: (layout: SessionPaneLayout) => void;
  mobile?: boolean;
  visible?: boolean;
  sessions: LiveSession[];
  activeSessionId: string | null;
  onSelectSession: (id: string | null) => void;
  onCloseSession: (id: string) => void;
  onCloseAllSessions: () => void;
  onDetachSession: (id: string) => void;
  /** Playbook run tabs — rendered after session tabs in the same strip. */
  playbookTabs: PlaybookTab[];
  activePlaybookTabId: string | null;
  onSelectPlaybookTab: (id: string) => void;
  onClosePlaybookTab: (id: string) => void;
  onPlaybookLaunchCreated?: ManagedLaunchCreatedHandler;
  /**
   * Open every session in a single new window, preserving the current tab
   * order. Optional: the in-panel close-all button is always available, but
   * detach-all only appears when this callback is wired.
   */
  onDetachAllSessions?: () => void;
  /** Reorder the in-panel session tabs by dragging. Called on a successful drop. */
  onReorderSessions?: (fromIndex: number, toIndex: number) => void;
  onReconnectSession: (session: LiveSession) => void;
  /**
   * Status transition for a session. `closeInfo` carries the WebSocket close
   * frame on disconnect/failure so callers can classify the error (network,
   * auth, server) and surface a specific user-facing notification.
   */
  onSessionStatusChange: (
    id: string,
    status: LiveSession["status"],
    closeInfo?: { code?: number; reason?: string },
  ) => void;
  expanded: boolean;
  onToggleExpand: () => void;
  dockPosition: DockPosition;
  onChangeDock: (pos: DockPosition) => void;
  panelSize: number;
  panelMaxSize?: number;
  onPanelResize: (size: number) => void;
}

function desktopPanelStyleFor(
  isBottom: boolean,
  expanded: boolean,
  size: number,
): CSSProperties {
  if (isBottom) return expanded ? { height: size } : { height: "2.75rem" };
  if (expanded) return { width: size, flexShrink: 0, order: 1 };
  return { width: 36, order: 1 };
}

const ConnectionsPanel = ({
  onInspectSession, canInspectSession, focusRequest = 0,
  paneLayout: persistedPaneLayout, onPaneLayoutChange,
  mobile = false, visible = true,
  sessions, activeSessionId, onSelectSession: notifySessionSelection, onCloseSession, onDetachSession,
  onDetachAllSessions, onReorderSessions,
  onCloseAllSessions, onReconnectSession, onSessionStatusChange,
  playbookTabs, activePlaybookTabId, onSelectPlaybookTab, onClosePlaybookTab, onPlaybookLaunchCreated,
  expanded, onToggleExpand, dockPosition, onChangeDock, panelSize, panelMaxSize, onPanelResize
}: Props) => {
  const { t } = useTranslation();
  const viewportRef = useSessionViewport(mobile);
  const [gridSize, setGridSize] = useState<{ width: number; height: number } | null>(null);
  const gridObserver = useRef<ResizeObserver | null>(null);
  const gridRef = useCallback((node: HTMLDivElement | null) => {
    gridObserver.current?.disconnect();
    if (!node) return;
    const measure = () => {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) setGridSize({ width: rect.width, height: rect.height });
    };
    gridObserver.current = new ResizeObserver(measure);
    gridObserver.current.observe(node);
    measure();
  }, []);
  // HTML5 drag-reorder state for the tab strip. `dragIndex` is the index of the
  // tab currently being dragged; `dragOverIndex` is the slot the cursor is over
  // (drop target). Both null when no drag is in progress.
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const activePlaybookTab = playbookTabs.find((tab) => tab.id === activePlaybookTabId) ?? null;
  const persistedLayout = normalizeSessionPaneLayout(persistedPaneLayout);
  const persistedSignature = JSON.stringify(persistedLayout);
  const [paneState, setPaneState] = useState(() => {
    const initialLayout = persistedLayout ?? defaultSessionPaneLayout(activeSessionId);
    return {
      layout: initialLayout,
      selectedId: activeSessionId,
      persistedSignature, sessionIds: sessions.map(s => s.id).join(","),
    };
  });
  let layout = reconcilePaneLayout(paneState.layout, sessions.map(session => session.id));
  if (persistedSignature !== paneState.persistedSignature) {
    layout = reconcilePaneLayout(persistedLayout ?? layout, sessions.map(session => session.id));
  }
  if (activeSessionId && activeSessionId !== paneState.selectedId) {
    layout = selectPaneSession(layout, activeSessionId);
  }
  const sessionIds = sessions.map(s => s.id).join(",");
  if (activeSessionId !== paneState.selectedId || persistedSignature !== paneState.persistedSignature || sessionIds !== paneState.sessionIds) {
    setPaneState({ layout, selectedId: activeSessionId, persistedSignature, sessionIds });
  }
  const panes = sessionPanes(layout.root);
  const groupedSessionIds = new Set(panes.flatMap(pane => pane.sessionId ? [pane.sessionId] : []));
  const groupedSessions = panes.length > 1 ? sessions.filter(session => groupedSessionIds.has(session.id)) : [];
  const layoutRef = useRef(layout);
  useEffect(() => { layoutRef.current = layout; });
  // Group-member navigation changes focus/maximize, not assignments. Persist
  // that change too, while standalone navigation remains layout-neutral.
  const reconciliationInput = useRef({ sessionIds, activeSessionId });
  const persistReconciledLayout = useEffectEvent((sessionsChanged: boolean) => {
    const next = layoutRef.current;
    const selectingGroupMember = activeSessionId !== null && next.root.kind === "split" && sessionPanes(next.root).some(pane => pane.sessionId === activeSessionId);
    if (sessionsChanged || (selectingGroupMember && JSON.stringify(next) !== persistedSignature)) onPaneLayoutChange?.(next);
  });
  useEffect(() => {
    const previous = reconciliationInput.current;
    if (previous.sessionIds === sessionIds && previous.activeSessionId === activeSessionId) return;
    reconciliationInput.current = { sessionIds, activeSessionId };
    persistReconciledLayout(previous.sessionIds !== sessionIds);
  }, [sessionIds, activeSessionId]);
  const showingGroup = panes.length > 1 && (activeSessionId === null || groupedSessionIds.has(activeSessionId));
  const focusedSessionId = panes.find(pane => pane.id === layout.focusedPaneId)?.sessionId;
  const activeSession = activePlaybookTab ? undefined : sessions.find(s => s.id === (showingGroup ? focusedSessionId : activeSessionId));
  const changePaneLayout = (next: SessionPaneLayout, persist = true) => {
    layoutRef.current = next;
    setPaneState({ layout: next, selectedId: activeSessionId, persistedSignature, sessionIds });
    if (persist) onPaneLayoutChange?.(next);
    const selected = sessionPanes(next.root).find(pane => pane.id === next.focusedPaneId)?.sessionId;
    if (selected !== activeSessionId) notifySessionSelection(selected ?? null);
  };
  const activeTab = activePlaybookTab ? `playbook:${activePlaybookTab.id}` : showingGroup ? "group" : `session:${activeSessionId}`;
  const panelId = useId();
  const selectTab = (value: string) => {
    if (value === "group") notifySessionSelection(focusedSessionId ?? null);
    else if (value.startsWith("session:")) notifySessionSelection(value.slice(8));
    else if (value.startsWith("playbook:")) onSelectPlaybookTab(value.slice(9));
  };
  const focusPane = (paneId: string) => changePaneLayout({ ...layout, focusedPaneId: paneId });
  const geometry = paneGeometry(layout.root, undefined, mobile);
  const singleOccupiedPane = !showingGroup && Boolean(activeSession);
  const standaloneLayout = defaultSessionPaneLayout(activeSessionId);
  const paneHeaderOffset = singleOccupiedPane ? "0px" : "var(--session-pane-header-height)";
  const visiblePaneCount = layout.maximizedPaneId ? 1 : panes.length;
  const minimumGridHeight = mobile && showingGroup
    ? `calc(${visiblePaneCount} * (${MIN_SESSION_PANE_SIZE.height}px + ${paneHeaderOffset}))`
    : undefined;
  const sessionRect = (sessionId: string): CSSProperties => {
    if (!showingGroup) return paneRectStyle({ x: 0, y: 0, width: 100, height: 100 });
    const pane = geometry.find(item => item.node.kind === "pane" && item.node.sessionId === sessionId);
    const rect = layout.maximizedPaneId ? { x: 0, y: 0, width: 100, height: 100 } : pane?.rect;
    if (!rect) return {};
    return { ...paneRectStyle(rect), top: `calc(${rect.y}% + ${paneHeaderOffset})`, height: `calc(${rect.height}% - ${paneHeaderOffset})` };
  };
  const renderSessionHealth = (session: LiveSession, compact = false) => session.protocol === "cctv" ? null : (
    <SessionHealthBar key={session.id} sessionId={session.id}
      enabled={visible && expanded && !activePlaybookTab}
      viewerStatus={session.status}
      className={mobile ? "size-11 min-h-11 min-w-11" : compact ? "size-7" : undefined}
      onConnectionLost={session.protocol === "rdp" || session.protocol === "vnc"
        ? () => onSessionStatusChange(session.id, "failed") : undefined} />
  );
  const activeSessionCanConnect = activeSession
    ? isSessionWsConnectable(activeSession.websocketUrl)
    : false;
  const resizeCleanup = useRef<(() => void) | null>(null);
  const [fileBrowserSessionId, setFileBrowserSessionId] = useState<string | null>(null);
  // RDP redirected drives, keyed by session id. Set when guacd exposes the
  // drive (client `filesystem` instruction), cleared when the viewer unmounts.
  const [rdpFilesystems, setRdpFilesystems] = useState<Record<string, RdpFilesystem>>({});
  const [clipboardControllers, setClipboardControllers] =
    useState<Record<string, RemoteClipboardController>>({});
  const [fileBrowserState, setFileBrowserState] = useState(loadSshFileBrowserState);
  const [fileBrowserSplitBounds, setFileBrowserSplitBounds] =
    useState<FileBrowserSplitBounds | null>(null);
  const fileBrowserStateRef = useRef(fileBrowserState);
  const fileBrowserSplitObserverRef = useRef<ResizeObserver | null>(null);
  const tabBarNode = useRef<HTMLDivElement | null>(null);
  const handleRdpFilesystem = useCallback((sessionId: string, fs: RdpFilesystem | null) => {
    setRdpFilesystems((current) => {
      if (fs) return { ...current, [sessionId]: fs };
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }, []);
  const clearClipboardController = useCallback((sessionId: string) => {
    setClipboardControllers((current) => {
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }, [setClipboardControllers]);
  const handleClipboardController = useCallback((
    sessionId: string,
    controller: RemoteClipboardController | null,
  ) => {
    setClipboardControllers((current) => {
      if (controller) return { ...current, [sessionId]: controller };
      if (!(sessionId in current)) return current;
      const next = { ...current };
      delete next[sessionId];
      return next;
    });
  }, [setClipboardControllers]);
  const handleRemoteClipboardText = (session: LiveSession, text: string) => {
    if (!visible || !expanded || activePlaybookTab || session.id !== focusedSessionId) return;
    void writeBrowserClipboardText(text).then(
      () => {
        notify("success", t("connections.clipboard.received"), {
          description: t("connections.clipboard.receivedDescription", {
            protocol: session.protocol.toUpperCase(),
            host: session.hostName,
          }),
          source: "connections",
        });
      },
      () => {
        notify("warning", t("connections.clipboard.receiveFailed"), {
          description: t("connections.clipboard.receiveFailedDescription"),
          source: "connections",
        });
      },
    );
  };
  const handleSendClipboard = useCallback((session: LiveSession) => {
    const controller = clipboardControllers[session.id];
    if (!controller) return;
    if (!navigator.clipboard?.readText) {
      notify("warning", t("connections.clipboard.sendUnavailable"), {
        description: t("connections.clipboard.sendUnavailableDescription"),
        source: "connections",
      });
      return;
    }
    void navigator.clipboard.readText().then(
      (text) => {
        if (!text) {
          notify("info", t("connections.clipboard.empty"), { source: "connections" });
          return;
        }
        try {
          controller.sendText(text);
          notify("success", t("connections.clipboard.sent"), {
            description: t("connections.clipboard.sentDescription", {
              protocol: session.protocol.toUpperCase(),
              host: session.hostName,
            }),
            source: "connections",
          });
        } catch {
          notify("error", t("connections.clipboard.sendFailed"), {
            description: t("connections.clipboard.sendFailedDescription"),
            source: "connections",
          });
        }
      },
      () => {
        notify("warning", t("connections.clipboard.readFailed"), {
          description: t("connections.clipboard.readFailedDescription"),
          source: "connections",
        });
      },
    );
  }, [clipboardControllers, t]);
  const handleCloseSession = useCallback((sessionId: string) => {
    clearClipboardController(sessionId);
    onCloseSession(sessionId);
  }, [clearClipboardController, onCloseSession]);
  const handleCloseAllSessions = useCallback(() => {
    setClipboardControllers((current) => (Object.keys(current).length > 0 ? {} : current));
    onCloseAllSessions();
  }, [onCloseAllSessions, setClipboardControllers]);
  const handleReconnectSession = useCallback((session: LiveSession) => {
    clearClipboardController(session.id);
    onReconnectSession(session);
  }, [clearClipboardController, onReconnectSession]);

  const sessionSupportsFileBrowser = useCallback(
    (session: LiveSession): boolean =>
      session.status === "connected" &&
      (session.protocol === "ssh" ||
        (session.protocol === "rdp" && !!rdpFilesystems[session.id])),
    [rdpFilesystems],
  );

  const activeSessionFileBrowserOpen =
    !!activeSession &&
    sessionSupportsFileBrowser(activeSession) &&
    fileBrowserSessionId === activeSession.id;
  const activeVncSshFileSessions =
    activeSession?.protocol === "vnc"
      ? sessions.filter(
          (session) =>
            session.hostId === activeSession.hostId &&
            session.protocol === "ssh" &&
            session.status === "connected",
        )
      : [];
  const activeVncSshFileSession =
    activeSession?.username
      ? activeVncSshFileSessions.find((session) => session.username === activeSession.username) ??
        activeVncSshFileSessions[0]
      : activeVncSshFileSessions[0];

  useEffect(() => {
    fileBrowserStateRef.current = fileBrowserState;
  }, [fileBrowserState]);

  const returnToTab = useRef(false);
  const wasVisible = useRef(visible);
  useLayoutEffect(() => {
    const revealed = visible && !wasVisible.current;
    wasVisible.current = visible;
    if ((!revealed && !returnToTab.current) || !expanded || !visible) return;
    returnToTab.current = false;
    if (document.activeElement === document.body) {
      tabBarNode.current?.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
    }
  }, [activeTab, sessions.length, playbookTabs.length, expanded, visible]);

  const setFileBrowserSplitElement = useCallback((node: HTMLDivElement | null) => {
    fileBrowserSplitObserverRef.current?.disconnect();
    fileBrowserSplitObserverRef.current = null;

    if (!node || typeof ResizeObserver === "undefined") {
      setFileBrowserSplitBounds(null);
      return;
    }

    const updateBounds = () => {
      const rect = node.getBoundingClientRect();
      setFileBrowserSplitBounds((current) => {
        const next = {
          width: Math.round(rect.width),
          height: Math.round(rect.height),
        };
        return current?.width === next.width && current.height === next.height
          ? current
          : next;
      });
    };

    updateBounds();
    const observer = new ResizeObserver(updateBounds);
    observer.observe(node);
    fileBrowserSplitObserverRef.current = observer;
  }, [setFileBrowserSplitBounds]);

  const statusIcon = (status: LiveSession["status"]) => {
    switch (status) {
      case "connected": return <span aria-hidden className="size-1.5 shrink-0 rounded-full bg-status-positive" />;
      case "connecting": return <Loader2 className="size-3 shrink-0 motion-safe:animate-spin text-status-warning" />;
      case "reconnecting": return <RotateCcw className="size-3 shrink-0 motion-safe:animate-spin text-status-warning" />;
      default: return <WifiOff className={cn("size-3 shrink-0", status === "failed" && "text-status-negative")} />;
    }
  };

  const statusLabel = (status: LiveSession["status"]) =>
    t(`connections.sessionStatus.${status}`);

  useEffect(() => () => {
    resizeCleanup.current?.();
    fileBrowserSplitObserverRef.current?.disconnect();
  }, []);

  const updateFileBrowserState = useCallback((
    updater: (state: PersistedSshFileBrowserState) => PersistedSshFileBrowserState,
    persist = true,
  ) => {
    setFileBrowserState((current) => {
      const next = updater(current);
      fileBrowserStateRef.current = next;
      if (persist) saveSshFileBrowserState(next);
      return next;
    });
  }, [setFileBrowserState]);

  const startPointerResize = useCallback((event: React.PointerEvent<HTMLElement>, axis: "x" | "y", change: (delta: number) => void, finish?: () => void) => {
    if (event.button !== 0 || !event.isPrimary) return;
    resizeCleanup.current?.();
    resizeCleanup.current = beginPanelPointerResize(event, axis, change, () => {
      resizeCleanup.current = null;
      finish?.();
    });
  }, []);

  const onFileBrowserResizePointerDown = useCallback((event: React.PointerEvent<HTMLDivElement>, placement: FileBrowserPlacement) => {
    const splitRoot = event.currentTarget.closest("[data-ssh-file-browser-split]");
    const rect = splitRoot instanceof HTMLElement ? splitRoot.getBoundingClientRect() : null;
    const available = rect ? fileBrowserAvailableSize(placement, rect) : undefined;
    const size = fileBrowserStateRef.current.sizes[placement];
    startPointerResize(event, placement === "bottom" ? "y" : "x", delta => {
      updateFileBrowserState(current => ({ ...current, sizes: { ...current.sizes, [placement]: clampSshFileBrowserSize(placement, size - delta, available) } }), false);
    }, () => saveSshFileBrowserState(fileBrowserStateRef.current));
  }, [updateFileBrowserState, startPointerResize]);

  const onFileBrowserResizeKeyDown = useCallback((
    event: React.KeyboardEvent<HTMLDivElement>,
    placement: FileBrowserPlacement,
    currentSize: number,
    availableSize?: number,
  ) => {
    const step = event.shiftKey ? FILE_BROWSER_KEYBOARD_LARGE_STEP : FILE_BROWSER_KEYBOARD_STEP;
    let nextSize: number | null = null;
    if (event.key === "Home") {
      nextSize = SSH_FILE_BROWSER_MIN_SIZES[placement];
    } else if (event.key === "End") {
      nextSize = getSshFileBrowserMaxSize(placement, availableSize);
    } else if (placement === "right" && event.key === "ArrowLeft") {
      nextSize = currentSize + step;
    } else if (placement === "right" && event.key === "ArrowRight") {
      nextSize = currentSize - step;
    } else if (placement === "bottom" && event.key === "ArrowUp") {
      nextSize = currentSize + step;
    } else if (placement === "bottom" && event.key === "ArrowDown") {
      nextSize = currentSize - step;
    }

    if (nextSize === null) return;
    event.preventDefault();
    updateFileBrowserState((current) => ({
      ...current,
      sizes: {
        ...current.sizes,
        [placement]: clampSshFileBrowserSize(placement, nextSize, availableSize),
      },
    }));
  }, [updateFileBrowserState]);

  const isBottom = mobile || dockPosition === "bottom";
  const effectiveFileBrowserPlacement: FileBrowserPlacement =
    (typeof window !== "undefined" && window.innerWidth < 768) || (!isBottom && panelSize < 680)
      ? "bottom"
      : fileBrowserState.placement;
  // When docked on the right and collapsed, the panel is a narrow 36px strip.
  // A horizontal tab bar clips its labels/controls there, so render a vertical
  // rail instead: stacked session icons + the expand / dock / close controls.
  const collapsedRail = !expanded && !isBottom;
  const desktopPanelStyle = desktopPanelStyleFor(isBottom, expanded, panelSize);
  const panelStyle = mobile
    ? { height: "var(--session-viewport-height, 100dvh)", top: "var(--session-viewport-top, 0px)" }
    : desktopPanelStyle;

  return (
    <div
      ref={viewportRef}
      data-testid="session-workspace"
      className={cn(
        "flex min-w-0 max-w-full overflow-hidden shrink-0",
        mobile ? "fixed inset-x-0 z-50 w-full flex-col bg-background pt-[env(safe-area-inset-top)]" : "animate-slide-up",
        isBottom ? "w-full flex-col" : "flex-row",
        !visible && "hidden"
      )}
      style={panelStyle}
    >
      {/* Resize handle */}
      {expanded && !mobile && (
        <PaneResizer orientation={isBottom ? "vertical" : "horizontal"} reverse
          size={panelSize} min={CONNECTIONS_PANEL_MIN_SIZES[dockPosition]}
          max={clampConnectionsPanelSize(dockPosition, Number.MAX_SAFE_INTEGER, panelMaxSize)}
          onResize={onPanelResize} label={t("connections.workspace.resizeSessions")} />
      )}

      <Tabs value={activeTab} onValueChange={selectTab} asChild>
      <SurfaceCard className={cn("@container/session relative flex flex-col flex-1 overflow-hidden min-h-0 min-w-0 rounded-none", !isBottom && "rounded-l-lg")}>
        {!mobile && <Hint content={expanded ? t("connections.collapse") : t("connections.expand")}><Button
          className="absolute right-0 top-1.5 z-20" variant="ghost" size="icon-sm"
          onClick={onToggleExpand} aria-label={expanded ? t("connections.collapse") : t("connections.expand")}>
          {isBottom ? (expanded ? <ChevronDown className="h-4 w-4" /> : <ChevronUp className="h-4 w-4" />)
            : (expanded ? <ChevronRight className="h-4 w-4" /> : <ChevronLeft className="h-4 w-4" />)}
        </Button></Hint>}
        {/* Collapsed right-dock rail: vertical strip so labels/controls stay visible */}
        {collapsedRail ? (
          <div className="flex flex-1 flex-col items-center w-full pt-10 pb-1.5 gap-1 min-h-0">
            <div className="w-6 border-t border-border/30 my-0.5" />
            <div role="toolbar" aria-label={t("connections.switchSession")} aria-orientation="vertical" className="flex flex-col items-center gap-1 w-full overflow-y-auto min-h-0"
              onKeyDown={event => {
                if (!["ArrowUp", "ArrowDown", "Home", "End"].includes(event.key)) return;
                const tabs = Array.from(event.currentTarget.querySelectorAll("button"));
                const index = tabs.indexOf(event.target as HTMLButtonElement);
                if (index < 0 || !tabs.length) return;
                event.preventDefault();
                const next = event.key === "Home" ? 0 : event.key === "End" ? tabs.length - 1
                  : (index + (event.key === "ArrowDown" ? 1 : -1) + tabs.length) % tabs.length;
                tabs[next]?.focus();
              }}>
              {sessions.map((session, index) => (
                <Hint key={session.id} content={`${session.protocol.toUpperCase()} · ${session.hostName} · ${statusLabel(session.status)}`}><button
                  type="button"
                  aria-current={!activePlaybookTab && session.id === activeSessionId}
                  tabIndex={!activePlaybookTab && (session.id === activeSessionId || (!activeSessionId && index === 0)) ? 0 : -1}
                  onClick={() => { returnToTab.current = true; notifySessionSelection(session.id); onToggleExpand(); }}
                  aria-label={`${session.protocol.toUpperCase()} · ${session.hostName} · ${statusLabel(session.status)}`}
                  className={cn(
                    "flex w-7 flex-col items-center gap-1 rounded-md py-1.5 transition-colors shrink-0",
                    !activePlaybookTab && session.id === activeSessionId
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:text-foreground hover:bg-accent"
                  )}
                >
                  {statusIcon(session.status)}
                  <SessionProtocolIcon protocol={session.protocol} compact />
                </button></Hint>
              ))}
              {playbookTabs.map((tab, index) => (
                <Hint key={tab.id} content={`${tab.playbookName} · ${tab.hostSummary} · ${t(runStatusLabelKey(tab.phase))}`}><button
                  type="button"
                  aria-current={tab.id === activePlaybookTabId}
                  tabIndex={tab.id === activePlaybookTabId || (!activeSessionId && !activePlaybookTabId && sessions.length === 0 && index === 0) ? 0 : -1}
                  onClick={() => { returnToTab.current = true; onSelectPlaybookTab(tab.id); onToggleExpand(); }}
                  aria-label={`${tab.playbookName} · ${tab.hostSummary} · ${t(runStatusLabelKey(tab.phase))}`}
                  className={cn(
                    "relative flex w-7 flex-col items-center gap-1 rounded-md py-1.5 transition-colors shrink-0",
                    tab.id === activePlaybookTabId
                      ? "bg-accent text-foreground"
                      : "text-muted-foreground hover:text-foreground hover:bg-accent"
                  )}
                >
                  <ListChecks className="h-3.5 w-3.5" />
                  <span
                    aria-hidden
                    className={cn("absolute right-1 top-1 h-1.5 w-1.5 rounded-full", playbookStatusDotClassName(tab.phase))}
                  />
                </button></Hint>
              ))}
            </div>
            <div className="mt-auto flex flex-col items-center gap-1 w-full">
              <div className="w-6 border-t border-border/30 my-0.5" />
              <Hint content={t("connections.dockBottom")}><Button
                variant="ghost" size="icon-sm"
                onClick={() => onChangeDock("bottom")}
                aria-label={t("connections.dockBottom")}
              >
                <PanelBottom className="h-4 w-4" />
              </Button></Hint>
              {sessions.length > 0 && (
                <Hint content={t("connections.closeAllSessions")}><Button
                  variant="ghost"
                  size="icon-sm"
                  className="text-muted-foreground hover:text-destructive"
                  onClick={handleCloseAllSessions}
                  aria-label={t("connections.closeAllSessions")}
                >
                  <XCircle className="h-4 w-4" />
                </Button></Hint>
              )}
            </div>
          </div>
        ) : (
        /* Tab bar */
        <div data-session-controls className={cn("flex min-w-0 items-center shrink-0 min-h-11 border-b border-border", mobile && "flex-wrap", !mobile && "pr-9",
          expanded && "@max-[19rem]/session:flex-wrap")}>
          {mobile && (
            <Button variant="ghost" size="icon" className="size-11 shrink-0"
              onClick={onToggleExpand} aria-label={t("connections.detachedGroupBack")}>
              <ChevronLeft className="size-5" aria-hidden="true" />
            </Button>
          )}
          <TabStrip className={cn("session-tab-strip min-w-0 flex-1", mobile && "order-last basis-full",
            expanded && "@max-[19rem]/session:order-last @max-[19rem]/session:basis-full")}>
            <TabsList ref={tabBarNode} aria-label={t("connections.switchSession")}
              onMouseDownCapture={event => {
                // Pressing the current tab dismisses the inspector without changing tabs.
                if (event.button === 0 && !event.ctrlKey && (event.target as Element).closest('[role="tab"][aria-selected="true"]')) selectTab(activeTab);
              }}
              onKeyDown={event => {
                if (["Enter", " "].includes(event.key) && (event.target as Element).matches('[role="tab"][aria-selected="true"]')) selectTab(activeTab);
              }}>
            {panes.length > 1 && <Hint content={groupedSessions.map(session => `${session.protocol.toUpperCase()} · ${session.hostName}`).join("\n")}><TabsTrigger value="group" aria-controls={panelId}
              className="flex min-w-0 items-center gap-1.5 text-sm">
              <SquareStack className="size-4 shrink-0" aria-hidden="true" />
              {t("connections.panes.group")} · {groupedSessions.length}
            </TabsTrigger></Hint>}
            <TooltipProvider delayDuration={300}>
            {sessions.map((session, index) => {
              if (groupedSessions.some(member => member.id === session.id)) return null;
              const details = !mobile && (session.hostRole || session.hostSite || session.hostRegion || session.hostTenant || session.hostCluster);
              const labelClass = "line-clamp-2 min-w-0 text-left leading-tight whitespace-normal hyphens-none";
              return (
              <Tooltip key={session.id}>
                  <div
                    draggable={onReorderSessions !== undefined}
                    onDragStart={(e) => {
                      if (!onReorderSessions) return;
                      setDragIndex(index);
                      e.dataTransfer.effectAllowed = "move";
                      // Required by Firefox; the value is ignored.
                      e.dataTransfer.setData("text/plain", session.id);
                    }}
                    onDragOver={(e) => {
                      if (dragIndex === null) return;
                      e.preventDefault();
                      e.dataTransfer.dropEffect = "move";
                      if (dragOverIndex !== index) setDragOverIndex(index);
                    }}
                    onDragLeave={() => {
                      if (dragOverIndex === index) setDragOverIndex(null);
                    }}
                    onDrop={(e) => {
                      e.preventDefault();
                      if (onReorderSessions && dragIndex !== null && dragIndex !== index) {
                        onReorderSessions(dragIndex, index);
                      }
                      setDragIndex(null);
                      setDragOverIndex(null);
                    }}
                    onDragEnd={() => {
                      setDragIndex(null);
                      setDragOverIndex(null);
                    }}
                    className={cn(
                      "relative flex shrink-0 items-center text-sm whitespace-nowrap",
                      dragIndex === index && "opacity-50",
                      dragOverIndex === index && dragIndex !== null && dragIndex !== index && "ring-1 ring-primary",
                      onReorderSessions !== undefined && "cursor-grab active:cursor-grabbing",
                    )}
                  >
                    <TooltipTrigger asChild><TabsTrigger
                      value={`session:${session.id}`} aria-controls={panelId} aria-description={statusLabel(session.status)}
                      className={cn("flex items-center gap-1.5 py-0.5", mobile ? "pr-[44px]" : "pr-9")}
                    >
                      {statusIcon(session.status)}
                      <span className="@max-[14rem]:sr-only"><SessionProtocolIcon protocol={session.protocol} /></span>
                      {details ? <span className={labelClass}>{session.hostName}</span>
                        : <TooltipText className={labelClass}>{session.hostName}</TooltipText>}
                    </TabsTrigger></TooltipTrigger>
                    <Hint content={t("connections.closeSession")}><Button variant="ghost" size={mobile ? "icon-lg" : "icon-sm"}
                      type="button"
                      onClick={() => { returnToTab.current = true; handleCloseSession(session.id); }}
                      className="absolute right-0 z-10 rounded-sm text-foreground hover:text-destructive"
                      aria-label={`${t("connections.closeSession")}: ${session.hostName}`}
                    >
                      <X className="h-3 w-3" />
                    </Button></Hint>
                  </div>
                {details && <TooltipContent side="bottom" className="text-xs">
                  <div className="space-y-0.5">
                    <div className="font-medium">{session.hostName}</div>
                    <div className="font-mono text-xs uppercase text-muted-foreground">
                      {session.protocol} · {statusLabel(session.status)}
                    </div>
                    {session.hostRole && (
                      <div><span className="text-muted-foreground">{t("connections.columns.role")}:</span> {session.hostRole}</div>
                    )}
                    {session.hostSite && (
                      <div><span className="text-muted-foreground">{t("connections.columns.site")}:</span> {session.hostSite}</div>
                    )}
                    {session.hostRegion && (
                      <div><span className="text-muted-foreground">{t("connections.filtersPanel.region")}:</span> {session.hostRegion}</div>
                    )}
                    {session.hostTenant && (
                      <div><span className="text-muted-foreground">{t("connections.columns.tenant")}:</span> {session.hostTenant}</div>
                    )}
                    {session.hostCluster && (
                      <div><span className="text-muted-foreground">{t("connections.filtersPanel.cluster")}:</span> {session.hostCluster}</div>
                    )}
                  </div>
                </TooltipContent>}
              </Tooltip>
              );
            })}
            </TooltipProvider>
            {sessions.length > 0 && playbookTabs.length > 0 && (
              <div
                aria-hidden
                data-testid="tab-kind-divider"
                className="mx-1 h-5 w-px shrink-0 self-center bg-border/40"
              />
            )}
            <TooltipProvider delayDuration={300}>
            {playbookTabs.map((tab) => (
              <Tooltip key={tab.id}>
                  <div className="relative flex shrink-0 items-center text-sm whitespace-nowrap">
                    <TooltipTrigger asChild><TabsTrigger
                      value={`playbook:${tab.id}`} aria-controls={panelId} aria-description={t(runStatusLabelKey(tab.phase))}
                      className={cn("flex items-center gap-1.5 py-0.5", mobile ? "pr-[88px]" : "pr-16")}
                    >
                      <span
                        aria-hidden
                        className={cn("h-1.5 w-1.5 shrink-0 rounded-full", playbookStatusDotClassName(tab.phase))}
                      />
                      <ListChecks className="h-3 w-3 shrink-0 @max-[14rem]:hidden" />
                      <span className="line-clamp-2 min-w-0 text-left leading-tight whitespace-normal">{tab.playbookName} · {tab.hostSummary}</span>
                    </TabsTrigger></TooltipTrigger>
                    <Hint content={t("playbookTab.detachTab")}><Button variant="ghost" size={mobile ? "icon-lg" : "icon-sm"}
                      type="button"
                      onClick={() => window.open(playbookRunGroupHref(tab.groupId), "_blank")}
                      className={cn("absolute z-10 rounded-sm text-foreground hover:text-primary", mobile ? "right-[44px]" : "right-8")}
                      aria-label={`${t("playbookTab.detachTab")}: ${tab.playbookName}`}
                    >
                      <ExternalLink className="h-3 w-3" />
                    </Button></Hint>
                    <Hint content={t("playbookTab.closeTab")}><Button variant="ghost" size={mobile ? "icon-lg" : "icon-sm"}
                      type="button"
                      onClick={() => { returnToTab.current = true; onClosePlaybookTab(tab.id); }}
                      className="absolute right-0 z-10 rounded-sm text-foreground hover:text-destructive"
                      aria-label={`${t("playbookTab.closeTab")}: ${tab.playbookName}`}
                    >
                      <X className="h-3 w-3" />
                    </Button></Hint>
                  </div>
                <TooltipContent side="bottom" className="text-xs">
                  <div className="space-y-0.5">
                    <div className="font-medium">{tab.playbookName}</div>
                    <div className="text-xs text-muted-foreground">
                      {tab.hostSummary} · {t(runStatusLabelKey(tab.phase))}
                    </div>
                  </div>
                </TooltipContent>
              </Tooltip>
            ))}
            </TooltipProvider>
            </TabsList>
          </TabStrip>
          {mobile && activeSession && <span className="min-w-0 flex-1 truncate px-2 text-sm text-muted-foreground">{statusLabel(activeSession.status)}</span>}
          <div className="ml-auto flex items-center gap-0.5 px-1.5 shrink-0">
            {singleOccupiedPane && activeSession && renderSessionHealth(activeSession)}
            {activeSession && (activeSession.protocol === "rdp" || activeSession.protocol === "vnc") && (
              <SessionViewMenu session={activeSession} onReconnectSession={handleReconnectSession} />
            )}
            {activeSession && (
              <SessionToolsMenu
                  session={activeSession}
                  onInspectSession={onInspectSession && (canInspectSession?.(activeSession) ?? true)
                    ? () => onInspectSession(activeSession) : undefined}
                  paneActions={singleOccupiedPane ? <PaneActionItems node={sessionPanes(standaloneLayout.root)[0]!} number={1} layout={standaloneLayout} paneSize={gridSize} onChange={changePaneLayout} mobile={mobile} splitBlockedReason={panes.length > 1 ? "returnToGroup" : undefined} /> : undefined}
                  onChangeDock={!mobile ? () => onChangeDock(isBottom ? "right" : "bottom") : undefined}
                  dockTarget={isBottom ? "right" : "bottom"}
                  dockLabel={isBottom ? t("connections.dockRight") : t("connections.dockBottom")}
                  onDetachAllSessions={!mobile && sessions.length > 1 ? onDetachAllSessions : undefined}
                  onDetachSession={onDetachSession}
                  onReconnectSession={handleReconnectSession}
                  onCloseSession={handleCloseSession}
                  onCloseAllSessions={handleCloseAllSessions}
                  isFileBrowserOpen={activeSessionFileBrowserOpen}
                  isRdpDriveReady={!!rdpFilesystems[activeSession.id]}
                  isVncSshFileBrowserReady={!!activeVncSshFileSession}
                  isClipboardReady={!!clipboardControllers[activeSession.id]}
                  onSendClipboard={
                    clipboardControllers[activeSession.id]
                      ? () => handleSendClipboard(activeSession)
                      : undefined
                  }
                  onToggleFileBrowser={() => {
                    if (activeSession.protocol === "vnc" && activeVncSshFileSession) {
                      setFileBrowserSessionId(activeVncSshFileSession.id);
                      notifySessionSelection(activeVncSshFileSession.id);
                      return;
                    }
                    setFileBrowserSessionId((current) =>
                      current === activeSession.id ? null : activeSession.id,
                    );
                  }}
                />
            )}
            {!activeSession && <Hint content={isBottom ? t("connections.dockRight") : t("connections.dockBottom")}><Button
              variant="ghost" size="icon-sm"
              className={mobile ? "hidden" : undefined}
              onClick={() => onChangeDock(isBottom ? "right" : "bottom")}
              aria-label={isBottom ? t("connections.dockRight") : t("connections.dockBottom")}
            >
              {isBottom ? <PanelRight className="h-4 w-4" /> : <PanelBottom className="h-4 w-4" />}
            </Button></Hint>}
          </div>
        </div>
        )}

        {/* One persistent panel keeps live viewers mounted across tab and dock changes. */}
        <TabsContent value={activeTab} id={panelId} forceMount
          className={cn("min-h-0 flex-1 flex-col rounded-none border-0 bg-transparent p-0", expanded ? "flex" : "hidden")}>
        {sessions.length > 0 && (
          <div className={cn("flex-1 min-h-0 min-w-0 flex-col", activePlaybookTab ? "hidden" : "flex")}>
            <div className={cn("min-h-0 min-w-0 flex-1", mobile ? "overflow-y-auto" : "overflow-hidden")}>
            <div ref={gridRef} data-session-pane-grid className="relative h-full min-h-0 min-w-0 overflow-hidden"
              style={{ "--session-pane-header-height": mobile ? "max(44px, 2.75rem)" : "2.25rem",
                minHeight: minimumGridHeight } as CSSProperties}>
              {showingGroup && <SessionPaneChrome layout={layout} sessions={sessions} onChange={changePaneLayout} onFocus={focusPane} gridSize={gridSize} mobile={mobile} renderHealth={renderSessionHealth}
                onResize={(event, split, rect) => {
                  const bounds = event.currentTarget.closest("[data-session-pane-grid]")?.getBoundingClientRect();
                  if (!bounds) return;
                  const { extent: size, min, max } = paneSplitBounds(split, rect, bounds);
                  if (size <= 0) return;
                  startPointerResize(event, split.direction === "horizontal" ? "x" : "y", delta => changePaneLayout(resizePaneSplit(layout, split.id, Math.max(min, Math.min(max, split.ratio + delta / size))), false), () => onPaneLayoutChange?.(layoutRef.current));
                }} />}
              {sessions.filter((session) => (
                session.status !== "idle" &&
                // A CCTV console renders a REST panel with no websocket, so it is
                // exempt from the ws-connectable gate the proxied sessions must
                // pass to mount their viewer.
                (session.protocol === "cctv" ||
                  isSessionWsConnectable(session.websocketUrl))
              )).map((session) => {
                const assignedPane = panes.find(pane => pane.sessionId === session.id);
                const isVisible = !activePlaybookTab && (showingGroup
                  ? !!assignedPane && (!layout.maximizedPaneId || assignedPane.id === layout.maximizedPaneId)
                  : session.id === activeSessionId);
                const isActive = isVisible && (!showingGroup || assignedPane?.id === layout.focusedPaneId) && visible && expanded;
                return (
                  <div
                    key={session.id}
                    className={cn(
                      "absolute min-h-0 min-w-0 overflow-hidden",
                      isVisible ? "z-10 visible" : "z-0 invisible pointer-events-none",
                    )}
                    style={sessionRect(session.id)}
                    aria-hidden={!isVisible}
                    data-session-pane-viewer={session.id}
                    onPointerDownCapture={() => { if (assignedPane && !isActive) focusPane(assignedPane.id); }}
                  >
	                    {isVisible && !isActive && <button type="button" className="absolute inset-0 z-20 cursor-pointer bg-transparent" aria-label={t("connections.panes.focusSession", { protocol: session.protocol.toUpperCase(), host: session.hostName })} onClick={() => assignedPane && focusPane(assignedPane.id)} />}
	                    {(() => {
	                      const sessionRdpFilesystem =
	                        session.protocol === "rdp" ? rdpFilesystems[session.id] : undefined;
	                      const showFileBrowser =
	                        fileBrowserSessionId === session.id &&
	                        sessionSupportsFileBrowser(session);
	                      const fileBrowserPlacement = effectiveFileBrowserPlacement;
	                      const fileBrowserAvailable = fileBrowserAvailableSize(
	                        fileBrowserPlacement,
	                        fileBrowserSplitBounds,
	                      );
	                      const fileBrowserSize = clampSshFileBrowserSize(
	                        fileBrowserPlacement,
	                        fileBrowserState.sizes[fileBrowserPlacement],
	                        fileBrowserAvailable,
	                      );
	                      const fileBrowserMaxSize = getSshFileBrowserMaxSize(
	                        fileBrowserPlacement,
	                        fileBrowserAvailable,
	                      );

	                      return (
	                        <div
	                          inert={!isActive}
	                          ref={showFileBrowser && isActive ? setFileBrowserSplitElement : undefined}
	                          data-ssh-file-browser-split={showFileBrowser ? "" : undefined}
	                          className={cn(
	                            "flex h-full min-h-0 min-w-0",
                            showFileBrowser
                              ? fileBrowserPlacement === "right"
                                ? "flex-row"
                                : "flex-col"
                              : "flex-col",
                          )}
                        >
                          <div
                            className={cn(
                              "flex min-h-0 min-w-0 flex-col",
                              showFileBrowser ? "flex-1" : "h-full w-full",
                            )}
                          >
                            <div className="min-h-0 flex-1">
                              <LiveSessionViewer
                                sessionId={session.id}
                                protocol={session.protocol}
                                websocketUrl={session.websocketUrl}
                                hostId={session.hostId}
                                targetId={session.hostId}
                                focusRequest={isActive ? focusRequest : 0}
                                  isActive={isActive && visible}
                                 isVisible={isVisible && visible && expanded}
                                onOpen={() => onSessionStatusChange(session.id, "connected")}
                                onClose={(clean, code, reason) => {
                                  if (session.status === "reconnecting") return;
                                  onSessionStatusChange(
                                    session.id,
                                    clean ? "disconnected" : "failed",
                                    { code, reason },
                                  );
                                }}
                                onReconnect={() => handleReconnectSession(session)}
                                onRdpFilesystem={
                                  session.protocol === "rdp"
                                    ? (fs) => handleRdpFilesystem(session.id, fs)
                                    : undefined
                                }
                                onClipboardControllerChange={
                                  session.protocol === "rdp" || session.protocol === "vnc"
                                    ? (controller) => handleClipboardController(session.id, controller)
                                    : undefined
                                }
                                onRemoteClipboardText={
                                  session.protocol === "rdp" || session.protocol === "vnc"
                                    ? (text) => handleRemoteClipboardText(session, text)
                                    : undefined
                                }
                              />
                            </div>
                          </div>
                          {showFileBrowser ? (
                            <>
	                              <div
	                                role="separator"
	                                aria-orientation={fileBrowserPlacement === "right" ? "vertical" : "horizontal"}
	                                aria-label={t("connections.toolsMenu.resizeFileBrowser")}
	                                aria-valuemin={SSH_FILE_BROWSER_MIN_SIZES[fileBrowserPlacement]}
	                                aria-valuemax={fileBrowserMaxSize}
	                                aria-valuenow={fileBrowserSize}
	                                aria-valuetext={`${fileBrowserSize}px`}
	                                tabIndex={0}
	                                className={cn(
	                                  "shrink-0 bg-border/55 transition-colors hover:bg-primary/35 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/60 active:bg-primary/45",
	                                  fileBrowserPlacement === "right"
	                                    ? "w-1.5 cursor-ew-resize"
	                                    : "h-1.5 cursor-ns-resize",
	                                )}
	                                onPointerDown={(event) => onFileBrowserResizePointerDown(event, fileBrowserPlacement)}
	                                onKeyDown={(event) =>
	                                  onFileBrowserResizeKeyDown(
	                                    event,
	                                    fileBrowserPlacement,
	                                    fileBrowserSize,
	                                    fileBrowserAvailable,
	                                  )
	                                }
	                              />
                              <div
                                className={cn(
                                  "min-h-0 min-w-0 overflow-hidden border-border/60 bg-background",
                                  fileBrowserPlacement === "right"
                                    ? "border-l"
                                    : "border-t",
                                )}
                                style={
                                  fileBrowserPlacement === "right"
                                    ? { width: fileBrowserSize }
                                    : { height: fileBrowserSize }
                                }
                              >
                                {session.protocol === "rdp" && sessionRdpFilesystem ? (
                                  <RdpFileBrowserPanel
                                    session={session}
                                    filesystem={sessionRdpFilesystem}
                                    placement={fileBrowserPlacement}
                                    onChangePlacement={(placement) => {
                                      updateFileBrowserState((current) => ({
                                        ...current,
                                        placement,
                                        sizes: {
                                          ...current.sizes,
                                          [placement]: clampSshFileBrowserSize(
                                            placement,
                                            current.sizes[placement],
                                          ),
                                        },
                                      }));
                                    }}
                                    onClose={() => setFileBrowserSessionId(null)}
                                  />
                                ) : (
                                  <SshFileBrowserPanel
                                    session={session}
                                    placement={fileBrowserPlacement}
                                    onChangePlacement={(placement) => {
                                      updateFileBrowserState((current) => ({
                                        ...current,
                                        placement,
                                        sizes: {
                                          ...current.sizes,
                                          [placement]: clampSshFileBrowserSize(
                                            placement,
                                            current.sizes[placement],
                                          ),
                                        },
                                      }));
                                    }}
                                    onClose={() => setFileBrowserSessionId(null)}
                                  />
                                )}
                              </div>
                            </>
                          ) : null}
                        </div>
                      );
                    })()}
                  </div>
                );
              })}
              {activeSession?.status === "connecting" && activeSessionCanConnect && (
                <div style={sessionRect(activeSession.id)} className="absolute z-20 flex flex-col items-center justify-center gap-3 bg-background p-4 text-center">
                  <Loader2
                    className="h-8 w-8 animate-spin text-primary"
                    data-testid="connections-session-connecting"
                  />
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-foreground">
                      {t("connections.connectingSession")}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {activeSession.protocol.toUpperCase()} · {activeSession.hostName}
                    </p>
                  </div>
                </div>
              )}
              {activeSession && activeSession.protocol !== "cctv" &&
                activeSession.status !== "idle" &&
                !activeSessionCanConnect && (
                <div style={sessionRect(activeSession.id)} className="absolute z-20 flex flex-col items-center justify-center gap-3 bg-background p-4 text-center">
                  <Loader2
                    className="h-8 w-8 animate-spin text-status-warning"
                    data-testid="connections-session-restoring"
                  />
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-foreground">
                      {t("connections.restoringSession")}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {activeSession.protocol.toUpperCase()} · {activeSession.hostName}
                    </p>
                  </div>
                </div>
              )}
              {/* Recovery overlay: a restored ("idle") session for any protocol, plus a
                  lost RDP/VNC canvas (the Guacamole viewer can't surface a
                  half-open drop itself — health-driven `disconnected`/`failed`). SSH
                  keeps its own in-viewer reconnect overlay, so it is excluded here. */}
              {activeSession && (activeSession.status === "idle" ||
                ((activeSession.status === "disconnected" || activeSession.status === "failed") &&
                  (activeSession.protocol === "rdp" || activeSession.protocol === "vnc"))) && (
                <div style={sessionRect(activeSession.id)} className="absolute z-20 flex flex-col items-center justify-center gap-3 bg-background p-4 text-center">
                  <WifiOff className="h-8 w-8 text-muted-foreground" />
                  <div className="space-y-1">
                    <p className="text-sm font-medium text-foreground">
                      {/* A transport failure (incl. a half-open bridge death) reads
                          "Connection lost"; a clean end or a restored idle tab reads
                          "Session ended". */}
                      {t(
                        activeSession.status === "failed"
                          ? "connections.connectionLost"
                          : "connections.sessionEnded",
                      )}
                    </p>
                    <p className="text-xs text-muted-foreground">
                      {activeSession.protocol.toUpperCase()} · {activeSession.hostName}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center justify-center gap-2">
                    <Button
                      variant="outline"
                      size="sm"
                      className="min-h-9 gap-2 text-sm max-sm:min-h-11"
                      onClick={() => handleReconnectSession(activeSession)}
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      {t("connections.reconnectSession")}
                    </Button>
                    <Button
                      variant="ghost"
                      size="sm"
                      className="min-h-9 text-sm text-muted-foreground hover:text-destructive max-sm:min-h-11"
                      onClick={() => handleCloseSession(activeSession.id)}
                    >
                      {t("connections.closeSession")}
                    </Button>
                  </div>
                </div>
              )}
            </div>
            </div>
          </div>
        )}

        {/* Playbook run tab content — single active viewer, unmounted on tab switch (unlike
            sessions, a playbook run has no client-side connection state to preserve). */}
        {activePlaybookTab && (
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            <div className="relative min-h-0 min-w-0 flex-1 overflow-hidden">
              <ErrorBoundary boundary="workspace" ownerRoute="connections" resetKey={activePlaybookTab.id}
                fallback={<PageState kind="error" />}>
                <Suspense fallback={<PageState kind="loading" />}>
                  <PlaybookTabViewer tab={activePlaybookTab} onLaunchCreated={onPlaybookLaunchCreated} />
                </Suspense>
              </ErrorBoundary>
            </div>
          </div>
        )}
        </TabsContent>
      </SurfaceCard>
      </Tabs>
    </div>
  );
};

export default ConnectionsPanel;
