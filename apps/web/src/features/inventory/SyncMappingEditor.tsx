import { useMemo, useState, useCallback, useRef, type Dispatch, type SetStateAction } from "react";
import { useTranslation } from "react-i18next";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useApiMutation } from "@/shared/api/hooks";
import { ApiError } from "@/shared/api/client";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { Link, useLocation, useNavigate, useParams, useSearchParams } from "react-router";
import {
  AlertTriangle,
  Info,
  Layers,
  Plus,
} from "lucide-react";
import { notify } from "@/shared/lib/notifications";

import SurfaceCard from "@/shared/ui-shared/SurfaceCard";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import EntityDetail from "@/shared/ui-shared/EntityDetail";
import DefinitionGrid from "@/shared/ui-shared/DefinitionGrid";
import FormSection from "@/shared/ui-shared/FormSection";
import FormField from "@/shared/ui-shared/FormField";
import FormGrid from "@/shared/ui-shared/FormGrid";
import FormSelect from "@/shared/ui-shared/FormSelect";
import SearchableSelect from "@/shared/ui-shared/SearchableSelect";
import SectionTabs from "@/shared/ui-shared/SectionTabs";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import { Tabs, TabsContent } from "@/shared/ui-primitives/tabs";
import PageState from "@/shared/ui-shared/PageState";
import { SwitchRow } from "@/shared/ui-primitives/switch";
import type { MappingConfiguration, MappingTarget, EntityMapping, FieldMapping } from "@/shared/api/types";
import type { components } from "@/shared/api/schema.gen";
import { listProviders } from "@/features/inventory/sync-api";
import {
  describeSourceValue,
  getMappingConfiguration,
  createMappingConfiguration,
  updateMappingConfiguration,
  effectiveFieldRoots,
  getSourceCatalogue,
  hasLiteralTransformTypeMismatch,
  isEditableMappingVersion,
  isRunnableMappingConfiguration,
  listLocalInventoryResources,
  localInventoryResourcesQueryKey,
  mappingConfigurationQueryKey,
  providerDirectionCapability,
  sourceCatalogueQueryKey,
  sourceFieldRoot,
  type SourceCatalogueField,
} from "@/features/inventory/sync-mapping-api";

import { canonicalSyncMappingRef, SYNC_MAPPINGS_ROUTE, syncMappingHref, syncMappingNavigation } from "./syncMappingRoutes";
import { isSyncId, syncInFlightRunHref, syncProviderQuery, syncSourceDetailHref, SYNC_PROVIDER_PARAM } from "./syncSections";
import SyncSourceReference from "./SyncSourceReference";

import FieldTreeRail from "@/features/inventory/components/sync-mapping/FieldTreeRail";
import { useCollectionPreviewFocus } from "@/shared/ui-shared/useCollectionPreviewFocus";
import ExpressionBuilder from "@/features/inventory/components/sync-mapping/ExpressionBuilder";
import PreviewDiff from "@/features/inventory/components/sync-mapping/PreviewDiff";
import ConflictDialog from "@/features/inventory/components/sync-mapping/ConflictDialog";
import AddEntityDialog from "@/features/inventory/components/sync-mapping/AddEntityDialog";
import BoundSelectionPreview from "@/features/inventory/components/sync-mapping/BoundSelectionPreview";
import ProspectiveQemuPreview from "@/features/inventory/components/sync-mapping/ProspectiveQemuPreview";
import ResourceSelection from "@/features/inventory/components/sync-mapping/ResourceSelection";
import { predicateEditsAllowed, predicateFields } from "./selectionPredicates";

type EditorMode = "create" | "edit" | "readonly";

interface SelectedField {
  entityId: string;
  fieldId: string;
}

interface WorkbenchSelection {
  selectedField: SelectedField | null;
  setSelectedField: Dispatch<SetStateAction<SelectedField | null>>;
  selectedEntityId: string | null;
  setSelectedEntityId: Dispatch<SetStateAction<string | null>>;
  activeTab: "expression" | "preview" | "settings";
  setActiveTab: Dispatch<SetStateAction<"expression" | "preview" | "settings">>;
}

function makeDraftConfiguration(providerId: string, name: string): MappingConfiguration {
  const now = new Date().toISOString();
  const logicalId = crypto.randomUUID();
  return {
    id: `draft-${logicalId}`,
    logical_id: logicalId,
    name,
    version: 0,
    is_latest: true,
    provider_id: providerId,
    // A new configuration defaults to the supported shape: the typed local
    // inventory target with source-wins resolution, pulling from the provider.
    target: { kind: "local_inventory" },
    status: "active",
    direction: "pull",
    conflict_mode: "source_wins",
    absence_policy: "retain_and_report",
    entity_mappings: [],
    created_at: now,
    in_flight_job_count: 0,
  };
}

function makeFieldMapping(sourceField: string, targetField: string): FieldMapping {
  return {
    id: `fm-${crypto.randomUUID()}`,
    source_field: sourceField,
    target_field: targetField,
    enabled: true,
    forward_transform: {
      operator: "identity",
      args: { field: sourceField },
    },
    reverse_transform: null,
  };
}

/** Select wire value for a mapping target: `local_inventory` or `provider:<uuid>`. */
function targetToSelectValue(target: MappingTarget): string {
  return target.kind === "local_inventory" ? "local_inventory" : `provider:${target.provider_id}`;
}

function selectValueToTarget(value: string): MappingTarget {
  return value.startsWith("provider:")
    ? { kind: "provider", provider_id: value.slice("provider:".length) }
    : { kind: "local_inventory" };
}

const SyncMappingEditor = () => {
  const { id, mode, providerId } = useParams<{ id?: string; mode?: string; providerId?: string }>();
  const { can, scopeKey } = usePermissions();
  // Workbench selection survives saving a new version; the authoring draft does not.
  const [selectedField, setSelectedField] = useState<SelectedField | null>(null);
  const [selectedEntityId, setSelectedEntityId] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<"expression" | "preview" | "settings">("expression");
  // Authoring state belongs to one route identity and capability scope. Leaving
  // it discards the draft without invalidating the saved configuration cache.
  const scope = JSON.stringify([id, mode, providerId, scopeKey, can("CREATE", "INVENTORY"), can("UPDATE", "INVENTORY")]);
  return <SyncMappingEditorState key={scope} selection={{ selectedField, setSelectedField, selectedEntityId, setSelectedEntityId, activeTab, setActiveTab }} />;
};

const SyncMappingEditorState = ({ selection }: { selection: WorkbenchSelection }) => {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const qc = useQueryClient();
  const {
    id: routeId,
    mode: modeParam,
    providerId: routeProviderId,
  } = useParams<{ id?: string; mode?: string; providerId?: string }>();
  const canonicalId = routeId ? canonicalSyncMappingRef(routeId) : undefined;
  const id = canonicalId ?? routeId;
  const [searchParams] = useSearchParams();
  const mode: EditorMode =
    modeParam === "readonly" ? "readonly" : modeParam === "create" || !id ? "create" : "edit";

  // The rules list the editor was opened from. A scoped source list puts its
  // provider in the route (create) or in `provider` (any version opened from the
  // embedded section); the id is validated before it becomes a path segment, so
  // the return target is one of the two real lists, never an arbitrary URL.
  const providerParam = searchParams.get(SYNC_PROVIDER_PARAM);
  const originProviderId =
    routeProviderId && isSyncId(routeProviderId)
      ? routeProviderId
      : providerParam && isSyncId(providerParam)
        ? providerParam
        : null;
  const listOriginHref = originProviderId
    ? syncSourceDetailHref(originProviderId, "rules", location)
    : `${SYNC_MAPPINGS_ROUTE}${location.search}${location.hash}`;
  const returnFromEditor = () => {
    if (originProviderId && location.key === "default") void navigate(listOriginHref);
    else void navigate(-1);
  };

  /**
   * Same editor version with the surrounding query context, plus the origin
   * provider when the editor was opened on a scoped create route. Saving must
   * not drop the list filters or the origin.
   */
  const editorNavigation = (ref: string) => {
    const target = syncMappingNavigation(location, ref, "edit");
    if (!originProviderId) return target;
    const params = new URLSearchParams(target.search);
    params.set(SYNC_PROVIDER_PARAM, originProviderId);
    const qs = params.toString();
    return { ...target, search: qs ? `?${qs}` : "" };
  };

  // View-but-not-edit: a user can open the editor read-only but only sees the
  // save/persist action when they hold UPDATE on inventory; navigation/preview stay.
  const { can, scopeKey } = usePermissions();
  const canWrite = can(mode === "create" ? "CREATE" : "UPDATE", "INVENTORY");

  const { selectedField, setSelectedField, selectedEntityId, setSelectedEntityId, activeTab, setActiveTab } = selection;
  const [initialDraft] = useState<MappingConfiguration | null>(() =>
    mode === "create"
      ? makeDraftConfiguration(
          "",
          t("sync.mapping.defaultConfigName", "New mapping configuration"),
        )
       : null,
  );
  const [draft, setDraft] = useState<MappingConfiguration | null>(initialDraft);
  const [draftSource, setDraftSource] = useState<MappingConfiguration | null>(null);
  const [selectionInputPending, setSelectionInputPending] = useState(false);
  const saveInFlight = useRef(false);
  const [authoringGeneration, setAuthoringGeneration] = useState(0);
  const authoringGenerationRef = useRef(0);
  // Save and discard end an authoring generation. Retained results from that
  // lifetime cannot recreate a draft after the save settles or history returns.
  const invalidateAuthoring = () => {
    const nextGeneration = authoringGenerationRef.current + 1;
    authoringGenerationRef.current = nextGeneration;
    setAuthoringGeneration(nextGeneration);
  };
  const [conflictDialogOpen, setConflictDialogOpen] = useState(false);
  const [conflictData, setConflictData] = useState<{
    newVersion: number;
    savedBy?: string;
    savedAt?: string;
    newId?: string;
  } | null>(null);
  const [addEntityOpen, setAddEntityOpen] = useState(false);
  const fieldEditor = useRef<HTMLElement>(null);
  const addFocus = useCollectionPreviewFocus(fieldEditor);
  const openAddEntity = () => {
    if (document.activeElement instanceof HTMLElement) addFocus.capture(document.activeElement);
    setAddEntityOpen(true);
  };

  // ── Fetch existing config ─────────────────────────────────

  const providersQuery = useQuery({
    queryKey: ["sync", "providers", "mapping-editor", scopeKey],
    queryFn: () => listProviders({ limit: 100, offset: 0, order: "asc" }),
    enabled: mode === "create",
  });

  const configQuery = useQuery({
    queryKey: mappingConfigurationQueryKey(id, scopeKey),
    queryFn: ({ signal }) => getMappingConfiguration(id!, signal),
    enabled: !!id && mode !== "create",
    staleTime: 0,
    refetchOnMount: "always",
    // Raw JSON number tokens must not be copied into ordinary objects by
    // TanStack's deep structural sharing during a refetch.
    structuralSharing: false,
  });
  const historical = mode !== "create" && !!configQuery.data && !isEditableMappingVersion(configQuery.data);
  const isReadonly = mode === "readonly" || !canWrite || historical;

  const changeDraft = useCallback((update: SetStateAction<MappingConfiguration | null>) => {
    if (isReadonly || saveInFlight.current || authoringGeneration !== authoringGenerationRef.current) return false;
    const saved = configQuery.data;
    if (configQuery.isSuccess && saved && saved.id === id) setDraftSource(first => first ?? saved);
    setDraft(update);
    return true;
  }, [authoringGeneration, configQuery.data, configQuery.isSuccess, id, isReadonly]);

  const providers = providersQuery.isSuccess ? providersQuery.data.items : [];
  const defaultProviderId = routeProviderId ?? providers[0]?.id ?? "";

  // Target choices: the typed local inventory (the only supported runnable
  // target) plus any provider as an explicit remote target. Never implicit.
  const targetOptions = [
    { value: "local_inventory", label: t("sync.mapping.targetLocalInventory", "Local inventory") },
    ...providers
      .filter((provider) => providerDirectionCapability(provider.providerId) === "write")
      .map((provider) => ({
        value: `provider:${provider.id}`,
        label: `${t("sync.mapping.targetProvider", "Provider")}: ${provider.name}`,
      })),
  ];

  // A draft belongs to the configuration it was started from; another saved
  // mapping must not inherit its edits, invalid literal text or error state.
  const draftForId = draft && (mode === "create" || draft.id === id) ? draft : null;
  // Initialize draft from server data when loaded
  const draftWithDefaults =
    mode === "create" && draftForId
      ? { ...draftForId, provider_id: draftForId.provider_id || defaultProviderId }
      : draftForId;
  const config = mode !== "create" && configQuery.data?.id !== id
    ? null
    : isReadonly ? configQuery.data ?? null : draftWithDefaults ?? configQuery.data ?? null;

  // Two separate owners, resolved by their own keys:
  //  · source metadata and the effective field grant come from the provider's
  //    source catalogue, keyed by provider + direction + source entity;
  //  · target fields come from the native catalogue entry of the current
  //    entity mapping's target model, never from the source entity.
  const catalogueMapping = config?.entity_mappings.find((em) => em.id === selectedEntityId);
  const selectedSourceEntity = (catalogueMapping
    ?? config?.entity_mappings.find((em) => em.id === selectedField?.entityId))?.source_entity;
  const selectedTargetEntity = catalogueMapping?.target_entity;
  const providerId = config?.provider_id ?? "";
  const mappingDirection = config?.direction ?? "pull";
  const isLocalTarget = config?.target?.kind === "local_inventory";
  // The addressed provider type owns the direction capability. The same query
  // backs SyncSourceReference, so reading it here adds no second request.
  const sourceProviderQuery = useQuery({
    ...syncProviderQuery(providerId, scopeKey),
    enabled: mode !== "create" && isSyncId(providerId),
  });
  const targetProviderId = config?.target.kind === "provider" ? config.target.provider_id : "";
  const targetProviderQuery = useQuery({
    ...syncProviderQuery(targetProviderId, scopeKey),
    enabled: mode !== "create" && isSyncId(targetProviderId),
  });

  const sourceCatalogueQuery = useQuery({
    queryKey: sourceCatalogueQueryKey(providerId, mappingDirection, scopeKey),
    queryFn: () => getSourceCatalogue(providerId, mappingDirection),
    enabled: isLocalTarget && Boolean(providerId) && Boolean(selectedSourceEntity),
    staleTime: 30_000,
    refetchOnMount: "always",
  });
  // A retained cache entry after a failed refetch is not a current grant.
  const sourceCatalogueCurrent =
    !sourceCatalogueQuery.isPending &&
    !sourceCatalogueQuery.isFetching &&
    !sourceCatalogueQuery.isError &&
    !sourceCatalogueQuery.isStale &&
    sourceCatalogueQuery.isFetchedAfterMount;
  const catalogue = sourceCatalogueQuery.data ?? null;
  const sourceResource = sourceCatalogueCurrent
    ? catalogue?.resources.find((resource) => resource.entity === selectedSourceEntity) ?? null
    : null;
  const sourceFieldFacts = useMemo(() => {
    const fields = sourceResource?.fields ?? [];
    return new Map(fields.map((field) => [field.name, field]));
  }, [sourceResource]);
  // Only roots the server granted for this direction are offered as suggestions.
  const permittedSourceRoots = useMemo(() => {
    if (!sourceCatalogueCurrent || !catalogue || !selectedSourceEntity) return [];
    return effectiveFieldRoots(catalogue, selectedSourceEntity);
  }, [sourceCatalogueCurrent, catalogue, selectedSourceEntity]);
  const sourceFieldSuggestions = (sourceResource?.fields ?? [])
    .filter((field) => permittedSourceRoots.includes(sourceFieldRoot(field.name)))
    .map((field) => field.name);

  const draftCreateEntities =
    !isReadonly && draftForId && isLocalTarget && (mappingDirection === "pull" || mappingDirection === "bidirectional")
      ? draftForId.entity_mappings.filter((entity) => entity.enabled)
      : [];
  const canReadNativeCatalogue = can("READ", "INVENTORY", "entry");
  const nativeTargetQuery = useQuery({
    queryKey: localInventoryResourcesQueryKey(scopeKey),
    queryFn: () => listLocalInventoryResources(),
    enabled:
      canReadNativeCatalogue && isLocalTarget &&
      (Boolean(selectedTargetEntity) || draftCreateEntities.length > 0),
  });
  // Disabling the query does not hide an earlier authorized response.
  const nativeTargetData =
    canReadNativeCatalogue && nativeTargetQuery.isSuccess && nativeTargetQuery.fetchStatus === "idle"
      ? nativeTargetQuery.data
      : undefined;
  const nativeFieldsByTarget = useMemo(() => {
    const byTarget = new Map<string, Map<string, boolean>>();
    for (const { targetEntity, fields } of nativeTargetData?.resources ?? []) {
      const targetFields = byTarget.get(targetEntity) ?? new Map<string, boolean>();
      for (const field of fields) {
        targetFields.set(field.name, targetFields.get(field.name) === true || field.required);
      }
      byTarget.set(targetEntity, targetFields);
    }
    return byTarget;
  }, [nativeTargetData]);
  const selectedTargetFields = nativeFieldsByTarget.get(selectedTargetEntity ?? "");
  const targetMetadataKnown = selectedTargetFields !== undefined;
  const targetFieldSuggestions = useMemo(
    () => selectedTargetFields ? [...selectedTargetFields.keys()] : [],
    [selectedTargetFields],
  );

  const nativeMetadataLoading = canReadNativeCatalogue && nativeTargetQuery.isFetching;
  const createNotices = nativeMetadataLoading ? [] : draftCreateEntities.flatMap((entity) => {
    const target = entity.target_entity;
    const fields = nativeFieldsByTarget.get(target);
    if (!fields) {
      return [{ id: entity.id, text: t("sync.mapping.createMappingsUnknown", { target }) }];
    }
    const mapped = new Set(entity.field_mappings
      .filter((field) => field.enabled && field.forward_transform)
      .map((field) => field.target_field));
    const missing = [...fields].filter(([name, required]) => required && !mapped.has(name)).map(([name]) => name);
    return missing.length ? [{
      id: entity.id,
      text: t("sync.mapping.createMappingsMissing", { target, fields: missing.join(", ") }),
    }] : [];
  });

  // ── Save mutation ─────────────────────────────────────────

  const saveMutation = useApiMutation({
    mutationFn: async ({ payload, original }: { payload: MappingConfiguration; original?: MappingConfiguration | null }) => {
      if (mode === "create") {
        return createMappingConfiguration({
          logical_id: payload.logical_id,
          name: payload.name,
          provider_id: payload.provider_id,
          target: payload.target,
          direction: payload.direction,
          conflict_mode: payload.conflict_mode,
          absence_policy: payload.absence_policy,
          entity_mappings: payload.entity_mappings,
          ...(payload.selection !== undefined && { selection: payload.selection }),
        });
      }
      // Compare with the version the draft came from, not a later cache response.
      // Omitted fields keep their original JSON numbers on the server.
      if (!id || original?.id !== id || payload.id !== id) throw new Error(t("sync.mapping.loadConfigError"));
      return updateMappingConfiguration(id, {
        name: payload.name,
        direction: payload.direction,
        conflict_mode: payload.conflict_mode,
        ...(payload.entity_mappings !== original.entity_mappings && { entity_mappings: payload.entity_mappings }),
        ...(payload.selection_numbers_exact !== false && payload.selection !== undefined && payload.selection !== original.selection
          && { selection: payload.selection }),
      }, original);
    },
  });

  // ── Draft mutation helpers ────────────────────────────────

  const updateFieldMapping = useCallback(
    (entityId: string, fieldId: string, patch: Partial<FieldMapping>) => {
      changeDraft((prev) => {
        const base = prev ?? configQuery.data ?? null;
        if (!base) return prev;
        return {
          ...base,
          entity_mappings: base.entity_mappings.map((em) =>
            em.id === entityId
              ? {
                  ...em,
                  field_mappings: em.field_mappings.map((fm) =>
                    fm.id === fieldId ? { ...fm, ...patch } : fm,
                  ),
                }
              : em,
          ),
        };
      });
    },
    [changeDraft, configQuery.data],
  );

  const updateEntityMapping = useCallback(
    (entityId: string, patch: Partial<EntityMapping>) => {
      changeDraft((prev) => {
        const base = prev ?? configQuery.data ?? null;
        if (!base) return prev;
        return {
          ...base,
          entity_mappings: base.entity_mappings.map((em) =>
            em.id === entityId ? { ...em, ...patch } : em,
          ),
        };
      });
    },
    [changeDraft, configQuery.data],
  );

  const updateResourceSelection = useCallback(
    (resource: string, value: components["schemas"]["ObjectSelection"]) => {
      changeDraft((prev) => {
        const base = prev ?? configQuery.data;
        if (!base) return prev;
        return {
          ...base,
          selection: { ...base.selection, filters: { ...base.selection?.filters, [resource]: value } },
        };
      });
    },
    [changeDraft, configQuery.data],
  );

  const addEntityMapping = useCallback((em: EntityMapping) => {
    if (saveInFlight.current) return false;
    const base = draftForId ?? configQuery.data ?? makeDraftConfiguration(
      defaultProviderId,
      t("sync.mapping.defaultConfigName", "New mapping configuration"),
    );
    if (base.entity_mappings.some((existing) => existing.source_entity === em.source_entity)) {
      notify("warning",
        t("sync.mapping.entityAlreadyExists", "Entity {{entity}} is already mapped.", {
          entity: em.source_entity,
        }),
      );
      return false;
    }
    if (!changeDraft({
      ...base,
      entity_mappings: [...base.entity_mappings, em],
    })) return false;
    setSelectedField(null);
    setSelectedEntityId(em.id);
    return true;
  }, [changeDraft, configQuery.data, defaultProviderId, draftForId, t, setSelectedField, setSelectedEntityId]);

  const selectField = useCallback((field: SelectedField) => {
    setSelectedEntityId(null);
    setSelectedField(field);
  }, [setSelectedEntityId, setSelectedField]);

  const selectEntity = useCallback((entityId: string) => {
    setSelectedField(null);
    setSelectedEntityId(entityId);
  }, [setSelectedEntityId, setSelectedField]);

  const addFieldMapping = useCallback(
    (entityId: string, field: FieldMapping) => {
      if (saveInFlight.current) return false;
      const base = draftForId ?? configQuery.data ?? null;
      if (!base) return false;

      const entity = base.entity_mappings.find((em) => em.id === entityId);
      if (!entity) return false;

      const duplicate = entity.field_mappings.some(
        (fm) =>
          fm.source_field.trim().toLowerCase() === field.source_field.trim().toLowerCase() ||
          fm.target_field.trim().toLowerCase() === field.target_field.trim().toLowerCase(),
      );
      if (duplicate) {
        notify("warning",
          t("sync.mapping.fieldAlreadyExists", "This source or target field is already mapped."),
        );
        return false;
      }

      if (!changeDraft({
        ...base,
        entity_mappings: base.entity_mappings.map((em) =>
          em.id === entityId
            ? { ...em, field_mappings: [...em.field_mappings, field] }
            : em,
        ),
      })) return false;
      setSelectedEntityId(null);
      setSelectedField({ entityId, fieldId: field.id });
      setActiveTab("expression");
      notify("success",
        t("sync.mapping.fieldAdded", "Field {{field}} added.", {
          field: field.source_field,
        }),
      );
      return true;
    },
    [changeDraft, configQuery.data, draftForId, t, setSelectedEntityId, setSelectedField, setActiveTab],
  );

  // ── Loading ───────────────────────────────────────────────

  if (mode !== "create" && configQuery.isLoading) {
    return (
      <EntityEditorPage scope="routed"
        title={t("sync.mapping.editorTitle", "Mapping Editor")}
        onBack={returnFromEditor}
        backLabel={t("sync.mapping.backToList", "Back to list")}
        footer={null}
      >
        <PageState kind="loading" title={t("loading")} />
      </EntityEditorPage>
    );
  }

  // ── Error ─────────────────────────────────────────────────

  const missingConfig = mode !== "create" && (
    (configQuery.error instanceof ApiError && configQuery.error.status === 404) ||
    (configQuery.isSuccess && !config)
  );
  if (mode !== "create" && (configQuery.isError || missingConfig)) {
    return (
      <EntityEditorPage scope="routed"
        title={t("sync.mapping.editorTitle", "Mapping Editor")}
        onBack={returnFromEditor}
        backLabel={t("sync.mapping.backToList", "Back to list")}
        footer={null}
      >
        <PageState kind="error"
          title={missingConfig ? t("notFound.title") : t("sync.mapping.loadConfigError", "Failed to load configuration.")}
          action={<Button variant="outline" onClick={() => configQuery.refetch()}>{t("tryAgain", "Try again")}</Button>} />
      </EntityEditorPage>
    );
  }

  const editingLocked = isReadonly || saveMutation.isPending;
  const currentConfig = config ?? configQuery.data ?? null;
  const original = draftSource ?? configQuery.data;
  const currentCatalogue = sourceCatalogueCurrent ? catalogue : null;
  const predicatesAllowed = predicateEditsAllowed(original?.selection, currentConfig?.selection, currentCatalogue);
  const refreshCatalogue = () => { void sourceCatalogueQuery.refetch(); };
  const selectionPrecisionUnavailable = currentConfig?.selection_numbers_exact === false;
  const savedSelectionCurrent = configQuery.isSuccess && !configQuery.isFetching
    && configQuery.data?.id === id && original?.id === id && currentConfig?.selection === original?.selection;
  const selectionProblems = currentConfig ? [
    ...(currentConfig.direction !== "pull" ? [t("sync.mapping.selection.requiresPull")] : []),
    ...(currentConfig.target.kind !== "local_inventory" ? [t("sync.mapping.selection.requiresLocal")] : []),
    ...(currentConfig.conflict_mode !== "source_wins" ? [t("sync.mapping.selection.requiresSource")] : []),
    ...(currentConfig.absence_policy !== "retain_and_report" ? [t(
      currentConfig.absence_policy === "delete_source_owned"
        ? "sync.mapping.selection.requiresRetain"
        : "sync.mapping.selection.unknownPolicy",
    )] : []),
  ] : [];
  const dirty = !isReadonly && (selectionInputPending || (!!draftForId && JSON.stringify(draftForId) !== JSON.stringify(
    mode === "create" ? initialDraft : configQuery.data,
  )));
  const savedConfig = configQuery.isSuccess && configQuery.fetchStatus === "idle" ? configQuery.data : undefined;
  // A newer draft takes over editing, but not preview of the still-active version.
  const previewVersion =
    mode !== "create" && canonicalId && savedConfig?.id === canonicalId &&
    typeof savedConfig.is_latest === "boolean" && savedConfig.selection != null &&
    isRunnableMappingConfiguration(savedConfig) && can("EXECUTE", "INVENTORY", "entry")
      ? savedConfig
      : undefined;
  const selectedEntityMapping = currentConfig?.entity_mappings.find(
    (em) => em.id === selectedField?.entityId,
  );
  const selectedEntityOnly = selectedEntityId
    ? currentConfig?.entity_mappings.find((em) => em.id === selectedEntityId) ?? null
    : null;
  const selectedResource = (selectedEntityOnly ?? selectedEntityMapping)?.source_entity;
  const selectedFieldMapping = selectedEntityMapping?.field_mappings.find(
    (fm) => fm.id === selectedField?.fieldId,
  );
  const entityCount = currentConfig?.entity_mappings.length ?? 0;
  const fieldCount =
    currentConfig?.entity_mappings.reduce(
      (sum, entity) => sum + entity.field_mappings.length,
      0,
    ) ?? 0;
  const sourceProviderType = mode === "create"
    ? providers.find((provider) => provider.id === currentConfig?.provider_id)?.providerId
    : sourceProviderQuery.isSuccess ? sourceProviderQuery.data?.providerId : undefined;
  const currentTarget = currentConfig?.target;
  const targetProviderType = mode === "create"
    ? currentTarget?.kind === "provider"
      ? providers.find((provider) => provider.id === currentTarget.provider_id)?.providerId
      : undefined
    : targetProviderQuery.isSuccess ? targetProviderQuery.data?.providerId : undefined;
  const sourceWriteCapability = providerDirectionCapability(sourceProviderType);
  const directionRequiresWrite = (currentConfig?.direction ?? "pull") !== "pull";
  const directionUnsupported = directionRequiresWrite && sourceWriteCapability !== "write";
  const targetUnsupported = currentTarget?.kind === "provider"
    && providerDirectionCapability(targetProviderType) !== "write";
  const saveDisabled =
    saveMutation.isPending ||
    selectionInputPending ||
    !predicatesAllowed ||
    (selectionPrecisionUnavailable && !savedSelectionCurrent) ||
    (currentConfig?.selection != null && selectionProblems.length > 0) ||
    !currentConfig ||
    !currentConfig.name.trim() ||
    !currentConfig.provider_id ||
    directionUnsupported ||
    targetUnsupported ||
    hasLiteralTransformTypeMismatch(currentConfig.entity_mappings);

  const identityFields = [
    {
      label: t("sync.mapping.providerLabel"),
      value: currentConfig?.provider_id && <SyncSourceReference providerId={currentConfig.provider_id} />,
    },
    {
      label: t("sync.mapping.targetLabel"),
      value: currentConfig?.target.kind === "provider"
        ? <SyncSourceReference providerId={currentConfig.target.provider_id} copyLabel={t("sync.mapping.targetLabel")} />
        : t("sync.mapping.targetLocalInventory"),
    },
  ];
  const allDirectionOptions = [
    { value: "pull", label: t("sync.mapping.directionPull", "Pull") },
    { value: "push", label: t("sync.mapping.directionPush", "Push") },
    { value: "bidirectional", label: t("sync.mapping.directionBidirectional", "Bidirectional") },
  ] satisfies Array<{ value: MappingConfiguration["direction"]; label: string }>;
  const directionLabel = (value: MappingConfiguration["direction"]) =>
    allDirectionOptions.find((option) => option.value === value)?.label ?? value;
  const sourceCapabilityResolved = mode === "create"
    ? providersQuery.isFetched
    : !providerId || !isSyncId(providerId) || sourceProviderQuery.isFetched;
  // Keep an unsupported saved choice visible rather than silently rewriting it;
  // it stays disabled so the only offered correction is Pull.
  const allowedDirectionOptions = sourceWriteCapability === "write"
    ? allDirectionOptions
    : allDirectionOptions.filter((option) => option.value === "pull");
  const currentDirectionOption = allDirectionOptions.find(
    (option) => option.value === (currentConfig?.direction ?? "pull"),
  );
  const directionOptions = directionUnsupported && currentDirectionOption
    ? [...allowedDirectionOptions, { ...currentDirectionOption, disabled: true }]
    : allowedDirectionOptions;
  const directionUnsupportedReason = directionUnsupported && sourceCapabilityResolved
    ? t(sourceWriteCapability === "readOnly"
        ? "sync.mapping.directionReadOnly"
        : "sync.mapping.directionTypeUnavailable")
    : undefined;
  const conflictOptions = [
    { value: "source_wins", label: t("sync.mapping.conflictSourceWins", "Source") },
    { value: "target_wins", label: t("sync.mapping.conflictTargetWins", "Piping") },
    { value: "last_write_wins", label: t("sync.mapping.conflictNewest", "By modification time") },
    { value: "field_level", label: t("sync.mapping.conflictManual", "Decide manually") },
  ] satisfies Array<{ value: MappingConfiguration["conflict_mode"]; label: string }>;

  const updateDraft = (patch: Partial<MappingConfiguration>) => {
    changeDraft((prev) => {
      const base = prev ?? configQuery.data;
      if (!base) return prev;
      return { ...base, ...patch };
    });
  };

  const saveConfiguration = () => {
    if (saveInFlight.current || saveDisabled || isReadonly || !canWrite || !currentConfig) return;
    saveInFlight.current = true;
    invalidateAuthoring();
    setAddEntityOpen(false);
    // Per-call callbacks belong to this mounted observer, unlike mutation-level
    // callbacks that also run after the editor's route or actor has changed.
    saveMutation.mutate({ payload: currentConfig, original }, {
      onSuccess: (saved) => {
        qc.setQueryData(mappingConfigurationQueryKey(saved.id, scopeKey), saved);
        setDraftSource(null);
        setDraft(null);
        void qc.invalidateQueries({ queryKey: ["sync", "mapping-configurations"] });
        notify("success", t("sync.mapping.savedAsVersion", "Saved as v{{version}}", { version: saved.version }));
        void navigate(editorNavigation(saved.id));
      },
      onError: (err: ApiError) => {
        const conflict = (err.status === 409 ? err.details : null) as {
          latest_version?: number;
          latest_id?: string;
          saved_by?: string;
          saved_at?: string;
        } | null;
        if (conflict && typeof conflict.latest_version === "number") {
          setConflictData({
            newVersion: conflict.latest_version,
            newId: conflict.latest_id,
            savedBy: conflict.saved_by,
            savedAt: conflict.saved_at,
          });
          setConflictDialogOpen(true);
          return;
        }
        if (err instanceof Error && err.name === "MappingTransformPrecisionError") {
          notify("error", t("sync.mapping.transformPrecisionUnavailable"));
          return;
        }
        notify("error", t("sync.mapping.saveFailed", "Save failed"));
      },
      onSettled: () => { saveInFlight.current = false; },
    });
  };

  const inFlightRunHref = currentConfig
    ? syncInFlightRunHref(currentConfig.provider_id, currentConfig.in_flight_job_id, location)
    : null;

  const body = (
    <div className="flex min-w-0 flex-col gap-4">
      {/* Read-only banner */}
      {historical && currentConfig && (
        <SurfaceCard className="px-4 py-2 flex items-center gap-2 border-status-warning/30 bg-status-warning/5">
          <AlertTriangle className="h-3.5 w-3.5 text-status-warning shrink-0" />
          <span className="text-xs text-status-warning">
            {t(
              "sync.mapping.viewingArchived",
              { version: currentConfig.version },
            )}
          </span>
        </SurfaceCard>
      )}

      {/* In-flight jobs banner */}
      {currentConfig && currentConfig.in_flight_job_count > 0 && (
        <SurfaceCard className="px-4 py-2 flex items-center gap-2 border-status-info/20 bg-status-info/5">
          <Info className="h-3.5 w-3.5 text-status-info shrink-0" />
          <div className="text-xs text-muted-foreground">
            <span>{t("sync.mapping.inFlightJobs", {
              count: currentConfig.in_flight_job_count,
              version: currentConfig.version,
            })}</span>
            {!isReadonly && <>{" "}<span>{t("sync.mapping.inFlightSaveHint", {
              version: currentConfig.version,
            })}</span></>}
          </div>
          {inFlightRunHref && (
            <Button variant="link" asChild className="h-auto p-0 text-xs">
              <Link to={inFlightRunHref}>
                {t("sync.mapping.inFlightRunAction", "View run")}
              </Link>
            </Button>
          )}
        </SurfaceCard>
      )}

      {!isReadonly && <FormSection title={t("sync.mapping.stepConfig", "Configuration")}>
        {mode !== "create" && <div className="pb-4"><DefinitionGrid fields={identityFields} /></div>}
        <fieldset disabled={editingLocked} className="min-w-0">
          <FormGrid className="min-w-0 gap-3 @lg:grid-cols-2 @[52rem]:grid-cols-[2fr_1.3fr_1fr_1fr]">
          <FormField
            htmlFor="sync-mapping-config-name"
            label={t("sync.mapping.configNameLabel", "Configuration name")}
            required

          >
            <Input
              id="sync-mapping-config-name"
              className="h-9 text-sm"
              value={currentConfig?.name ?? ""}
              disabled={editingLocked}
              placeholder={t("sync.mapping.configNamePlaceholder")}
              onChange={(event) => updateDraft({ name: event.target.value })}
            />
          </FormField>
          {mode === "create" && <FormField
            htmlFor="sync-mapping-provider"
            label={t("sync.mapping.providerLabel", "Provider")}
            required

          >
            <SearchableSelect
              id="sync-mapping-provider"
              items={providers.map((provider) => ({
                id: provider.id,
                label: provider.name,
                searchText: provider.providerId,
              }))}
              value={currentConfig?.provider_id ?? ""}
              disabled={editingLocked || mode !== "create" || providersQuery.isLoading}
              onValueChange={(value) => updateDraft({ provider_id: value })}
              placeholder={t("sync.mapping.providerPlaceholder", "Choose provider")}
              searchPlaceholder={t("search")}
              isLoading={providersQuery.isLoading}
              triggerClassName="border-input/30"
              panelPlacement="overlay"
            />
          </FormField>}
          <FormSelect<MappingConfiguration["direction"]>
            id="sync-mapping-direction"
            label={t("sync.mapping.directionLabel", "Direction")}
            error={directionUnsupportedReason}

              value={currentConfig?.direction ?? "pull"}
              disabled={editingLocked}
              aria-invalid={directionUnsupportedReason ? true : undefined}
              onValueChange={(value) =>
                updateDraft({ direction: value })
              }
            triggerClassName="border-input/30"
            options={directionOptions}
          />
          <FormSelect<MappingConfiguration["conflict_mode"]>
            id="sync-mapping-conflict-mode"
            label={t("sync.mapping.conflictModeLabel", "Conflict mode")}

              value={currentConfig?.conflict_mode ?? "source_wins"}
              disabled={editingLocked}
              onValueChange={(value) =>
                updateDraft({ conflict_mode: value })
              }
            triggerClassName="border-input/30"
            options={conflictOptions}
          />
          {mode === "create" && <FormSelect
            id="sync-mapping-target"
            label={t("sync.mapping.targetLabel", "Target")}

            value={targetToSelectValue(currentConfig?.target ?? { kind: "local_inventory" })}
            disabled={editingLocked || mode !== "create"}
            onValueChange={(value) => updateDraft({ target: selectValueToTarget(value) })}
            triggerClassName="border-input/30"
            options={targetOptions}
          />}
          </FormGrid>
        </fieldset>
        {!currentConfig?.provider_id && (
          <div className="mt-2 flex items-center gap-2 rounded-md border border-status-warning/30 bg-status-warning/5 px-2 py-1.5 text-xs text-status-warning">
            <AlertTriangle className="h-3.5 w-3.5" />
            {t("sync.mapping.providerRequiredHint", "Choose a provider before saving this configuration.")}
          </div>
        )}
      </FormSection>}

      {selectionProblems.length > 0 && <div role="status" className="text-sm text-status-warning">
        <p>{t("sync.mapping.selection.unavailable")}</p>
        <ul className="list-disc pl-5">{selectionProblems.map((reason) => <li key={reason}>{reason}</li>)}</ul>
        {currentConfig?.selection != null && <p>{t("sync.mapping.selection.saveBlocked")}</p>}
      </div>}
      {selectionPrecisionUnavailable && <p role="status" className="text-sm text-status-warning">{t("sync.mapping.selection.precisionUnavailable")}</p>}
      {targetUnsupported && !isReadonly && <p role="alert" className="text-sm text-status-warning">{t("sync.mapping.targetWriteUnsupported")}</p>}
      {!predicatesAllowed && <div className="space-y-1">
        <p role="status" className="text-sm text-status-warning">{t("sync.mapping.selection.changedConditionUnavailable")}</p>
        <Button type="button" variant="outline" size="sm" disabled={sourceCatalogueQuery.isFetching} onClick={refreshCatalogue}>{t("sync.mapping.selection.refreshCatalogue")}</Button>
      </div>}

      {previewVersion && !saveMutation.isPending && (dirty
        ? <p role="status" className="text-sm text-muted-foreground">{t(
            "sync.mapping.boundPreview.saveFirst",
            "Save or discard your changes to preview bound VMs for a saved version.",
          )}</p>
        : <>
            <BoundSelectionPreview key={previewVersion.id} mappingId={previewVersion.id} />
            {can("READ", "INVENTORY", "entry") && can("CREATE", "INVENTORY", "entry") &&
              <ProspectiveQemuPreview config={previewVersion} />}
          </>)}

      <FormSection title={t("sync.mapping.stepFields", "Fields")} description={`${t("sync.mapping.entityCount", "{{count}} entities", { count: entityCount })} · ${t("sync.mapping.fieldCount", "{{count}} fields", { count: fieldCount })}`}>
      <div aria-live="polite">
        {createNotices.map(({ id, text }) => (
          <p key={id} className="mb-3 flex items-start gap-2 text-sm text-foreground">
            <AlertTriangle aria-hidden="true" className="mt-0.5 size-4 shrink-0 text-status-warning" />
            <span className="min-w-0 [overflow-wrap:anywhere]">{text}</span>
          </p>
        ))}
      </div>
      {entityCount === 0 ? (
        <div className="flex flex-wrap items-center gap-3">
          <p className="text-sm text-muted-foreground">{t("sync.mapping.noEntitiesYet")}</p>
          {!editingLocked && (
            <Button type="button" variant="outline" size="sm" aria-haspopup="dialog" onClick={openAddEntity}>
              <Plus className="size-4" />
              {t("sync.mapping.addEntity")}
            </Button>
          )}
        </div>
      ) : (
      <div className="flex min-h-[32rem] flex-col gap-4 md:flex-row">
        {/* The field tree is a bounded workbench surface, not the page scroll owner. */}
        <aside className="flex w-full shrink-0 flex-col md:max-h-[40rem] md:w-[280px] md:border-r md:border-border">
          <FieldTreeRail
            entityMappings={currentConfig?.entity_mappings ?? []}
            selectedField={selectedField}
            selectedEntityId={selectedEntityId}
            onSelectField={selectField}
            onSelectEntity={selectEntity}
            onAddEntity={openAddEntity}
            onAddField={selectEntity}
            readonly={editingLocked}
          />
        </aside>

        <section ref={fieldEditor} tabIndex={-1} className="flex min-h-[28rem] min-w-0 flex-1 flex-col">
          {currentConfig && selectedResource && <ResourceSelection
              key={`${authoringGeneration}:${selectedResource}`}
              resource={selectedResource}
              value={currentConfig.selection?.filters?.[selectedResource]}
              readonly={editingLocked || selectionProblems.length > 0 || selectionPrecisionUnavailable}
              numericValuesExact={!selectionPrecisionUnavailable}
              fields={predicateFields(currentCatalogue, selectedResource)}
              catalogueFetching={sourceCatalogueQuery.isFetching}
              onRefreshCatalogue={predicatesAllowed ? refreshCatalogue : undefined}
              onPendingChange={setSelectionInputPending}
              onChange={(value) => updateResourceSelection(selectedResource, value)}
            />}
          {currentConfig && selectedField && selectedEntityMapping && selectedFieldMapping ? (
            <Tabs
              value={activeTab}
              onValueChange={(v) =>
                setActiveTab(v as "expression" | "preview" | "settings")
              }
              className="flex min-w-0 flex-col"
            >
              {/* Sticky tab strip */}
              <div className="shrink-0 sticky top-0 z-10 bg-card">
                <SectionTabs
                  aria-label={t("sync.mapping.editorTitle", "Mapping Editor")}
                  items={[
                    { value: "expression", label: t("sync.mapping.tabExpression", "Expression") },
                    { value: "preview", label: t("sync.mapping.tabPreview", "Preview") },
                    { value: "settings", label: t("sync.mapping.tabSettings", "Settings") },
                  ] satisfies Array<{ value: typeof activeTab; label: string }>}
                />
              </div>

              <div className="min-w-0">
                <TabsContent value="expression" className="mt-0 p-[min(1rem,16px)]">
                  <ExpressionBuilder
                    entityMapping={selectedEntityMapping}
                    fieldMapping={selectedFieldMapping}
                    readonly={editingLocked}
                    onUpdate={(patch) =>
                      updateFieldMapping(
                        selectedField.entityId,
                        selectedField.fieldId,
                        patch,
                      )
                    }
                  />
                </TabsContent>

                <TabsContent value="preview" className="mt-0 p-[min(1rem,16px)]">
                  <PreviewDiff
                    config={currentConfig}
                    entityMapping={selectedEntityMapping}
                    fieldMapping={selectedFieldMapping}
                  />
                </TabsContent>

                <TabsContent value="settings" className="mt-0 p-[min(1rem,16px)]">
                  <SettingsTab
                    entityMapping={selectedEntityMapping}
                    readonly={editingLocked}
                    onUpdateEntity={(patch) =>
                      updateEntityMapping(selectedField.entityId, patch)
                    }
                  />
                </TabsContent>
              </div>
            </Tabs>
          ) : (
            <div className="flex-1 flex w-full items-center justify-center">
              {isReadonly ? (
                <p className="text-sm text-muted-foreground">{t(
                  selectedEntityOnly?.field_mappings.length === 0 ? "sync.mapping.noFieldsYet" : "sync.mapping.inspectFieldHint",
                )}</p>
              ) : selectedEntityOnly ? (
                <EntityFieldStart
                  entityMapping={selectedEntityOnly}
                  fieldCount={selectedEntityOnly.field_mappings.length}
                  readonly={editingLocked}
                  sourceFieldSuggestions={sourceFieldSuggestions}
                  targetFieldSuggestions={targetFieldSuggestions}
                  sourceFieldFacts={sourceFieldFacts}
                  permittedSourceRoots={permittedSourceRoots}
                  sourceCapabilityCurrent={sourceCatalogueCurrent}
                  targetMetadataKnown={targetMetadataKnown}
                  onAddAnotherEntity={openAddEntity}
                  onAddField={(sourceField, targetField) =>
                    addFieldMapping(
                      selectedEntityOnly.id,
                      makeFieldMapping(sourceField, targetField),
                    )
                  }
                />
              ) : (
                <p className="text-sm text-muted-foreground">{t("sync.mapping.selectFieldToBegin")}</p>
              )}
            </div>
          )}
        </section>
      </div>)}

      </FormSection>
      {/* Add entity dialog */}
      {/* Keyed by provider: switching provider remounts the dialog instead of
          leaving the previous provider's catalogue selection on screen. */}
      <AddEntityDialog
        key={currentConfig?.provider_id ?? "no-provider"}
        open={addEntityOpen && !editingLocked}
        onOpenChange={setAddEntityOpen}
        onCloseAutoFocus={addFocus.onCloseAutoFocus}
        providerId={currentConfig?.provider_id ?? ""}
        target={currentConfig?.target ?? { kind: "local_inventory" }}
        direction={currentConfig?.direction ?? "pull"}
        onAdded={addEntityMapping}
      />

      {/* Version conflict dialog */}
      {conflictData && (
        <ConflictDialog
          open={conflictDialogOpen}
          onOpenChange={setConflictDialogOpen}
          newVersion={conflictData.newVersion}
          savedBy={conflictData.savedBy}
          savedAt={conflictData.savedAt}
          newId={conflictData.newId}
          onContinueEditing={() => {
            setConflictDialogOpen(false);
          }}
        />
      )}
    </div>
  );

  if (isReadonly && currentConfig) {
    return (
      <EntityDetail
        icon={Layers}
        title={`${currentConfig.name} v${currentConfig.version}`}
        backHref={listOriginHref}
        backLabel={t("sync.mapping.backToList", "Back to list")}
        fields={[
          ...identityFields,
          { label: t("sync.mapping.directionLabel", "Direction"), value: directionLabel(currentConfig.direction) },
          { label: t("sync.mapping.conflictModeLabel", "Conflict mode"), value: conflictOptions.find(option => option.value === currentConfig.conflict_mode)?.label },
        ]}
        actions={[{
          key: "edit",
          label: t("edit"),
          href: `${syncMappingHref(currentConfig.id, "edit")}${location.search}${location.hash}`,
          allowed: canWrite && !historical,
        }]}
      >
        <div className="pt-6">{body}</div>
      </EntityDetail>
    );
  }

  return (
    <EntityEditorPage scope="routed"
      title={mode === "create" ? t("sync.mapping.newConfig", "New Configuration") : currentConfig ? `${currentConfig.name} v${currentConfig.version}` : t("sync.mapping.newConfig", "New Configuration")}
      onBack={() => {
        invalidateAuthoring();
        setAddEntityOpen(false);
        setDraftSource(null);
        setDraft(initialDraft);
        returnFromEditor();
      }}
      backLabel={t("sync.mapping.backToList", "Back to list")}
      onSave={!isReadonly && canWrite ? saveConfiguration : undefined}
      saveDisabled={saveDisabled}
      saving={saveMutation.isPending}
      saveLabel={mode === "create" ? t("save", "Save") : t("sync.mapping.saveAsVersion", "Save as v{{version}}", { version: (currentConfig?.version ?? 0) + 1 })}
      cancelLabel={t("cancel")}
      dirty={dirty}
      dirtyMessage={t("editor.unsavedChanges")}
      bodyClassName="flex flex-col gap-4"
    >
      {body}
    </EntityEditorPage>
  );
};


// ── Empty entity / quick field creation ──────────────────────────────────────

interface EntityFieldStartProps {
  entityMapping: EntityMapping;
  fieldCount: number;
  readonly: boolean;
  /** Field names the provider declares for this source entity. */
  sourceFieldSuggestions: string[];
  /** Field names of the native target model. Never a source suggestion. */
  targetFieldSuggestions: string[];
  /** Declared source field metadata, keyed by field name. */
  sourceFieldFacts: Map<string, SourceCatalogueField>;
  /** Field roots the server granted for this resource and direction. */
  permittedSourceRoots: string[];
  /** Whether the effective capability is current (not pending and not a failed refetch). */
  sourceCapabilityCurrent: boolean;
  /** Whether the native catalogue declares the current target model. */
  targetMetadataKnown: boolean;
  onAddAnotherEntity: () => void;
  onAddField: (sourceField: string, targetField: string) => boolean;
}

const EntityFieldStart = ({
  entityMapping,
  fieldCount,
  readonly,
  sourceFieldSuggestions,
  targetFieldSuggestions,
  sourceFieldFacts,
  permittedSourceRoots,
  sourceCapabilityCurrent,
  targetMetadataKnown,
  onAddAnotherEntity,
  onAddField,
}: EntityFieldStartProps) => {
  const { t } = useTranslation();
  const [sourceField, setSourceField] = useState("");
  const [targetField, setTargetField] = useState("");

  const normalizedSource = sourceField.trim();
  // The target path is never derived from the source path: the native catalogue
  // owns which target fields exist, so the user picks one explicitly.
  const normalizedTarget = targetField.trim();
  // A typed nested path is described by the declaration of its root.
  const sourceRoot = sourceFieldRoot(normalizedSource);
  const selectedFieldFacts =
    sourceFieldFacts.get(normalizedSource) ?? sourceFieldFacts.get(sourceRoot);
  // Authoring is gated by the server's effective field grant, not by the field
  // merely being declared in the metadata; a retained cache after a failed
  // refetch is not a grant either.
  const sourceFieldPermitted =
    sourceCapabilityCurrent && permittedSourceRoots.includes(sourceRoot);
  const canAdd =
    normalizedSource.length > 0 &&
    normalizedTarget.length > 0 &&
    sourceFieldPermitted &&
    targetMetadataKnown &&
    !readonly;

  const submit = () => {
    if (!canAdd) return;
    if (onAddField(normalizedSource, normalizedTarget)) {
      setSourceField("");
      setTargetField("");
    }
  };

  return (
    <div className="mx-auto w-full max-w-2xl space-y-4">
      <div className="flex items-start gap-3">
        <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg bg-primary/10">
          <Layers className="h-5 w-5 text-primary" />
        </div>
        <div className="min-w-0 flex-1">
          <h3 className="text-sm font-semibold text-foreground">
            {t("sync.mapping.addFieldsForEntity", "Add fields for {{entity}}", {
              entity: entityMapping.source_entity,
            })}
          </h3>
          <p className="mt-1 text-xs text-muted-foreground text-balance">
            {fieldCount === 0
              ? t(
                  "sync.mapping.addFirstFieldHint",
                  "Add the first source field and choose where it should be written in Piping.",
                )
              : t(
                  "sync.mapping.addMoreFieldsHint",
                  "Add another field, or select an existing field on the left to tune its transform.",
                )}
          </p>
        </div>
      </div>

      <div className="rounded-lg border border-border bg-background p-3">
        <div className="grid gap-3 md:grid-cols-[1fr_1fr_auto] md:items-end">
          <FormField
            htmlFor="sync-mapping-source-field"
            label={t("sync.mapping.sourceFieldLabel", "Source field")}
            required

          >
            <Input
              id="sync-mapping-source-field"
              className="h-9 font-mono text-sm"
              value={sourceField}
              disabled={readonly}
              list="sync-mapping-source-field-suggestions"
              placeholder={t("sync.mapping.sourceFieldPlaceholder", "name or site.name")}
              onChange={(event) => setSourceField(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  submit();
                }
              }}
            />
          </FormField>
          <FormField
            htmlFor="sync-mapping-target-field"
            label={t("sync.mapping.targetFieldPathLabel", "Target field")}
            required

          >
            <Input
              id="sync-mapping-target-field"
              className="h-9 font-mono text-sm"
              value={targetField}
              disabled={readonly}
              list="sync-mapping-target-field-suggestions"
              placeholder={t("sync.mapping.targetFieldPathPlaceholder", "name")}
              onChange={(event) => setTargetField(event.target.value)}
              onKeyDown={(event) => {
                if (event.key === "Enter") {
                  event.preventDefault();
                  submit();
                }
              }}
            />
          </FormField>
          <Button
            size="sm"
            className="h-9 gap-1.5 text-sm"
            disabled={!canAdd}
            onClick={submit}
          >
            <Plus className="h-3.5 w-3.5" />
            {t("sync.mapping.addField", "Add field")}
          </Button>
        </div>
        {!sourceCapabilityCurrent && (
          <p className="mt-2 text-xs text-status-warning">
            {t(
              "sync.mapping.sourceCapabilityUnavailable",
              "The effective source capability is not current, so new fields cannot be added. Retry once the provider answers.",
            )}
          </p>
        )}
        {sourceCapabilityCurrent && normalizedSource && !sourceFieldPermitted && (
          <p className="mt-2 text-xs text-status-warning">
            {t(
              "sync.mapping.sourceFieldNotPermitted",
              "The current capability does not permit the field {{field}}.",
              { field: sourceRoot },
            )}
          </p>
        )}
        {!targetMetadataKnown && (
          <p className="mt-2 text-xs text-status-warning">
            {t(
              "sync.mapping.targetMetadataUnknown",
              "Field information for this target model is unavailable in the native catalogue.",
            )}
          </p>
        )}
        {selectedFieldFacts && (
          <p className="mt-2 text-xs text-muted-foreground">
            {t("sync.mapping.sourceFieldFactsLabel", "Source field")}{": "}
            {describeSourceValue(selectedFieldFacts.value)}
            {selectedFieldFacts.required && ` · ${t("sync.mapping.fieldRequired", "required")}`}
            {selectedFieldFacts.nullable && ` · ${t("sync.mapping.fieldNullable", "nullable")}`}
            {selectedFieldFacts.readOnly && ` · ${t("sync.mapping.fieldReadOnly", "read-only")}`}
            {selectedFieldFacts.unit && ` · ${t("sync.mapping.fieldUnit", "unit: {{unit}}", { unit: selectedFieldFacts.unit })}`}
          </p>
        )}
        <p className="mt-2 text-xs text-muted-foreground">
          {t(
            "sync.mapping.fieldQuickHint",
            "Tip: use dotted paths for nested data, for example site.name or primary_ip.address.",
          )}
        </p>
        <datalist id="sync-mapping-source-field-suggestions">
          {sourceFieldSuggestions.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
        <datalist id="sync-mapping-target-field-suggestions">
          {targetFieldSuggestions.map((name) => (
            <option key={name} value={name} />
          ))}
        </datalist>
      </div>

      {!readonly && (
        <Button
          size="sm"
          variant="outline"
          className="h-9 gap-1.5 text-sm"
          onClick={onAddAnotherEntity}
        >
          <Plus className="h-3.5 w-3.5" />
          {t("sync.mapping.addAnotherEntity", "Add another entity")}
        </Button>
      )}
    </div>
  );
};

// ── Settings tab ──────────────────────────────────────────────────────────────

interface SettingsTabProps {
  entityMapping: EntityMapping;
  readonly: boolean;
  onUpdateEntity: (patch: Partial<EntityMapping>) => void;
}

const SettingsTab = ({ entityMapping, readonly, onUpdateEntity }: SettingsTabProps) => {
  const { t } = useTranslation();

  return <SwitchRow
    label={t("sync.mapping.entityEnabled")}
    description={t("sync.mapping.entityEnabledHint", { entity: entityMapping.source_entity })}
    checked={entityMapping.enabled}
    disabled={readonly}
    onCheckedChange={(checked) => onUpdateEntity({ enabled: checked })}
  />;
};

export default SyncMappingEditor;
