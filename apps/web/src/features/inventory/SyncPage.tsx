import { useEffect, useMemo, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { Link, useLocation, useNavigate, useSearchParams } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { surfaceAccess } from "@/app/access";
import { ACCESS_CONTROL_ROUTE } from "@/features/access-control/accessDirectorySections";
import type { SyncProvider } from "@/shared/api/types";
import type { Column, DataTableFilterOption, DataTableSortState } from "@/shared/ui-shared/DataTable";
import PageChrome from "@/shared/ui-shared/PageChrome";
import DataTable from "@/shared/ui-shared/DataTable";
import { CatalogNameButton } from "@/shared/ui-shared/CatalogNameButton";
import FormField from "@/shared/ui-shared/FormField";
import EmptyState from "@/shared/ui-shared/EmptyState";
import InspectorPane from "@/shared/ui-shared/InspectorPane";
import { useCollectionPreviewFocus } from "@/shared/ui-shared/useCollectionPreviewFocus";
import { useWorkspaceWidth } from "@/shared/ui-shared/useWorkspaceWidth";
import { Hint } from "@/shared/ui-shared/Hint";
import PageState from "@/shared/ui-shared/PageState";
import {
  createProvider as apiCreateProvider,
  createSyncJob as apiCreateSyncJob,
  deleteProvider as apiDeleteProvider,
  getProvider as apiGetProvider,
  getSourcePrincipal,
  isCanonicalNotFound,
  listProviders as apiListProviders,
  updateProvider as apiUpdateProvider,
  updateSourcePrincipal,
} from "@/features/inventory/sync-api";
import { ApiError } from "@/shared/api/client";
import FormSection from "@/shared/ui-shared/FormSection";
import DefinitionGrid from "@/shared/ui-shared/DefinitionGrid";
import EntityEditorHost from "@/shared/ui-shared/EntityEditorHost";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { Switch, SwitchRow } from "@/shared/ui-primitives/switch";
import { cn } from "@/shared/lib/utils";
import { useTablePageSize } from "@/shared/hooks/useTablePageSize";
import { useDebouncedValue } from "@/shared/hooks/useDebouncedValue";
import { useIsMobile } from "@/shared/hooks/use-mobile";
import { SEARCH_SEED_PARAM } from "@/shared/hooks/useSearchSeed";
import { useUrlInput } from "@/shared/search/useSearchParam";
import SearchInput from "@/shared/ui-shared/SearchInput";
import {
  mapDataTableSortKey,
  sanitizeDataTableColumnFilters,
  sanitizeDataTableSortState,
} from "@/shared/ui-shared/tableState";
import {
  Trash2, RefreshCw, Play, Plus, Loader2, ArrowRight,
  Eye, EyeOff, Globe, Plug, X, Server,
  ChevronRight, Database,
} from "lucide-react";
import { notify } from "@/shared/lib/notifications";
import {
  buildSyncProvidersFilterParams,
  SYNC_PROVIDERS_TABLE_CONFIG,
} from "@/features/inventory/syncProvidersTableConfig";
import SectionLinks from "@/shared/ui-shared/SectionLinks";
import {
  isSyncId, SYNC_PROVIDER_PARAM, syncProviderNavigation, syncProviderQueryKey,
  syncSectionLinks, syncSourceDetailHref, syncSourceRunHref,
} from "./syncSections";
import SearchableSelect from "@/shared/ui-shared/SearchableSelect";
import type { SearchableSelectOption } from "@/shared/ui-shared/SearchableSelect";
import { getSourceCatalogue, isRunnableMappingConfiguration, listMappingConfigurations, sourceCatalogueQueryKey } from "@/features/inventory/sync-mapping-api";
import ConfirmDeleteDialog from "@/shared/ui-shared/ConfirmDeleteDialog";
import StatusChip from "@/shared/ui-shared/StatusChip";
import type { SourceServicePrincipal } from "./sync-api";
import SyncConnectionCheck from "./SyncConnectionCheck";
import { latestSyncJobQuery, syncRunHistoryKey, SyncRunStatus } from "./SyncSourceRuns";

/* ── Provider registry ── */
const PROVIDER_FILTER_PARAMS = { providerType: "sourceType", enabled: "sourceEnabled" } as const;

type Translate = ReturnType<typeof useTranslation>["t"];

type ProviderFieldType = "text" | "url" | "integer" | "boolean";

interface ProviderDefField {
  key: string;
  label: string;
  placeholder: string;
  secret?: boolean;
  required?: boolean;
  /** How the stored config value is read, validated and sent; `text` by default. */
  type?: ProviderFieldType;
  /** Value shown when the wire carries no key yet (for example TLS verification). */
  defaultValue?: string;
  min?: number;
  max?: number;
  /**
   * This key and its partner are set together. The config PATCH only inserts
   * keys, so a stored pair is changed, never removed.
   */
  pairWith?: string;
}

interface ProviderDef {
  id: string;
  name: string;
  icon: React.ElementType;
  color: string;
  description: string;
  fields: ProviderDefField[];
  /** A new source of this type starts disabled; enabling stays a separate action. */
  createDisabled?: boolean;
  /** The explicit connection check needs a stored preflight node and VM id. */
  checkNeedsPreflight?: boolean;
  /** Config keys whose change requires a fresh write-only credential. */
  trustBoundaryKeys?: readonly string[];
  /**
   * The transport declares no supported run/import path in this UI yet, so no
   * activation or run control is offered.
   */
  activationSupported?: boolean;
}

function useProviders(): ProviderDef[] {
  const { t } = useTranslation();
  return [
    {
      id: "netbox",
      name: "NetBox",
      icon: Database,
      color: "text-status-positive",
      description: t("inventory.sync.providerNetboxDescription"),
      fields: [
        { key: "base_url", label: t("inventory.sync.netboxUrl"), placeholder: "https://netbox.example.com", required: true, type: "url" },
        { key: "api_token", label: t("inventory.sync.apiToken"), placeholder: "your-api-token-here", secret: true, required: true },
      ],
    },
    {
      id: "proxmox",
      name: "Proxmox VE",
      icon: Server,
      color: "text-status-warning",
      description: t("inventory.sync.providerProxmoxDescription"),
      createDisabled: true,
      activationSupported: false,
      checkNeedsPreflight: true,
      // The backend refuses a PVE endpoint/identity change without a fresh token;
      // a TLS trust change is treated the same way here.
      trustBoundaryKeys: ["base_url", "token_identity", "ssl_verify"],
      fields: [
        { key: "base_url", label: t("inventory.sync.proxmoxUrl"), placeholder: "https://pve.example.com:8006", required: true, type: "url" },
        { key: "token_identity", label: t("inventory.sync.proxmoxTokenIdentity"), placeholder: "user@realm!tokenid", required: true },
        { key: "api_token", label: t("inventory.sync.proxmoxTokenSecret"), placeholder: "token-secret", secret: true, required: true },
        { key: "ssl_verify", label: t("inventory.sync.verifySsl"), placeholder: "", type: "boolean", defaultValue: "true" },
        { key: "preflight_node", label: t("inventory.sync.proxmoxPreflightNode"), placeholder: "node1", pairWith: "preflight_vmid" },
        { key: "preflight_vmid", label: t("inventory.sync.proxmoxPreflightVmid"), placeholder: "100", type: "integer", min: 100, max: 999_999_999, pairWith: "preflight_node" },
      ],
    },
    {
      id: "custom",
      name: "Custom API",
      icon: Globe,
      color: "text-status-info",
      description: t("inventory.sync.providerCustomDescription"),
      fields: [
        { key: "base_url", label: t("inventory.sync.baseUrl"), placeholder: "https://api.example.com", required: true, type: "url" },
        { key: "api_token", label: t("inventory.sync.bearerToken"), placeholder: "token", secret: true },
        { key: "auth_header", label: t("inventory.sync.authHeader"), placeholder: "Authorization" },
      ],
    },
  ];
}

/* ── Provider config values ── */
function fieldText(field: ProviderDefField, value: unknown): string {
  if (field.type === "boolean") return value === false ? "false" : "true";
  if (field.type === "integer") return typeof value === "number" && Number.isFinite(value) ? String(value) : "";
  return typeof value === "string" ? value : "";
}

/** Seed pending edits from the wire config; secrets are always left blank. */
function initialFieldDrafts(def: ProviderDef, config: Record<string, unknown>): Record<string, string> {
  const initial: Record<string, string> = {};
  for (const field of def.fields) {
    if (field.secret) continue;
    initial[field.key] = field.key in config ? fieldText(field, config[field.key]) : (field.defaultValue ?? "");
  }
  return initial;
}

function fieldWireValue(field: ProviderDefField, raw: string): unknown {
  if (field.type === "boolean") return raw !== "false";
  const trimmed = raw.trim();
  if (trimmed === "") return undefined;
  if (field.type === "integer") return Number(trimmed);
  return trimmed;
}

/** The full config for a new source: typed values, and no blank secret. */
function providerConfigFromDrafts(
  def: ProviderDef,
  drafts: Record<string, string>,
  secrets: Record<string, string>,
): Record<string, unknown> {
  const config: Record<string, unknown> = {};
  for (const field of def.fields) {
    if (field.secret) {
      const secret = (secrets[field.key] ?? "").trim();
      if (secret) config[field.key] = secret;
      continue;
    }
    const value = fieldWireValue(field, drafts[field.key] ?? "");
    if (value !== undefined) config[field.key] = value;
  }
  return config;
}

/**
 * Only real edits become the PATCH: an unchanged value is omitted so an
 * unrelated key is not rewritten, and a blank secret keeps the stored one.
 */
function providerConfigPatch(
  def: ProviderDef,
  drafts: Record<string, string>,
  secrets: Record<string, string>,
  stored: Record<string, unknown>,
): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const field of def.fields) {
    if (field.secret) {
      const secret = (secrets[field.key] ?? "").trim();
      if (secret) patch[field.key] = secret;
      continue;
    }
    const raw = drafts[field.key] ?? "";
    if (field.type === "boolean") {
      const next = raw !== "false";
      const current = stored[field.key] !== false;
      if (next !== current) patch[field.key] = next;
      continue;
    }
    if (field.type === "integer") {
      const next = fieldWireValue(field, raw);
      const current = typeof stored[field.key] === "number" ? stored[field.key] : undefined;
      if (next !== current && next !== undefined) patch[field.key] = next;
      continue;
    }
    const next = raw.trim();
    const storedValue = stored[field.key];
    const current = typeof storedValue === "string" ? storedValue.trim() : "";
    if (next !== current) patch[field.key] = next;
  }
  return patch;
}

interface ProviderDraftContext {
  /** Stored config, when editing; absent on create. */
  stored?: Record<string, unknown>;
  secrets?: Record<string, string>;
  /** Whether the stored write-only secret already satisfies a required field. */
  secretStored?: (key: string) => boolean;
}

function validateProviderDrafts(
  def: ProviderDef,
  drafts: Record<string, string>,
  t: Translate,
  context: ProviderDraftContext = {},
): Record<string, string> {
  const errors: Record<string, string> = {};
  for (const field of def.fields) {
    if (field.secret) {
      const required = field.required && !(context.secretStored?.(field.key) ?? false);
      if (required && !(context.secrets?.[field.key] ?? "").trim()) errors[field.key] = t("required");
      continue;
    }
    const raw = (drafts[field.key] ?? "").trim();
    if (field.required && !raw) {
      errors[field.key] = t("required");
      continue;
    }
    if (field.type === "integer" && raw) {
      const value = Number(raw);
      const min = field.min ?? 0;
      const max = field.max ?? Number.MAX_SAFE_INTEGER;
      if (!Number.isSafeInteger(value) || value < min || value > max) {
        errors[field.key] = t("inventory.sync.fieldIntegerInvalid", { min, max });
      }
    }
  }
  for (const field of def.fields) {
    if (!field.pairWith) continue;
    const partner = def.fields.find((candidate) => candidate.key === field.pairWith);
    if (!partner) continue;
    const raw = (drafts[field.key] ?? "").trim();
    const other = (drafts[partner.key] ?? "").trim();
    const message = raw && other ? null
      : raw || other ? t("inventory.sync.preflightPairRequired")
        : context.stored && (context.stored[field.key] !== undefined || context.stored[partner.key] !== undefined)
          ? t("inventory.sync.preflightPairCannotRemove")
          : null;
    if (message) {
      errors[field.key] ??= message;
      errors[partner.key] ??= message;
    }
  }
  return errors;
}

const SyncPageSession = () => {
  const { t } = useTranslation();
  const location = useLocation();
  const navigate = useNavigate();
  const providerDefs = useProviders();
  const qc = useQueryClient();
  const mobile = useIsMobile();
  const [paneWidth, setPaneWidth] = useState(384);
  const { workspace, workspaceWidth } = useWorkspaceWidth();
  const stacked = workspaceWidth !== null && workspaceWidth < paneWidth + 400;
  const filterInput = useRef<HTMLInputElement>(null);
  const { capture, restoreFocus, onCloseAutoFocus } = useCollectionPreviewFocus(filterInput);
  const [searchParams] = useSearchParams();

  // View-but-not-edit: hide/lock mutation affordances the caller can't use.
  // Backend guards (ResourceType::Inventory): create_provider→Create,
  // update_provider→Update, delete_provider→Delete, validate_provider &
  // create_sync_job→Execute.
  const { can, scopeKey, userId } = usePermissions();
  const canCreate = can("CREATE", "INVENTORY");
  const canUpdate = can("UPDATE", "INVENTORY");
  const canDelete = can("DELETE", "INVENTORY");
  const canExecute = can("EXECUTE", "INVENTORY");
  const { value: pageSize, setValue: setPageSize } = useTablePageSize();
  const committedSearch = searchParams.get(SEARCH_SEED_PARAM) ?? "";
  const debouncedSearch = useDebouncedValue(committedSearch);
  const pageParam = searchParams.get("sourcePage");
  const page = pageParam && /^\d{1,6}$/.test(pageParam) ? Number(pageParam) : 0;
  const [sortKey, sortDir] = (searchParams.get("sourceSort") ?? "").split(":");
  const sanitizedSortState = sanitizeDataTableSortState(
    sortKey && (sortDir === "asc" || sortDir === "desc") ? { key: sortKey, dir: sortDir } : null,
    SYNC_PROVIDERS_TABLE_CONFIG.sortKeys,
  );
  const sanitizedColumnFilters = sanitizeDataTableColumnFilters(
    {
      providerType: (searchParams.get(PROVIDER_FILTER_PARAMS.providerType) ?? "").split(",")
        .filter((value) => providerDefs.some((def) => def.id === value)),
      enabled: (searchParams.get(PROVIDER_FILTER_PARAMS.enabled) ?? "").split(",")
        .filter((value) => value === "true" || value === "false"),
    },
    Object.keys(PROVIDER_FILTER_PARAMS),
  );
  const filterParams = buildSyncProvidersFilterParams(sanitizedColumnFilters);
  const providersQuery = useQuery({
    queryKey: [
      "sync",
      "providers",
      scopeKey,
      {
        page,
        pageSize,
        search: debouncedSearch,
        sort: sanitizedSortState,
        filters: sanitizedColumnFilters,
      },
    ],
    queryFn: () =>
      apiListProviders({
        limit: pageSize,
        offset: page * pageSize,
        search: debouncedSearch.trim() || undefined,
        sort: mapDataTableSortKey(
          sanitizedSortState,
          SYNC_PROVIDERS_TABLE_CONFIG.sortKeyByColumn,
        ),
        order: sanitizedSortState?.dir,
        ...filterParams,
      }),
  });
  const providerList = providersQuery.isSuccess ? providersQuery.data : undefined;
  const providers = useMemo(() => providerList?.items ?? [], [providerList]);
  const [showAddDialog, setShowAddDialog] = useState(false);

  // The URL is the canonical source of provider selection (`?provider=<id>`), so
  // reload/back/forward keep the inspector identity, detail and actions. An
  // explicit param is authoritative and fails closed: when X is not on the
  // current page/filter, X is read once by its own id; when that read is denied
  // or the row is gone, the inspector shows unavailable instead of silently
  // switching to another row (no X→Y). Only a missing param falls back to the
  // first provider (root default).
  const providerParam = searchParams.get(SYNC_PROVIDER_PARAM);
  // Provider ids are UUIDs; any other value cannot address a provider, so it is
  // never sent as a path segment.
  const explicitProviderId = providerParam && isSyncId(providerParam)
    ? providerParam
    : null;
  const listedProvider = explicitProviderId
    ? providers.find((provider) => provider.id === explicitProviderId)
    : undefined;
  // Out-of-page selection: exactly one native read, only after the list page has
  // settled and only when the row is not in it.
  const listDenied = providersQuery.error instanceof ApiError && [401, 403].includes(providersQuery.error.status);
  const providerLookupQuery = useQuery({
    queryKey: syncProviderQueryKey(explicitProviderId ?? "", scopeKey),
    queryFn: () => apiGetProvider(explicitProviderId!),
    enabled: !!explicitProviderId && !listedProvider && providersQuery.isFetched && !listDenied,
    retry: false,
    staleTime: 0,
  });
  const selected = explicitProviderId && !listDenied
    ? listedProvider ?? (providerLookupQuery.isSuccess ? providerLookupQuery.data : null)
    : providerParam === null && !mobile ? providers[0] ?? null : null;
  const selectedDef = selected ? providerDefs.find((d) => d.id === selected.providerId) : null;
  const providerResolving =
    !!explicitProviderId && !listDenied && !selected && providerLookupQuery.isPending;
  const providerUnavailable = !!providerParam && !selected && !providerResolving;

  const updateTableUrl = (key: string, value: string, resetPage = true, replace = false) => {
    const next = new URLSearchParams(location.search);
    if (value) next.set(key, value);
    else next.delete(key);
    if (resetPage) next.delete("sourcePage");
    if (selected) {
      if (listedProvider || providerParam === null) qc.setQueryData(syncProviderQueryKey(selected.id, scopeKey), selected);
      if (providerParam === null) next.set(SYNC_PROVIDER_PARAM, selected.id);
    }
    void navigate({ pathname: location.pathname, search: next.toString(), hash: location.hash }, { replace });
  };
  const [search, setSearch] = useUrlInput(committedSearch, value => updateTableUrl(SEARCH_SEED_PARAM, value, true, true));
  const closeInspector = () => {
    // At the desktop entry URL an unselected list previews the first row.
    // An explicit clear must not immediately reopen that automatic preview.
    void navigate(syncProviderNavigation(location, mobile ? null : ""));
    if (!mobile) restoreFocus();
  };
  const invalidate = () => qc.invalidateQueries({ queryKey: ["sync", "providers"] });

  // This session owns one principal. The page wrapper keys it by identity, so a
  // principal change unmounts this instance: pending requests are aborted, the
  // dialog and the secret die with it, and a late response can neither act on a
  // new session nor revive when the previous identity returns.
  const identity = `${userId ?? "anonymous"}@${scopeKey}`;
  const aliveRef = useRef(true);
  const inFlight = useRef(new Set<AbortController>());
  useEffect(() => {
    // StrictMode runs setup -> cleanup -> setup. The second setup must make this
    // instance live again; a permanent boolean would leave it dead.
    aliveRef.current = true;
    const controllers = inFlight.current;
    return () => {
      aliveRef.current = false;
      for (const controller of controllers) controller.abort();
      controllers.clear();
    };
  }, []);
  const beginRequest = () => {
    const controller = new AbortController();
    inFlight.current.add(controller);
    return controller;
  };
  const endRequest = (controller: AbortController) => {
    inFlight.current.delete(controller);
  };
  // Every operation owns a revocable token. Cancel revokes only its own
  // operation; the create dialog and the inspector are separate boundaries.
  type SourceOperation = { revoked: boolean };
  const createOperation = useRef<SourceOperation | null>(null);
  const saveOperation = useRef<SourceOperation | null>(null);
  const runOperation = useRef<SourceOperation | null>(null);
  const deleteOperation = useRef<SourceOperation | null>(null);
  const toggleOperations = useRef(new Map<string, SourceOperation>());
  const [creating, setCreating] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [togglingIds, setTogglingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [deletingProviderId, setDeletingProviderId] = useState<string | null>(null);
  const [runPending, setRunPending] = useState(false);
  const isOperationCurrent = (operation: SourceOperation) => aliveRef.current && !operation.revoked;
  // One atomic terminal per operation: only the owner clears its own token and
  // pending state, in every terminal branch including success.
  const finishOperation = (
    owner: { current: SourceOperation | null },
    operation: SourceOperation,
    clear: () => void,
  ) => {
    if (owner.current !== operation) return;
    owner.current = null;
    if (aliveRef.current) clear();
  };

  const deleteProvider = async (id: string) => {
    const operation: SourceOperation = { revoked: false };
    deleteOperation.current = operation;
    const request = beginRequest();
    setDeletingProviderId(id);
    try {
      await apiDeleteProvider(id, request.signal);
      if (!isOperationCurrent(operation)) return;
      void invalidate();
      qc.removeQueries({ queryKey: syncProviderQueryKey(id, scopeKey), exact: true });
      notify("success", t("inventory.sync.providerRemoved"));
    } catch {
      if (isOperationCurrent(operation)) notify("error", t("inventory.sync.deleteFailed"));
    } finally {
      endRequest(request);
      finishOperation(deleteOperation, operation, () => setDeletingProviderId((current) => current === id ? null : current));
    }
  };

  const runSync = async (providerId: string, mappingRef: string) => {
    const operation: SourceOperation = { revoked: false };
    runOperation.current = operation;
    const request = beginRequest();
    setRunPending(true);
    try {
      await apiCreateSyncJob(providerId, mappingRef, request.signal);
      if (!isOperationCurrent(operation)) return;
      notify("success", t("inventory.sync.syncStarted"));
      void invalidate();
      void qc.invalidateQueries({ queryKey: ["sync", "latest-job"] });
      void qc.invalidateQueries({ queryKey: syncRunHistoryKey(providerId) });
    } catch {
      if (isOperationCurrent(operation)) notify("error", t("inventory.sync.syncFailed"));
    } finally {
      endRequest(request);
      finishOperation(runOperation, operation, () => setRunPending(false));
    }
  };

  /**
   * Submit a new source with its write-only secret.
   *
   * The credential lives only in the editor's form state and this one request:
   * no mutation/query entry ever holds it. A session refresh must not replay the
   * write under a later cookie (`noReplayFetch` in the API owner).
   */
  const addProvider = async (
    providerId: string,
    name: string,
    config: Record<string, unknown>,
    enabled: boolean,
  ): Promise<boolean> => {
    const operation: SourceOperation = { revoked: false };
    createOperation.current = operation;
    const request = beginRequest();
    setCreating(true);
    try {
      const created = await apiCreateProvider({ providerId, name, config, enabled }, request.signal);
      if (!isOperationCurrent(operation) || createOperation.current !== operation) return false;
      void invalidate();
      void navigate(syncProviderNavigation(location, created.id), { replace: true });
      setShowAddDialog(false);
      notify("success", t("inventory.sync.providerAdded", { name: created.name }));
      return true;
    } catch {
      if (isOperationCurrent(operation)) notify("error", t("inventory.sync.createFailed"));
      return false;
    } finally {
      endRequest(request);
      finishOperation(createOperation, operation, () => setCreating(false));
    }
  };

  const cancelCreate = () => {
    // Only the create boundary is revoked; an inspector save keeps running.
    if (createOperation.current) createOperation.current.revoked = true;
    createOperation.current = null;
    setCreating(false);
    setShowAddDialog(false);
  };

  const updateProviderLocal = async (id: string, enabled: boolean) => {
    const operation: SourceOperation = { revoked: false };
    toggleOperations.current.set(id, operation);
    const request = beginRequest();
    setTogglingIds((current) => new Set(current).add(id));
    try {
      const provider = await apiUpdateProvider(id, { enabled }, request.signal);
      if (!isOperationCurrent(operation)) return;
      void invalidate();
      qc.setQueryData(syncProviderQueryKey(id, scopeKey), provider);
    } catch {
      if (isOperationCurrent(operation)) notify("error", t("inventory.sync.updateFailed"));
    } finally {
      endRequest(request);
      // Only this provider's own terminal releases its lock; another pending
      // toggle keeps its pending state until it finishes.
      if (toggleOperations.current.get(id) === operation) {
        toggleOperations.current.delete(id);
        if (aliveRef.current) {
          setTogglingIds((current) => {
            if (!current.has(id)) return current;
            const next = new Set(current);
            next.delete(id);
            return next;
          });
        }
      }
    }
  };

  /** Persist connection settings; the secret stays out of every cache entry. */
  const saveProviderConnection = async (id: string, config: Record<string, unknown>) => {
    const operation: SourceOperation = { revoked: false };
    saveOperation.current = operation;
    const request = beginRequest();
    setSavingConfig(true);
    try {
      const provider = await apiUpdateProvider(id, { config }, request.signal);
      if (!isOperationCurrent(operation)) return provider;
      void invalidate();
      qc.setQueryData(syncProviderQueryKey(id, scopeKey), provider);
      notify("success", t("inventory.sync.configSaved"));
      return provider;
    } catch (err) {
      if (isOperationCurrent(operation)) {
        notify("error", t("inventory.sync.updateFailed"));
      }
      throw err;
    } finally {
      endRequest(request);
      finishOperation(saveOperation, operation, () => setSavingConfig(false));
    }
  };

  const providerTypeOptions = useMemo<DataTableFilterOption[]>(
    () =>
      providerDefs.map((providerDef) => ({
        value: providerDef.id,
        label: providerDef.name,
      })),
    [providerDefs],
  );
  const enabledOptions = useMemo<DataTableFilterOption[]>(
    () => [
      {
        value: "true",
        label: t("enabled"),
      },
      {
        value: "false",
        label: t("disabled"),
      },
    ],
    [t],
  );
  const columns = useMemo<Column<SyncProvider>[]>(
    () => [
      {
        key: "name",
        label: t("name"),
        sortable: true,
        getSortValue: (provider) => provider.name,
        render: (provider) => (
          <CatalogNameButton
            aria-expanded={selected?.id === provider.id}
            onClick={event => {
              capture(event.currentTarget);
              qc.setQueryData(syncProviderQueryKey(provider.id, scopeKey), provider);
              void navigate(syncProviderNavigation(location, provider.id));
            }}
          >
            {provider.name}
          </CatalogNameButton>
        ),
      },
      {
        key: "providerType",
        label: t("inventory.sync.providerType", { defaultValue: "Provider type" }),
        sortable: true,
        filterable: true,
        filterOptions: providerTypeOptions,
        getSortValue: (provider) => provider.providerId,
        render: (provider) => {
          const def = providerDefs.find((entry) => entry.id === provider.providerId);
          return (
            <span className="truncate text-xs text-muted-foreground">
              {def?.name ?? provider.providerId}
            </span>
          );
        },
      },
      {
        key: "enabled",
        label: t("enabled"),
        sortable: true,
        filterable: true,
        filterOptions: enabledOptions,
        getSortValue: (provider) => provider.enabled,
        render: (provider) => (
          <span className={cn("text-xs font-medium", provider.enabled ? "text-status-positive" : "text-muted-foreground")}>
            {provider.enabled ? t("enabled") : t("disabled")}
          </span>
        ),
      },
    ],
    [capture, enabledOptions, location, navigate, providerDefs, providerTypeOptions, qc, scopeKey, selected?.id, t],
  );
  const lookupStatus = providerLookupQuery.error instanceof ApiError ? providerLookupQuery.error.status : undefined;
  const lookupDenied = listDenied || lookupStatus === 401 || lookupStatus === 403;
  const lookupMissing = !explicitProviderId || isCanonicalNotFound(providerLookupQuery.error);
  const lookupFailed = !lookupDenied && !lookupMissing && providerLookupQuery.isError;
  const showInspector = selected || providerResolving || providerUnavailable;

  return (
    <div ref={workspace} className={cn("flex min-w-0 flex-col gap-4", !stacked && "md:h-full")}>
      <PageChrome title={t("inventory.sync.title")} description={t("inventory.sync.description")}
        actions={
          canCreate ? (
            <Button variant={selected ? "outline" : "default"} onClick={() => setShowAddDialog(true)}>
              <Plus className="size-4" aria-hidden /> {t("inventory.sync.addProvider")}
            </Button>
          ) : undefined
        }
      />

      <SectionLinks label={t("inventory.sync.sectionsLabel")} activeValue="providers"
        items={syncSectionLinks(t, { providers: providerList?.total }, location, "providers", explicitProviderId ?? undefined)} />

      <div className={cn("flex min-w-0 gap-4", stacked ? "flex-col" : "min-h-[320px] flex-1")}>
        <DataTable
          tableId="inventory.syncProviders"
          className={cn("w-full", !stacked && "max-h-full flex-1 self-start")}
          rowViewport={stacked ? "bounded" : undefined}
          columns={columns}
          data={providers}
          getRowKey={(provider) => provider.id}
          selectedRow={selected ?? null}
          loading={providersQuery.isPending}
          error={providersQuery.isError}
          errorDescription={t(listDenied ? "inventory.sync.sourceDetail.readForbidden" : "inventory.sync.loadFailed")}
          onRetry={listDenied ? undefined : () => providersQuery.refetch()}
          sortState={sanitizedSortState}
          onSortChange={(next: DataTableSortState | null) => updateTableUrl("sourceSort", next ? `${next.key}:${next.dir}` : "")}
          columnFilters={sanitizedColumnFilters}
          onColumnFilterChange={(key, values) => {
            const param = PROVIDER_FILTER_PARAMS[key as keyof typeof PROVIDER_FILTER_PARAMS];
            if (param) updateTableUrl(param, values.join(","));
          }}
          pagination={providerList && {
            page,
            pageSize,
            total: providerList.total,
            onPageChange: (next) => updateTableUrl("sourcePage", next ? String(next) : "", false),
            onPageSizeChange: (next) => {
              setPageSize(next);
              updateTableUrl("sourcePage", "", false, true);
            },
          }}
          emptyState={
            <EmptyState
              icon={Plug}
              title={search || Object.keys(sanitizedColumnFilters).length ? t("noResults") : t("inventory.sync.noProvidersConfigured")}
            />
          }
          toolbar={
            <SearchInput
              ref={filterInput}
              value={search}
              onValueChange={setSearch}
              placeholder={t("inventory.sync.searchProviders")}
              containerClassName="mr-auto"
            />
          }
        />

        {showInspector && (
          <InspectorPane
            title={selected?.name ?? t("inventory.sync.inspectorTitle")}
            width={paneWidth}
            onResize={setPaneWidth}
            overlay={false}
            mobile={mobile}
            stacked={stacked}
            outsideFilter={!!selected && !!explicitProviderId && !listedProvider && !!providerList}
            onClose={closeInspector}
            onCloseAutoFocus={onCloseAutoFocus}
          >
            <div className="@container/source-tools flex shrink-0 items-center gap-[4px] border-b border-border p-[8px]">
              {selected && <>
                <Hint content={t("inventory.sync.sourceDetail.open")}>
                  <Button asChild variant="ghost" size="sm" className="min-w-0 px-[8px]">
                    <Link to={syncSourceDetailHref(selected.id, "overview", location)} aria-label={t("inventory.sync.sourceDetail.open")}>
                      <ArrowRight className="size-4 @min-[16rem]/source-tools:hidden" aria-hidden />
                      <span className="@max-[16rem]/source-tools:hidden">{t("inventory.sync.sourceDetail.open")}</span>
                    </Link>
                  </Button>
                </Hint>
                <Button size="icon-sm" variant="ghost" className="ml-auto size-[44px] shrink-0" disabled={savingConfig}
                  onClick={() => {
                    if (listedProvider || !explicitProviderId) void providersQuery.refetch();
                    else void providerLookupQuery.refetch();
                  }} aria-label={t("refresh")}>
                  <RefreshCw className="size-4" aria-hidden />
                </Button>
              </>}
              <Button variant="ghost" size="icon-sm" className={cn("size-[44px] shrink-0", !selected && "ml-auto")} aria-label={t("close")} onClick={closeInspector}>
                <X className="size-4" aria-hidden />
              </Button>
            </div>
            <div className="flex min-h-0 min-w-0 flex-col overflow-y-auto p-3 [overflow-wrap:anywhere]">
              {selected && selectedDef ? (
                <ProviderInspector
                  key={`${selected.id}:${identity}`}
                  provider={selected}
                  def={selectedDef}
                  canUpdate={canUpdate}
                  canDelete={canDelete}
                  canExecute={canExecute}
                  saving={savingConfig || togglingIds.has(selected.id) || deletingProviderId === selected.id}
                  running={runPending}
                  onSave={(config) => saveProviderConnection(selected.id, config)}
                  onToggleEnabled={(enabled) => updateProviderLocal(selected.id, enabled)}
                  onDelete={() => deleteProvider(selected.id)}
                  onRunSync={(mappingRef) => { void runSync(selected.id, mappingRef); }}
                />
              ) : providerResolving ? <PageState kind="loading" /> : providerUnavailable && (
                <PageState
                  kind="error"
                  title={t(lookupDenied ? "inventory.sync.sourceDetail.readForbidden"
                    : lookupFailed ? "inventory.sync.sourceDetail.loadFailed" : "inventory.sync.sourceDetail.notFound")}
                  action={<Button variant="outline" onClick={() => {
                    if (lookupFailed) void providerLookupQuery.refetch();
                    else void navigate(syncProviderNavigation(location, null), { replace: true });
                  }}>{t(lookupFailed ? "retry" : "inventory.sync.clearProviderSelection")}</Button>}
                />
              )}
            </div>
          </InspectorPane>
        )}
      </div>

      <SyncProviderEditor key={identity} open={showAddDialog}
        onOpenChange={(next) => { if (next) setShowAddDialog(true); else cancelCreate(); }}
        onAdd={addProvider} creating={creating} />
    </div>
  );
};

/* ── Provider Inspector ── */
/**
 * A principal change is a new owner: the session below is remounted with a new
 * key, so its dialog, secret, pending operation and subscriptions cannot survive
 * or revive under another identity.
 */
const SyncPage = () => {
  const { userId, scopeKey } = usePermissions();
  return <SyncPageSession key={`${userId ?? "anonymous"}@${scopeKey}`} />;
};

export default SyncPage;

const ProviderInspector = ({ provider, def, canUpdate, canDelete, canExecute, saving, running, onSave, onToggleEnabled, onDelete, onRunSync }: {
  provider: SyncProvider; def: ProviderDef;
  canUpdate: boolean;
  canDelete: boolean;
  canExecute: boolean;
  saving: boolean;
  running: boolean;
  onSave: (config: Record<string, unknown>) => Promise<unknown>;
  onToggleEnabled: (enabled: boolean) => void;
  onDelete: () => void;
  onRunSync: (mappingRef: string) => void;
}) => {
  const { t } = useTranslation();
  const { can, scopeKey } = usePermissions();
  // Pending edits, seeded once per selected provider (the parent remounts this
  // inspector with `key={provider.id}`). Non-secret fields prefill from the wire
  // config; secret fields always start blank because the wire never returns the
  // stored value, and an unchanged blank must not overwrite it.
  const [draft, setDraft] = useState<Record<string, string>>(() => initialFieldDrafts(def, provider.config));
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({});
  const [revealed, setRevealed] = useState<Record<string, boolean>>({});
  const [showErrors, setShowErrors] = useState(false);
  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  // A sync job pins one immutable mapping configuration version. The picker
  // lists the provider's configurations and sends the canonical
  // `<logical_id>:<version>` reference — never a free-form or implicit version.
  const [mappingRef, setMappingRef] = useState("");
  const mappingConfigsQuery = useQuery({
    queryKey: ["sync", "mapping-configurations", provider.id, scopeKey],
    queryFn: () => listMappingConfigurations({ provider_id: provider.id, limit: 200, offset: 0 }),
    enabled: def.activationSupported !== false,
  });
  const mappingConfigs = mappingConfigsQuery.data?.items ?? [];
  // Only the supported job shape is runnable: an active config that pulls into
  // the local inventory with source-wins resolution. The predicate is explicit
  // about the target, so a provider-target config is never offered as runnable.
  const mappingItems = mappingConfigs.map((config) => ({
    // The wire `id` is the canonical MappingRef `<logical_id>:<version>`.
    id: config.id,
    label: `${config.name} · v${config.version}`,
    searchText: config.logical_id,
    disabled: !isRunnableMappingConfiguration(config),
  }));
  const selectedMapping =
    mappingConfigs.find((config) => config.id === mappingRef) ?? null;
  const selectedMappingRunnable =
    selectedMapping != null && isRunnableMappingConfiguration(selectedMapping);
  const hasRunnableMapping = mappingConfigs.some(isRunnableMappingConfiguration);

  const secretHasValue = (key: string) =>
    provider.secretFields.find((secret) => secret.fieldKey === key)?.hasValue ?? false;

  // Only meaningful edits become the PATCH body: a blank secret is omitted so
  // the backend merge keeps the stored write-only value, and an unchanged field
  // is omitted so an unrelated config key is never overwritten.
  const patch = providerConfigPatch(def, draft, secretDrafts, provider.config);
  const hasChanges = Object.keys(patch).length > 0 || def.fields.some(field =>
    field.type === "integer" && provider.config[field.key] !== undefined && !draft[field.key]?.trim());
  const pendingSettings = hasChanges || saving;
  const resetSettings = () => {
    setDraft(initialFieldDrafts(def, provider.config));
    setSecretDrafts({});
    setRevealed({});
    setShowErrors(false);
    const first = def.fields[0];
    if (first) inputRefs.current[first.key]?.focus();
  };

  // A trust-boundary change must carry a fresh token: the backend refuses a PVE
  // base_url/token_identity change without one, and a TLS trust change is treated
  // the same. A same-boundary edit may keep the stored secret blank.
  const trustBoundaryChanged = (def.trustBoundaryKeys ?? []).some((key) => {
    const field = def.fields.find((candidate) => candidate.key === key);
    if (!field) return false;
    if (field.type === "boolean") {
      return (fieldWireValue(field, draft[key] ?? "") !== false) !== (provider.config[key] !== false);
    }
    const nextValue = fieldWireValue(field, draft[key] ?? "");
    const storedValue = provider.config[key];
    if (typeof nextValue === "number" || typeof storedValue === "number") return nextValue !== storedValue;
    return (typeof nextValue === "string" ? nextValue : "") !== (typeof storedValue === "string" ? storedValue : "");
  });
  const requiresFreshSecret = trustBoundaryChanged && (secretDrafts.api_token ?? "").trim().length === 0;

  const validate = (): Record<string, string> => {
    const next = validateProviderDrafts(def, draft, t, {
      stored: provider.config,
      secrets: secretDrafts,
      secretStored: secretHasValue,
    });
    if (requiresFreshSecret) next.api_token ??= t("inventory.sync.freshTokenRequired");
    return next;
  };

  const errors: Record<string, string> = showErrors ? validate() : {};
  const handleSave = async () => {
    if (!hasChanges || saving) return;
    const nextErrors = validate();
    setShowErrors(true);
    const firstInvalid = def.fields.find((field) => nextErrors[field.key]);
    if (firstInvalid) {
      inputRefs.current[firstInvalid.key]?.focus();
      return;
    }
    try {
      await onSave(patch);
      setShowErrors(false);
      setSecretDrafts({});
      setRevealed({});
    } catch {
      // The parent mutation reports the failure through a toast.
    }
  };

  return (
    <div className="flex min-w-0 flex-col gap-4">
      <ProviderHeaderCard
        provider={provider}
        def={def}
        canUpdate={canUpdate && def.activationSupported !== false}
        saving={saving}
        onToggleEnabled={onToggleEnabled}
      />

      <SourcePrincipalPanel key={scopeKey} providerId={provider.id} />

      <FormSection title={t("inventory.sync.connectionSettings")} contentClassName="space-y-3 pt-0">
        <div className="flex flex-col gap-3">
          {def.fields.map((field) => {
            const inputId = `sync-provider-field-${provider.id}-${field.key}`;
            const errorId = `${inputId}-error`;
            return (
              <ProviderConfigField
                key={field.key}
                inputId={inputId}
                errorId={errorId}
                field={field}
                error={errors[field.key]}
                canUpdate={canUpdate && !saving}
                draftValue={draft[field.key] ?? ""}
                secretValue={secretDrafts[field.key] ?? ""}
                revealed={revealed[field.key] ?? false}
                hasStoredSecret={field.secret === true && secretHasValue(field.key)}
                replaceSecret={field.key === "api_token" && trustBoundaryChanged}
                onDraftChange={(value) => setDraft((prev) => ({ ...prev, [field.key]: value }))}
                onSecretChange={(value) => setSecretDrafts((prev) => ({ ...prev, [field.key]: value }))}
                onToggleReveal={() => setRevealed((prev) => ({ ...prev, [field.key]: !prev[field.key] }))}
                inputRef={(node) => { inputRefs.current[field.key] = node; }}
              />
            );
          })}
        </div>
        {canUpdate && <div className="flex flex-wrap items-center gap-2">
          {hasChanges && <Button type="button" size="sm" variant="outline" disabled={saving} onClick={resetSettings}>
            {t("inventory.sync.revertSettings")}
          </Button>}
          <Button type="button" size="sm" variant={hasChanges ? "default" : "outline"}
            disabled={saving || !hasChanges} onClick={handleSave}>
            {saving && <Loader2 className="size-4 animate-spin" aria-hidden />}
            {t("save")}
          </Button>
        </div>}
        {canExecute && <SyncConnectionCheck key={`${scopeKey}:${saving}`} provider={provider} canExecute={canExecute}
          blockedReason={pendingSettings ? t("inventory.sync.pendingSettings") : undefined} />}
      </FormSection>

      {def.activationSupported !== false && (
        <RunSyncCard
          providerId={provider.id}
          canExecute={canExecute}
          mappingConfigsPending={mappingConfigsQuery.isPending}
          mappingConfigsError={mappingConfigsQuery.isError}
          onRetryMappingConfigs={() => { void mappingConfigsQuery.refetch(); }}
          mappingConfigsEmpty={mappingConfigs.length === 0}
          mappingItems={mappingItems}
          mappingRef={mappingRef}
          onMappingRefChange={setMappingRef}
          selectedMappingRunnable={selectedMappingRunnable}
          pendingSettings={pendingSettings}
          hasRunnableMapping={hasRunnableMapping}
          running={running}
          onRunSync={onRunSync}
        />
      )}

      <FormSection title={t("inventory.sync.sourceEntities")} description={t("inventory.sync.sourceEntitiesDescription")}>
        <SourceEntitiesSection providerId={provider.id} canRead={can("READ", "INVENTORY")} />
      </FormSection>

      {canDelete && (
        <FormSection title={t("inventory.sync.dangerZone")} description={t("inventory.sync.dangerZoneDescription")}>
          <Button size="sm" variant="destructive" className="h-9 w-full gap-1.5 text-sm" onClick={onDelete}>
            <Trash2 className="h-3.5 w-3.5" /> {t("remove")}
          </Button>
        </FormSection>
      )}
    </div>
  );
};

/* ── Declared source entities ── */
const SOURCE_ENTITIES_VISIBLE = 8;

/**
 * What the opened source declares, from the provider's own catalogue.
 *
 * Exactly one read for the selected provider; nothing is fetched for providers
 * that are not open. A refusal, an unknown coverage or an empty declaration is
 * shown as that, never replaced by a local list, count or sample.
 */
function SourceEntitiesSection({ providerId, canRead }: { providerId: string; canRead: boolean }) {
  const { t } = useTranslation();
  const { scopeKey } = usePermissions();
  const query = useQuery({
    // One owner for the catalogue identity: provider, direction and the
    // authorization revision. A different principal never reads this entry.
    queryKey: sourceCatalogueQueryKey(providerId, "pull", scopeKey),
    queryFn: () => getSourceCatalogue(providerId, "pull"),
    enabled: canRead,
    retry: false,
  });
  if (!canRead) return <p role="status">{t("inventory.sync.sourceEntitiesForbidden")}</p>;
  if (query.isPending) return <p role="status">{t("inventory.sync.sourceEntitiesLoading")}</p>;
  if (query.isError) {
    const denied = query.error instanceof ApiError && (query.error.status === 401 || query.error.status === 403);
    return <p role="alert">{t(denied ? "inventory.sync.sourceEntitiesForbidden" : "inventory.sync.sourceEntitiesUnavailable")}</p>;
  }
  const entities = [...new Set(query.data.resources.map((resource) => resource.entity))];
  if (entities.length === 0) return <p role="status">{t("inventory.sync.sourceEntitiesUnknown")}</p>;
  const visible = entities.slice(0, SOURCE_ENTITIES_VISIBLE);
  const hidden = entities.length - visible.length;
  const noReadOperations = query.data.capabilities.every((capability) => capability.operations.length === 0);
  return (
    <>
      <div className="flex flex-wrap gap-1.5">
        {visible.map((entity) => (
          <span key={entity} className="rounded border border-border bg-muted px-1.5 py-0.5 font-mono text-xs text-muted-foreground">
            {entity}
          </span>
        ))}
        {hidden > 0 ? (
          <span className="rounded border border-border bg-muted px-1.5 py-0.5 text-xs text-muted-foreground">
            {t("inventory.sync.moreEntities", { count: hidden })}
          </span>
        ) : null}
      </div>
      <p className="text-xs text-muted-foreground">
        {t("inventory.sync.sourceEntitiesCoverage", { coverage: t(`inventory.sync.sourceCoverage.${query.data.coverage}`) })}
      </p>
      {noReadOperations ? (
        <p className="text-xs text-muted-foreground">{t("inventory.sync.sourceEntitiesNoReadOperations")}</p>
      ) : null}
    </>
  );
}

function SourcePrincipalPanel({ providerId }: { providerId: string }) {
  const { t } = useTranslation();
  const permissions = usePermissions();
  const { can, userId, scopeKey } = permissions;
  const qc = useQueryClient();
  const [confirmOpen, setConfirmOpen] = useState(false);
  const revokeButton = useRef<HTMLButtonElement>(null);
  const queryKey = ["sync", "source-principal", scopeKey, providerId] as const;
  const enabled = !!userId && can("READ", "INVENTORY") && can("READ", "SERVICE_PRINCIPAL");
  const query = useQuery({
    queryKey,
    queryFn: () => getSourcePrincipal(providerId),
    enabled,
    retry: false,
  });
  // The principal write belongs to this panel instance: a late response after
  // unmount or a principal change writes nothing and reports nothing.
  const aliveRef = useRef(true);
  const inFlight = useRef(new Set<AbortController>());
  useEffect(() => {
    aliveRef.current = true;
    const controllers = inFlight.current;
    return () => {
      aliveRef.current = false;
      for (const controller of controllers) controller.abort();
      controllers.clear();
    };
  }, []);
  const [busy, setBusy] = useState(false);
  const [updateFailed, setUpdateFailed] = useState(false);
  const principalOperation = useRef<{ revoked: boolean } | null>(null);
  const changeStatus = async (next: SourceServicePrincipal["status"]) => {
    const operation = { revoked: false };
    principalOperation.current = operation;
    const controller = new AbortController();
    inFlight.current.add(controller);
    setBusy(true);
    setUpdateFailed(false);
    void qc.cancelQueries({ queryKey, exact: true });
    try {
      const data = await updateSourcePrincipal(providerId, { status: next }, controller.signal);
      if (!aliveRef.current) return;
      qc.setQueryData(queryKey, data);
    } catch (error) {
      if (!aliveRef.current) return;
      setUpdateFailed(true);
      if (error instanceof ApiError && [403, 404, 409].includes(error.status)) {
        void qc.invalidateQueries({ queryKey, exact: true });
      }
    } finally {
      inFlight.current.delete(controller);
      if (principalOperation.current === operation) {
        principalOperation.current = null;
        if (aliveRef.current) setBusy(false);
      }
    }
  };
  if (!enabled) return null;
  const principal = query.isError ? undefined : query.data;
  const denied = query.error instanceof ApiError && query.error.status === 403;
  const status = principal?.status;
  return (
    <FormSection
      title={t("inventory.sync.principalTitle")}
      description={t("inventory.sync.principalDescription")}
      contentClassName="flex flex-col items-start gap-2 pt-0"
      action={status && (
        <span aria-live="polite">
          <StatusChip
            status={status === "active" ? "positive" : status === "disabled" ? "warning" : "negative"}
            label={t(`inventory.sync.principalStatus.${status}`)}
          />
        </span>
      )}
    >
      {query.isPending ? <p role="status">{t("inventory.sync.principalLoading")}</p> : query.isError ? (
        <p role="alert">{t(denied ? "inventory.sync.principalDenied" : "inventory.sync.principalLoadFailed")}</p>
      ) : principal && (
        <>
          <details className="max-w-full text-sm">
            <summary className="cursor-pointer py-2 max-md:min-h-[44px]">{t("inventory.sync.principalIds")}</summary>
            <DefinitionGrid singleColumn fields={[
              { label: t("inventory.sync.principalId"), value: principal.service_principal_id },
              { label: t("inventory.sync.principalDomain"), value: principal.domain_id },
            ]} />
          </details>
          {surfaceAccess.accessRules(permissions) && <Link className="text-sm text-primary underline" to={ACCESS_CONTROL_ROUTE}>{t("inventory.sync.principalPolicies")}</Link>}
          {principal.can_update && status !== "revoked" && (
            <div className="flex flex-wrap gap-2">
              <Button type="button" size="lg" variant="outline" disabled={busy} onClick={() => { void changeStatus(status === "active" ? "disabled" : "active"); }}>
                {t(status === "active" ? "inventory.sync.principalPause" : "inventory.sync.principalResume")}
              </Button>
              <Button ref={revokeButton} type="button" size="lg" variant="destructive" disabled={busy} onClick={() => setConfirmOpen(true)}>{t("inventory.sync.principalRevoke")}</Button>
            </div>
          )}
          {updateFailed && <p role="alert">{t("inventory.sync.principalUpdateFailed")}</p>}
          <ConfirmDeleteDialog open={confirmOpen} onOpenChange={setConfirmOpen}
            title={t("inventory.sync.principalRevokeTitle")} description={t("inventory.sync.principalRevokeDescription")}
            cancelLabel={t("cancel")} confirmLabel={t("inventory.sync.principalRevoke")}
            onCloseAutoFocus={(event) => {
              if (revokeButton.current && !revokeButton.current.disabled) {
                event.preventDefault();
                revokeButton.current.focus();
              }
            }}
            confirmProps={{ onClick: () => { void changeStatus("revoked"); }, disabled: busy }} />
        </>
      )}
    </FormSection>
  );
}

/* ── Provider Header ── */
const ProviderHeaderCard = ({
  provider,
  def,
  canUpdate,
  saving,
  onToggleEnabled,
}: {
  provider: SyncProvider;
  def: ProviderDef;
  canUpdate: boolean;
  saving: boolean;
  onToggleEnabled: (enabled: boolean) => void;
}) => {
  const { t } = useTranslation();
  return (
    <FormSection title={t("inventory.sync.inspectorTitle")} contentClassName="pt-0">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="min-w-0">
          <h3 className="text-sm font-medium">{provider.name}</h3>
          <p className="text-xs text-muted-foreground">{def.name}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span>{provider.enabled ? t("enabled") : t("disabled")}</span>
          {canUpdate && <Switch
            checked={provider.enabled}
            disabled={saving}
            onCheckedChange={onToggleEnabled}
            aria-label={t("inventory.sync.toggleProvider")}
          />}
        </div>
      </div>
    </FormSection>
  );
};

/* ── Provider Connection Field ── */
interface ProviderConfigFieldProps {
  inputId: string;
  errorId: string;
  field: ProviderDef["fields"][number];
  error?: string;
  canUpdate: boolean;
  draftValue: string;
  secretValue: string;
  revealed: boolean;
  hasStoredSecret: boolean;
  onDraftChange: (value: string) => void;
  onSecretChange: (value: string) => void;
  onToggleReveal: () => void;
  inputRef: (node: HTMLInputElement | null) => void;
}

const ProviderSecretInput = ({
  inputId, errorId, field, error, canUpdate, secretValue, revealed,
  hasStoredSecret, onSecretChange, onToggleReveal, inputRef,
}: Omit<ProviderConfigFieldProps, "draftValue" | "onDraftChange">) => {
  const { t } = useTranslation();
  return (
    <div className="flex gap-1">
      <Input
        id={inputId}
        ref={inputRef}
        type={revealed ? "text" : "password"}
        className="h-9 min-w-0 flex-1 text-sm"
        value={secretValue}
        onChange={(e) => onSecretChange(e.target.value)}
        placeholder={hasStoredSecret ? undefined : field.placeholder}
        autoComplete="new-password"
        readOnly={!canUpdate}
        aria-invalid={error ? true : undefined}
        aria-describedby={error ? errorId : `${inputId}-hint`}
      />
      {secretValue.length > 0 && (
        <Button
          type="button"
          variant="outline"
          size="icon"
          className="size-9"
          aria-label={revealed ? t("inventory.sync.hideSecret") : t("inventory.sync.showSecret")}
          aria-pressed={revealed}
          onClick={onToggleReveal}
        >
          {revealed ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
        </Button>
      )}
    </div>
  );
};

const ProviderConfigField = ({
  inputId,
  errorId,
  field,
  error,
  canUpdate,
  draftValue,
  secretValue,
  revealed,
  hasStoredSecret,
  replaceSecret,
  onDraftChange,
  onSecretChange,
  onToggleReveal,
  inputRef,
}: ProviderConfigFieldProps & { replaceSecret: boolean }) => {
  const { t } = useTranslation();
  if (!field.secret && field.type === "boolean") {
    return <SwitchRow label={field.label} checked={draftValue !== "false"} disabled={!canUpdate}
      onCheckedChange={checked => onDraftChange(String(checked))} />;
  }
  return (
    <FormField
      label={field.label}
      htmlFor={inputId}
      required={field.required && (!hasStoredSecret || replaceSecret)}
    >
      {field.secret ? (
        <ProviderSecretInput
          inputId={inputId} errorId={errorId} field={field} error={error}
          canUpdate={canUpdate} secretValue={secretValue} revealed={revealed}
          hasStoredSecret={hasStoredSecret} onSecretChange={onSecretChange}
          onToggleReveal={onToggleReveal} inputRef={inputRef}
        />
      ) : (
        <Input
          id={inputId}
          ref={inputRef}
          type={field.type === "url" ? "url" : "text"}
          inputMode={field.type === "integer" ? "numeric" : undefined}
          className="h-9 text-sm"
          value={draftValue}
          onChange={(e) => onDraftChange(e.target.value)}
          placeholder={field.placeholder}
          autoComplete="off"
          readOnly={!canUpdate}
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
        />
      )}
      {field.secret && !error && (
        <p id={`${inputId}-hint`} className="text-xs leading-4 text-muted-foreground">
          {replaceSecret ? t("inventory.sync.freshTokenRequired") : hasStoredSecret
            ? t(canUpdate ? "inventory.sync.secretKeepHint" : "inventory.sync.secretHasValue")
            : t("inventory.sync.secretMissing")}
        </p>
      )}
      {error && (
        <p id={errorId} className="text-xs text-destructive">{error}</p>
      )}
    </FormField>
  );
};

/* ── Run Sync ── */
const LatestJobPanel = ({ providerId }: { providerId: string }) => {
  const { t } = useTranslation();
  const location = useLocation();
  const { scopeKey } = usePermissions();
  const query = useQuery(latestSyncJobQuery(providerId, scopeKey));
  const status = query.error instanceof ApiError ? query.error.status : undefined;
  const denied = status === 401 || status === 403;
  return (
    <div className="flex flex-wrap items-center gap-2 border-t border-border pt-2 text-xs text-muted-foreground">
      <span className="font-medium text-foreground">{t("inventory.sync.latestJob")}</span>
      {query.isPending ? t("inventory.sync.latestJobLoading")
        : denied ? t("inventory.sync.sourceDetail.readForbidden")
        : query.isError ? t("inventory.sync.latestJobLoadFailed")
        : query.data ? (
          <Button variant="link" asChild className="h-auto p-0">
            <Link to={syncSourceRunHref(providerId, query.data.id, location)}><SyncRunStatus status={query.data.status} /></Link>
          </Button>
        ) : t("inventory.sync.latestJobNone")}
    </div>
  );
};

const RunSyncCard = ({
  providerId,
  canExecute,
  mappingConfigsPending,
  mappingConfigsError,
  onRetryMappingConfigs,
  mappingConfigsEmpty,
  mappingItems,
  mappingRef,
  onMappingRefChange,
  selectedMappingRunnable,
  pendingSettings,
  hasRunnableMapping,
  running,
  onRunSync,
}: {
  providerId: string;
  canExecute: boolean;
  mappingConfigsPending: boolean;
  mappingConfigsError: boolean;
  onRetryMappingConfigs: () => void;
  mappingConfigsEmpty: boolean;
  mappingItems: SearchableSelectOption[];
  mappingRef: string;
  onMappingRefChange: (value: string) => void;
  selectedMappingRunnable: boolean;
  pendingSettings: boolean;
  hasRunnableMapping: boolean;
  running: boolean;
  onRunSync: (mappingRef: string) => void;
}) => {
  const { t } = useTranslation();
  const { can } = usePermissions();
  const runHint = !hasRunnableMapping ? t("inventory.sync.runnableConfigurationRequired")
    : pendingSettings && selectedMappingRunnable ? t("inventory.sync.runAfterSaving") : null;
  let content: React.ReactNode;
  if (!canExecute) {
    content = null;
  } else if (mappingConfigsPending) {
    content = (
      <p className="flex items-center gap-2 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        {t("inventory.sync.mappingConfigurationsLoading")}
      </p>
    );
  } else if (mappingConfigsError) {
    content = (
      <div className="flex flex-col gap-2">
        <p className="text-xs text-destructive">{t("inventory.sync.mappingConfigurationsLoadFailed")}</p>
        <Button size="sm" variant="outline" className="h-9 w-fit gap-1.5 text-sm" onClick={onRetryMappingConfigs}>
          <RefreshCw className="h-3.5 w-3.5" />
          {t("retry")}
        </Button>
      </div>
    );
  } else if (mappingConfigsEmpty) {
    content = (
      <div className="flex flex-col gap-2">
        <p className="text-xs text-muted-foreground">{t("inventory.sync.noMappingConfigurations")}</p>
        {can("CREATE", "INVENTORY") && <Button asChild size="sm" variant="outline" className="h-9 w-fit gap-1.5 text-sm">
          <Link to={`/inventory/sync/${providerId}/mappings/new`}>
            <Plus className="h-3.5 w-3.5" />
            {t("inventory.sync.createMappingConfiguration")}
          </Link>
        </Button>}
      </div>
    );
  } else {
    content = (
      <div className="flex flex-col gap-2">
        <div className="flex flex-col gap-1">
          <span className="text-xs font-medium text-muted-foreground">
            {t("inventory.sync.mappingConfiguration")}
          </span>
          <SearchableSelect
            id={`sync-run-mapping-${providerId}`}
            aria-label={t("inventory.sync.mappingConfiguration")}
            items={mappingItems}
            value={mappingRef}
            onValueChange={onMappingRefChange}
            placeholder={t("inventory.sync.selectMappingConfiguration")}
            searchPlaceholder={t("inventory.sync.searchMappingConfiguration")}
            emptyText={t("inventory.sync.noMappingConfigurations")}
          />
        </div>
        {runHint && <p id={`sync-pending-${providerId}`} className="text-sm text-muted-foreground">{runHint}</p>}
        <Button
          size="sm"
          variant={selectedMappingRunnable && !pendingSettings ? "default" : "outline"}
          className="w-fit"
          disabled={!selectedMappingRunnable || pendingSettings || running}
          aria-describedby={runHint ? `sync-pending-${providerId}` : undefined}
          onClick={() => { if (selectedMappingRunnable && !pendingSettings && !running) onRunSync(mappingRef); }}
        >
          {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
          {t("inventory.sync.syncNow")}
        </Button>
        {selectedMappingRunnable && <details className="text-xs text-muted-foreground">
          <summary className="w-fit cursor-pointer py-2 max-md:min-h-[44px]">{t("inventory.sync.mappingRefHelp")}</summary>
          <code className="select-all hyphens-none">{mappingRef}</code>
        </details>}
      </div>
    );
  }

  return (
    <FormSection title={t("inventory.sync.runSync")} contentClassName="space-y-3 pt-0">
      {content}
      <LatestJobPanel providerId={providerId} />
    </FormSection>
  );
};

/* ── Add Provider Editor ── */
const SyncProviderEditor = ({ open, onOpenChange, onAdd, creating }: {
  open: boolean; onOpenChange: (v: boolean) => void;
  onAdd: (providerId: string, name: string, config: Record<string, unknown>, enabled: boolean) => Promise<boolean>;
  creating: boolean;
}) => {
  const { t } = useTranslation();
  const providerDefs = useProviders();
  const [step, setStep] = useState<"select" | "configure">("select");
  const [selectedProvider, setSelectedProvider] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [draft, setDraft] = useState<Record<string, string>>({});
  const [secrets, setSecrets] = useState<Record<string, string>>({});
  const [showSecrets, setShowSecrets] = useState<Record<string, boolean>>({});
  const [errors, setErrors] = useState<Record<string, string>>({});
  const inputRefs = useRef<Record<string, HTMLInputElement | null>>({});

  const def = providerDefs.find(d => d.id === selectedProvider);
  const reset = () => {
    setStep("select"); setSelectedProvider(null); setName("");
    setDraft({}); setSecrets({}); setShowSecrets({}); setErrors({});
  };
  const choose = (provider: ProviderDef) => {
    setSelectedProvider(provider.id);
    setStep("configure");
    setName(`${provider.name} ${t("inventory.sync.instanceSuffix")}`);
    // Start from the definition's defaults: TLS verification stays on unless the
    // operator turns it off, and no wire value is invented for connection data.
    setDraft(initialFieldDrafts(provider, {}));
    setSecrets({});
    setErrors({});
  };
  const submit = async () => {
    if (!def || creating) return;
    const nextErrors = validateProviderDrafts(def, draft, t, { secrets });
    setErrors(nextErrors);
    const firstInvalid = def.fields.find(field => nextErrors[field.key]);
    if (firstInvalid) {
      inputRefs.current[firstInvalid.key]?.focus();
      return;
    }
    // The plaintext lives only in this form until the request settles. On
    // success the whole draft (including the secret) is dropped; on failure it
    // stays so the operator can correct and resubmit.
    const created = await onAdd(def.id, name.trim(), providerConfigFromDrafts(def, draft, secrets), !def.createDisabled);
    if (created) reset();
  };

  return (
    <EntityEditorHost
      open={open}
      onOpenChange={v => { if (!v) { reset(); } onOpenChange(v); }}
      title={<span className="flex items-center gap-2">
        <Plug className="h-4 w-4 text-primary" />
        {step === "select" ? t("inventory.sync.chooseProvider") : t("inventory.sync.configure", { name: def?.name ?? "" })}
      </span>}
      description={t("inventory.sync.addProviderDescription")}
      footer={
        <>
          {step === "configure" && (
            <Button variant="ghost" size="sm" className="h-9 text-sm" onClick={() => setStep("select")}>← {t("back")}</Button>
          )}
          <div className="flex-1" />
          <Button data-editor-cancel variant="outline" size="sm" className="h-9 text-sm" onClick={() => { reset(); onOpenChange(false); }}>{t("cancel")}</Button>
          {step === "configure" && (
            <Button size="sm" className="h-9 text-sm gap-1" disabled={!name.trim() || creating}
              onClick={() => { void submit(); }}>
              {creating ? <Loader2 className="h-3 w-3 animate-spin" /> : <Plus className="h-3 w-3" />}
              {t("inventory.sync.addProvider")}
            </Button>
          )}
        </>
      }
    >
      <div className="min-w-0">
        {step === "select" ? (
          <div className="grid gap-2">
            {providerDefs.map(p => (
              <Button variant="ghost" type="button" key={p.id} onClick={() => choose(p)}
                className="h-auto w-full justify-start gap-3 whitespace-normal rounded-lg border border-border p-3 text-left transition-colors hover:border-primary hover:bg-accent group">
                <div className="size-10 shrink-0 rounded-lg surface-inset flex items-center justify-center">
                  <p.icon className={cn("h-5 w-5", p.color)} />
                </div>
                <div className="flex-1">
                  <div className="text-sm font-medium text-foreground">{p.name}</div>
                  <div className="text-xs text-muted-foreground">{p.description}</div>
                </div>
                <ChevronRight className="h-4 w-4 text-muted-foreground group-hover:text-foreground transition-colors" />
              </Button>
            ))}
          </div>
        ) : def ? (
          <div className="space-y-3">
            <FormField label={t("inventory.sync.displayName")} htmlFor="sync-provider-new-name" required>
              <Input id="sync-provider-new-name" className="h-9 text-sm border-border" value={name} onChange={e => setName(e.target.value)} autoComplete="off" />
            </FormField>
            {def.fields.map(f => {
              if (!f.secret && f.type === "boolean") {
                return <SwitchRow key={f.key} label={f.label} checked={(draft[f.key] ?? f.defaultValue) !== "false"}
                  onCheckedChange={checked => setDraft(p => ({ ...p, [f.key]: String(checked) }))} />;
              }
              const inputId = `sync-provider-new-${f.key}`;
              const errorId = `${inputId}-error`;
              return (
                <FormField key={f.key} label={f.label} htmlFor={inputId} required={f.required}>
                  {f.secret ? (
                    <div className="flex gap-1">
                      <Input id={inputId} type={showSecrets[f.key] ? "text" : "password"} className="h-9 text-sm flex-1 border-border"
                        value={secrets[f.key] ?? ""} onChange={e => setSecrets(p => ({ ...p, [f.key]: e.target.value }))}
                        placeholder={f.placeholder} autoComplete="new-password"
                        aria-invalid={errors[f.key] ? true : undefined} aria-describedby={errors[f.key] ? errorId : undefined} />
                      <Button
                        variant="outline"
                        size="icon"
                        className="size-9"
                        aria-label={showSecrets[f.key] ? t("inventory.sync.hideSecret") : t("inventory.sync.showSecret")}
                        aria-pressed={!!showSecrets[f.key]}
                        onClick={() => setShowSecrets(p => ({ ...p, [f.key]: !p[f.key] }))}
                      >
                        {showSecrets[f.key] ? <EyeOff className="h-3 w-3" /> : <Eye className="h-3 w-3" />}
                      </Button>
                    </div>
                  ) : (
                    <Input id={inputId} ref={(node) => { inputRefs.current[f.key] = node; }}
                      type={f.type === "url" ? "url" : "text"}
                      inputMode={f.type === "integer" ? "numeric" : undefined}
                      className="h-9 text-sm border-border" value={draft[f.key] ?? ""}
                      onChange={e => setDraft(p => ({ ...p, [f.key]: e.target.value }))} placeholder={f.placeholder} autoComplete="off"
                      aria-invalid={errors[f.key] ? true : undefined} aria-describedby={errors[f.key] ? errorId : undefined} />
                  )}
                  {f.pairWith && !errors[f.key] ? (
                    <p className="text-xs leading-4 text-muted-foreground">{t("inventory.sync.preflightHint")}</p>
                  ) : null}
                  {errors[f.key] ? <p id={errorId} className="text-xs text-destructive">{errors[f.key]}</p> : null}
                </FormField>
              );
            })}
          </div>
        ) : null}
      </div>
    </EntityEditorHost>
  );
};
