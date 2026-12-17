import { Hint } from "@/shared/ui-shared/Hint";
import { useEffect, useMemo, useRef, useState, type SyntheticEvent } from "react";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { ClipboardList, ChevronDown, Terminal } from "lucide-react";
import { useTranslation } from "react-i18next";

import { usePermissions } from "@/shared/auth/permissionsContext";
import {
  connectionLaunchOptionsQueryKey,
  fetchCurrentConnectionLaunchOptions,
  useConnectionLaunchOptions,
} from "@/features/connections/hooks";
import type { PlaybookTargetAssignment, PlaybookTargetAssignments } from "@/features/playbooks/api";
import {
  canPrepareHostPlaybooks,
  isRunnableHostPlaybookAssignment,
  targetPlaybookActionsQuery,
  type PrepareHostPlaybook,
} from "@/features/playbooks/hostPlaybookActions";
import type {
  ConnectionLaunchAccount,
  ConnectionLaunchOptions,
  ConnectionTarget,
} from "@/shared/api/types";
import { Button } from "@/shared/ui-primitives/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger } from "@/shared/ui-primitives/dropdown-menu";
import { cn } from "@/shared/lib/utils";
import type { TreeQuickAccessConfig, TreeQuickAccessProtocol } from "@/shared/settings/treeConfig";
import {
  LAUNCH_PROTOCOL_COLOR,
  LAUNCH_PROTOCOL_ICON,
  LAUNCH_PROTOCOL_LABEL,
  connectionAccountText,
  connectionAccountTitle,
  launchConnectionAccount,
  notifyAppLaunchResult,
  presentLaunchAccounts,
  personalDefaultLaunchAccount,
  sessionAccountInput,
  type LaunchProtocol,
  type OpenableProtocol,
} from "./launchPresentation";
import type { AdHocCredentialsContext } from "./AdHocCredentialsDialog";
import { QUICK_ACCESS_DATA_SETTLE_MS, type QuickAccessIntent } from "./useQuickAccessIntent";

type QuickAccessVariant = "tree" | "table" | "card";

interface QuickAccessButtonsProps {
  host: ConnectionTarget;
  config: TreeQuickAccessConfig;
  /** Timestamp of the row hover/focus intent; null until the row is targeted. */
  intentStartedAt?: number | null;
  /** Active intent with its settle identity and monotonic clock. */
  intent?: QuickAccessIntent | null;
  /** True when the intent came from keyboard focus; explicit intent skips the settle window. */
  intentExplicit?: boolean;
  variant?: QuickAccessVariant;
  className?: string;
  onConnect: (
    host: ConnectionTarget,
    protocol: OpenableProtocol,
    entryId?: string,
    username?: string,
  ) => void;
  onOpenAdHoc?: (context: AdHocCredentialsContext) => void;
  onPlaybookQuickAction?: PrepareHostPlaybook;
}

interface ConfirmedSeries<T> {
  data: T | undefined;
  updatedAt: number;
  pending: boolean;
  error: boolean;
}

interface QuickAccessControlProps extends QuickAccessButtonsProps {
  intentStartedAt: number | null;
  /** True once the intent has settled or is explicit; gates cache invalidation
   *  so a crossing cannot refetch an already-active inspector query. */
  settled: boolean;
  connection: ConfirmedSeries<ConnectionLaunchOptions>;
  playbook: ConfirmedSeries<PlaybookTargetAssignments>;
  open: boolean;
  onOpenChange: (value: boolean) => void;
  focusInside: boolean;
  onFocusChange: (value: boolean) => void;
}

interface ConnectionQuickAction {
  kind: "connection";
  key: string;
  protocol: LaunchProtocol;
  account: ConnectionLaunchAccount;
}

interface PlaybookQuickAction {
  kind: "playbook";
  key: string;
  item: PlaybookTargetAssignment;
}

type QuickAction = ConnectionQuickAction | PlaybookQuickAction;

const variantClass: Record<QuickAccessVariant, string> = {
  tree: "ml-auto",
  table: "ml-auto",
  card: "justify-end",
};

function stopRowEvent(event: SyntheticEvent) {
  event.stopPropagation();
}

function isConnectionQuickAccessProtocol(
  protocol: TreeQuickAccessProtocol,
): protocol is Exclude<TreeQuickAccessProtocol, "playbook"> {
  return protocol !== "playbook";
}

/** Data is usable only when it was resolved at or after the anchored intent
 *  timestamp; a cached prefetch must not stand in for the current intent. */
function freshAfter<T>(data: T | undefined, updatedAt: number, since: number | null): T | undefined {
  return since !== null && updatedAt >= since ? data : undefined;
}

/**
 * The row owns intent. This component keeps the scoped queries dormant until
 * the row is targeted, then mounts one control session that latches the intent
 * timestamp for the duration of open-menu or keyboard focus. Both data series
 * are validated against that same anchor independently.
 */
const QuickAccessButtons = ({
  host,
  config,
  intentStartedAt = null,
  intent = null,
  intentExplicit = false,
  ...props
}: QuickAccessButtonsProps) => {
  const { can, scopeKey } = usePermissions();
  const canConnect = can("CONNECT", "CONNECTION_TARGET");
  const canExecutePlaybook = canPrepareHostPlaybooks(can);
  // Interaction state is keyed to the host that owns it, so a recycled widget
  // cannot carry an open menu or focus latch into another target.
  const [openState, setOpenState] = useState({ hostId: host.id, value: false });
  const [focusState, setFocusState] = useState({ hostId: host.id, value: false });
  const open = openState.hostId === host.id && openState.value;
  const focusInside = focusState.hostId === host.id && focusState.value;
  const setOpen = (value: boolean) => setOpenState({ hostId: host.id, value });
  const setFocusInside = (value: boolean) => setFocusState({ hostId: host.id, value });
  const interactive = open || focusInside;
  const intentAnchor = intent?.startedAt ?? intentStartedAt;
  const intentToken = intent?.token ?? null;
  const intentStartedMono = intent?.startedMono ?? null;
  const intentActive = intentAnchor !== null || interactive;

  // Controls render as soon as the row is targeted, but the reads wait for a
  // settled intent: a fresh `pointerenter` can be a sweep or a row scrolling
  // under a stationary pointer, which would otherwise fetch one launch-options
  // plus playbook pair per crossed row. Explicit intent (keyboard focus, an
  // open menu, focus inside the controls) skips the wait. Settlement is keyed
  // to the intent token, and measured on the monotonic clock, so a re-entry in
  // the same tick or a clock correction cannot inherit another intent's age.
  const settleIdentity = intentToken ?? intentAnchor;
  const [settledIdentity, setSettledIdentity] = useState<number | null>(() =>
    intentToken === null && intentStartedAt !== null
      && intentStartedAt + QUICK_ACCESS_DATA_SETTLE_MS <= Date.now()
      ? intentStartedAt
      : null,
  );
  useEffect(() => {
    if (!intentActive || interactive || intentExplicit || settleIdentity === null) return;
    const remaining = intentStartedMono !== null
      ? QUICK_ACCESS_DATA_SETTLE_MS - (performance.now() - intentStartedMono)
      : QUICK_ACCESS_DATA_SETTLE_MS - (Date.now() - (intentAnchor ?? 0));
    const delay = Math.min(QUICK_ACCESS_DATA_SETTLE_MS, Math.max(0, remaining));
    const timer = window.setTimeout(() => setSettledIdentity(settleIdentity), delay);
    return () => window.clearTimeout(timer);
  }, [intentActive, intentAnchor, intentExplicit, intentStartedMono, interactive, settleIdentity]);
  const dataSettled = interactive || intentExplicit
    || (settleIdentity !== null && settledIdentity === settleIdentity);
  const dataIntent = intentActive && dataSettled;

  const { connectionPlacement } = config;
  const needsConnectionActions = connectionPlacement !== "inspector"
    && config.protocols.some(isConnectionQuickAccessProtocol);
  const needsPlaybookActions = canExecutePlaybook && Boolean(props.onPlaybookQuickAction)
    && config.protocols.includes("playbook");

  const launchQuery = useConnectionLaunchOptions(host.id, {
    enabled: canConnect && config.enabled && needsConnectionActions && dataIntent,
  });

  const playbookQueries: ReturnType<typeof targetPlaybookActionsQuery>[] =
    config.enabled && needsPlaybookActions && dataIntent ? [targetPlaybookActionsQuery(host.id, scopeKey)] : [];
  const [playbookQuery] = useQueries({ queries: playbookQueries });

  if (!intentActive) return null;

  return <QuickAccessControl
    key={host.id}
    host={host}
    config={config}
    intentStartedAt={intentAnchor}
    settled={dataIntent}
    {...props}
    connection={{
      data: launchQuery.data,
      updatedAt: launchQuery.dataUpdatedAt,
      pending: launchQuery.isPending,
      error: launchQuery.isError,
    }}
    playbook={{
      data: playbookQuery?.data,
      updatedAt: playbookQuery?.dataUpdatedAt ?? 0,
      pending: Boolean(playbookQuery?.isPending || playbookQuery?.isFetching),
      error: Boolean(playbookQuery?.isError),
    }}
    open={open}
    onOpenChange={setOpen}
    focusInside={focusInside}
    onFocusChange={setFocusInside}
  />;
};

const QuickAccessControl = ({
  host,
  config,
  intentStartedAt,
  settled,
  connection,
  playbook,
  variant = "tree",
  className,
  onConnect,
  onOpenAdHoc,
  onPlaybookQuickAction,
  open,
  onOpenChange,
  focusInside,
  onFocusChange,
}: QuickAccessControlProps) => {
  const { t } = useTranslation();
  const { can, scopeKey } = usePermissions();
  const queryClient = useQueryClient();
  // One timestamp for the whole interaction session: the row's first intent.
  // Focus moving inside the controls may advance the row timestamp, but must
  // not bless a result that predates the session.
  const [anchor] = useState<number | null>(intentStartedAt);
  const [resolvingPrimary, setResolvingPrimary] = useState(false);
  const menuTrigger = useRef<HTMLButtonElement>(null);
  const handOffFocus = useRef(false);

  const canConnect = can("CONNECT", "CONNECTION_TARGET");
  const canExecutePlaybook = canPrepareHostPlaybooks(can);
  const { connectionPlacement } = config;
  const needsConnectionActions = connectionPlacement !== "inspector"
    && config.protocols.some(isConnectionQuickAccessProtocol);
  const needsPlaybookActions = canExecutePlaybook && Boolean(onPlaybookQuickAction)
    && config.protocols.includes("playbook");

  const currentOptions = connection.pending || connection.error
    ? undefined
    : freshAfter(connection.data, connection.updatedAt, anchor);
  const freshPlaybookAssignments = playbook.pending || playbook.error
    ? undefined
    : freshAfter(playbook.data, playbook.updatedAt, anchor);

  useEffect(() => {
    if (!settled || anchor === null || !config.enabled) return;
    const refreshBeforeIntent = (queryKey: readonly unknown[]) => {
      const state = queryClient.getQueryState(queryKey);
      if (state?.dataUpdatedAt && state.dataUpdatedAt < anchor && state.fetchStatus !== "fetching") {
        void queryClient.invalidateQueries({ queryKey, exact: true }, { cancelRefetch: false });
      }
    };
    if (needsConnectionActions && canConnect) refreshBeforeIntent(connectionLaunchOptionsQueryKey(host.id));
    if (needsPlaybookActions) refreshBeforeIntent(targetPlaybookActionsQuery(host.id, scopeKey).queryKey);
  }, [anchor, canConnect, config.enabled, host.id, needsConnectionActions, needsPlaybookActions, queryClient, scopeKey, settled]);

  const actions = useMemo<QuickAction[]>(() => {
    if (!config.enabled) return [];
    return config.protocols.flatMap((protocol): QuickAction[] => {
      if (protocol === "playbook") {
        // Playbook quick-actions execute a playbook; suppress them for a
        // READ-without-EXECUTE role. Connection actions are handled below.
        if (!needsPlaybookActions) return [];
        return (freshPlaybookAssignments?.items ?? [])
          .filter(item => item.assignment.quick_action_enabled && isRunnableHostPlaybookAssignment(item))
          .map((item) => ({
            kind: "playbook",
            key: `playbook:${item.assignment.id}:${item.assignment.job_template_id}`,
            item,
          }));
      }
      if (!isConnectionQuickAccessProtocol(protocol)) return [];
      // Connection quick-actions (ssh/rdp/vnc/app) need CONNECT; suppress them
      // for a READ-without-CONNECT role. Playbook actions are handled above and
      // stay visible. In inspector placement the inspector owns connections and
      // the list must not even request them.
      if (!canConnect || connectionPlacement === "inspector") return [];
      if (!currentOptions) return [];
      const proto = currentOptions.protocols.find((candidate) => candidate.protocol === protocol);
      if (!proto) return [];
      return presentLaunchAccounts(proto)
        .filter((account) => !account.requiresInput)
        .map((account) => ({
          kind: "connection",
          key: `${protocol}:${account.entryId}:${account.label}:${account.uri ?? ""}`,
          protocol,
          account,
        }));
    });
  }, [
    canConnect,
    config.enabled,
    config.protocols,
    connectionPlacement,
    currentOptions,
    freshPlaybookAssignments?.items,
    needsPlaybookActions,
  ]);

  const primaryFor = (options: ConnectionLaunchOptions | undefined): ConnectionQuickAction | undefined => {
    if (!canConnect || connectionPlacement === "inspector" || !options) return undefined;
    const candidates = config.protocols.flatMap((protocol) => {
      if (!isConnectionQuickAccessProtocol(protocol)) return [];
      const proto = options.protocols.find((candidate) => candidate.protocol === protocol);
      if (!proto) return [];
      const account = personalDefaultLaunchAccount(proto);
      if (!account) return [];
      if (account.requiresInput && !onOpenAdHoc) return [];
      return [{ kind: "connection" as const, key: `${protocol}:${account.entryId}`, protocol, account }];
    });
    return candidates.length === 1 ? candidates[0] : undefined;
  };
  const primary = primaryFor(currentOptions);
  const primaryKey = primary ? `${primary.protocol}:${primary.account.entryId}` : null;
  // The primary button already launches the personal default, so the menu is
  // only the remaining alternatives. An empty menu would be an inert caret.
  const alternatives = primaryKey
    ? actions.filter((action) => action.kind !== "connection"
      || `${action.protocol}:${action.account.entryId}` !== primaryKey)
    : actions;
  const hasMenuActions = alternatives.length > 0;
  const hasVisibleActions = config.enabled && (Boolean(primary) || hasMenuActions);

  useEffect(() => {
    // Removed controls cannot send Radix close or blur events.
    if (open && !hasMenuActions) onOpenChange(false);
    if (focusInside && !hasVisibleActions) onFocusChange(false);
  }, [focusInside, hasMenuActions, hasVisibleActions, onFocusChange, onOpenChange, open]);

  if (!hasVisibleActions) return null;

  const hasConnections = Boolean(primary) || actions.some((action) => action.kind === "connection");
  const triggerLabel = t(hasConnections ? "connections.connectAs.launchMenu" : "connections.connectAs.quickActions");
  const label = variant !== "tree" && <span className="@max-[11rem]/quick:hidden">{triggerLabel}</span>;
  const triggerSize = variant === "tree" ? "icon-sm" : "sm";
  const TriggerIcon = hasConnections ? Terminal : ClipboardList;
  const PrimaryIcon = primary ? LAUNCH_PROTOCOL_ICON[primary.protocol] ?? Terminal : Terminal;

  const launchConnection = (action: ConnectionQuickAction) => {
    const input = sessionAccountInput(host, action.protocol, action.account);
    if (input) {
      onOpenAdHoc?.(input);
      return;
    }
    const result = launchConnectionAccount(host, action.protocol, action.account, onConnect);
    if (action.protocol === "app") {
      void result.then((launchResult) => notifyAppLaunchResult(launchResult, t));
    }
  };

  const launchPlaybook = (action: PlaybookQuickAction) => {
    if (!onPlaybookQuickAction) return;
    handOffFocus.current = true;
    onPlaybookQuickAction(host, action.item, () => menuTrigger.current);
  };

  const connectPrimary = async (event: SyntheticEvent) => {
    stopRowEvent(event);
    // Revalidate the personal default against the canonical scoped query before
    // launching; never turn a failed or changed resolution into a made-up path.
    if (!primary) return;
    setResolvingPrimary(true);
    try {
      const options = await fetchCurrentConnectionLaunchOptions(queryClient, host.id);
      const resolved = primaryFor(options);
      if (resolved?.protocol === primary.protocol && resolved.account.entryId === primary.account.entryId) {
        launchConnection(resolved);
      }
    } catch {
      // The confirmed options remain authoritative; a failed revalidation must
      // not open a menu or launch a different account.
    } finally {
      setResolvingPrimary(false);
    }
  };

  return (
    <div className={cn("flex max-w-full shrink-0 items-stretch", variantClass[variant], className)}
      onFocusCapture={() => onFocusChange(true)}
      onBlurCapture={(event) => {
        if (event.relatedTarget instanceof Node && event.currentTarget.contains(event.relatedTarget)) return;
        onFocusChange(false);
      }}>
      {primary && (
        <Hint content={connectionAccountTitle(primary.account)}><Button variant="outline" size={triggerSize}
          className={cn("gap-1.5", hasMenuActions && "rounded-r-none border-r-0")}
          aria-label={triggerLabel}
          disabled={resolvingPrimary} onClick={event => void connectPrimary(event)}>
          <PrimaryIcon className="size-3.5" aria-hidden="true" />
          {label}
        </Button></Hint>
      )}
      {hasMenuActions && (
        <DropdownMenu open={open} onOpenChange={onOpenChange}>
          <Hint content={primary ? t("connections.connectAs.alternatives") : triggerLabel}><DropdownMenuTrigger asChild>
             <Button ref={menuTrigger} variant="outline" size={primary ? "icon-sm" : triggerSize}
              className={cn("gap-1.5", primary && "h-auto min-h-8 rounded-l-none")}
              aria-label={primary ? t("connections.connectAs.alternatives") : triggerLabel}
              onClick={stopRowEvent}
              onKeyDown={event => { if (event.key !== "Escape") stopRowEvent(event); }}
              data-testid={`quick-access-${host.id}`}>
              {primary ? <ChevronDown className="size-3.5" aria-hidden="true" /> : <TriggerIcon className="size-3.5" aria-hidden="true" />}
              {!primary && label && <>{label}<ChevronDown className="size-3.5" aria-hidden="true" /></>}
            </Button>
          </DropdownMenuTrigger></Hint>
          <DropdownMenuContent align="end" className="w-80 max-w-[calc(100vw-1rem)]"
            onCloseAutoFocus={event => {
              if (!handOffFocus.current) return;
              event.preventDefault();
              handOffFocus.current = false;
            }}
            onClick={stopRowEvent}
            onKeyDown={event => { if (event.key !== "Escape") stopRowEvent(event); }}>
            <DropdownMenuLabel className="break-words text-xs">{host.name}</DropdownMenuLabel>
            <DropdownMenuSeparator />
            {alternatives.map(action => {
              if (action.kind === "playbook") {
                const title = playbookActionTitle(action.item);
                return <DropdownMenuItem key={action.key} className="min-h-11 items-start gap-2" onSelect={() => launchPlaybook(action)}>
                  <ClipboardList className="mt-0.5 size-4 shrink-0 text-primary" aria-hidden="true" />
                  <span className="min-w-0 break-words">{t("playbooks.quickActions.menuItem", { name: title })}</span>
                </DropdownMenuItem>;
              }
              const Icon = LAUNCH_PROTOCOL_ICON[action.protocol] ?? Terminal;
              const protocolLabel = LAUNCH_PROTOCOL_LABEL[action.protocol] ?? action.protocol.toUpperCase();
              return <DropdownMenuItem key={action.key} className="min-h-11 items-start gap-2" onSelect={() => launchConnection(action)}>
                <Icon className={cn("mt-0.5 size-4 shrink-0", LAUNCH_PROTOCOL_COLOR[action.protocol])} aria-hidden="true" />
                <span className="min-w-0 flex-1 break-words"><span className="font-medium">{protocolLabel}</span> · {connectionAccountText(action.account, action.protocol)}
                  {action.account.kind === "personal" && <span className="block text-xs text-muted-foreground">{t("connections.connectAs.personal")}</span>}
                </span>
              </DropdownMenuItem>;
            })}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
};

function playbookActionTitle(item: PlaybookTargetAssignment): string {
  return item.assignment.name || item.job_template.name;
}

export default QuickAccessButtons;
