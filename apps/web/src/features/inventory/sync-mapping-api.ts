import { apiClient, noReplayFetch, unwrap } from "@/shared/api/client";
import { isUuid } from "@/shared/lib/ids";
import type { components } from "@/shared/api/schema.gen";
import type {
  MappingConfiguration,
  MappingTarget,
  EntityMapping,
  FieldMapping,
  OperatorName,
  InvertibilityHint,
  Transform,
} from "@/shared/api/types";

/**
 * A saved transform contains a number this engine cannot reproduce exactly, so
 * sending the untouched mapping would round it. The caller must block that one
 * action and explain it; it is not a generic validation failure.
 */
export class MappingTransformPrecisionError extends Error {
  constructor() {
    super("A saved transform number cannot be represented exactly by this engine");
    this.name = "MappingTransformPrecisionError";
  }
}

const sameJson = (left: unknown, right: unknown) => JSON.stringify(left) === JSON.stringify(right);

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value)
  && !(JSON as NativeJSON).isRawJSON?.(value);

/**
 * Three-way merge of one transform: an unchanged subtree keeps its exact wire
 * numbers, a changed subtree keeps the author's value, and an unchanged numeric
 * subtree without a lossless projection blocks instead of being rounded.
 */
function mergeTransform(
  next: unknown,
  lossy: unknown,
  exact: unknown,
  exactAvailable: boolean,
): unknown {
  if (sameJson(next, lossy)) {
    if (exactAvailable && exact !== undefined) return exact;
    if (containsNumber(lossy)) throw new MappingTransformPrecisionError();
    return next;
  }
  if (Array.isArray(next) && Array.isArray(lossy) && next.length === lossy.length) {
    const exactArray = Array.isArray(exact) ? exact : undefined;
    return next.map((item, index) =>
      mergeTransform(item, lossy[index], exactArray?.[index], exactAvailable));
  }
  if (!isPlainObject(next) || !isPlainObject(lossy)) return next;
  const exactObject = isPlainObject(exact) ? exact : undefined;
  const merged: Record<string, unknown> = { ...next };
  for (const key of new Set([...Object.keys(next), ...Object.keys(lossy)])) {
    const nextValue = next[key];
    const lossyValue = lossy[key];
    if (sameJson(nextValue, lossyValue)) {
      if (exactAvailable && exactObject && key in exactObject) {
        merged[key] = exactObject[key];
      } else if (!exactAvailable && containsNumber(lossyValue)) {
        throw new MappingTransformPrecisionError();
      }
      continue;
    }
    if ((Array.isArray(nextValue) && Array.isArray(lossyValue))
      || (isPlainObject(nextValue) && isPlainObject(lossyValue))) {
      merged[key] = mergeTransform(nextValue, lossyValue, exactObject?.[key], exactAvailable);
    }
  }
  return merged;
}

/**
 * Send untouched transforms with their exact wire numbers.
 *
 * The editor form works on ordinary JS numbers; a saved literal such as
 * `9007199254740991.1` would be rounded if the whole mapping array were sent
 * after an unrelated field change. An unchanged transform therefore keeps the
 * lossless projection read from the wire. An explicitly edited transform is the
 * author's new value. Without lossless JSON, sending an untouched numeric
 * transform is blocked instead of rounded.
 */
export function preserveExactEntityMappings(
  next: EntityMapping[],
  original?: MappingConfiguration | null,
): EntityMapping[] {
  if (!original) return next;
  return next.map((entity) => {
    const lossy = original.entity_mappings.find((candidate) => candidate.id === entity.id);
    if (!lossy) return entity;
    const fieldMappings = entity.field_mappings.map((field) => {
      const lossyField = lossy.field_mappings.find((candidate) => candidate.id === field.id);
      if (!lossyField) return field;
      const exactField = original.entity_transform_exact?.[field.id];
      const exactAvailable = original.entity_mappings_numbers_exact === true;
      return {
        ...field,
        forward_transform: mergeTransform(
          field.forward_transform, lossyField.forward_transform, exactField?.forward, exactAvailable,
        ) as FieldMapping["forward_transform"],
        reverse_transform: mergeTransform(
          field.reverse_transform, lossyField.reverse_transform, exactField?.reverse, exactAvailable,
        ) as FieldMapping["reverse_transform"],
      };
    });
    return { ...entity, field_mappings: fieldMappings };
  });
}

type BackendMappingConfiguration =
  components["schemas"]["SyncMappingConfigurationResponse"];
type BackendOperatorMeta = components["schemas"]["SyncOperatorResponse"];
type BackendPreviewRequest = components["schemas"]["PreviewMappingRequest"];
type BackendSuggestReverseRequest = components["schemas"]["SuggestReverseRequest"];

type NativeJSON = typeof JSON & {
  rawJSON?: (text: string) => unknown;
  isRawJSON?: (value: unknown) => boolean;
};
type ParseWithSource = (text: string, reviver: (key: string, value: unknown, context?: { source?: string }) => unknown) => unknown;

/**
 * Whether a literal's JSON value matches its declared editor type. The editor
 * form is the only author of `value_type`; the wire type must not disagree with
 * the stored value.
 */
export function literalValueMatchesType(value: unknown, valueType: unknown): boolean {
  switch (valueType) {
    case "null":
      return value === null;
    case "boolean":
      return typeof value === "boolean";
    case "number":
      return typeof value === "number" && Number.isFinite(value);
    case "string":
      return typeof value === "string";
    default:
      // A legacy literal without a declared type is not a mismatch this owner
      // can judge; the server stores its value as-is.
      return true;
  }
}

/**
 * True when any literal transform in the draft declares a JSON type its value
 * does not have. The editor must keep Save unavailable for such a draft.
 */
export function hasLiteralTransformTypeMismatch(mappings: EntityMapping[]): boolean {
  return mappings.some((entity) =>
    entity.field_mappings.some((field) =>
      [field.forward_transform, field.reverse_transform].some((transform) => {
        if (!transform || typeof transform !== "object" || Array.isArray(transform)) return false;
        const candidate = transform as { operator?: unknown; args?: unknown };
        if (candidate.operator !== "literal" || !candidate.args || typeof candidate.args !== "object") return false;
        const args = candidate.args as Record<string, unknown>;
        return "value_type" in args && !literalValueMatchesType(args.value, args.value_type);
      })));
}

export function selectionScalarText(value: unknown): string | undefined {
  if (value === null || typeof value === "number" || typeof value === "string" || typeof value === "boolean") {
    return String(value);
  }
  return (JSON as NativeJSON).isRawJSON?.(value) ? JSON.stringify(value) : undefined;
}

function containsNumber(value: unknown): boolean {
  if (typeof value === "number") return true;
  return value !== null && typeof value === "object" && Object.values(value).some(containsNumber);
}

function decodeMappingResponse(text: string): MappingConfiguration {
  const raw = JSON.parse(text) as BackendMappingConfiguration;
  const selectionHasNumbers = raw.selection != null && containsNumber(raw.selection);
  const mappingsHaveNumbers = Array.isArray(raw.entity_mappings) && containsNumber(raw.entity_mappings);
  if (!selectionHasNumbers && !mappingsHaveNumbers) return toMappingConfiguration(raw, true);
  const native = JSON as NativeJSON;
  if (typeof native.rawJSON !== "function") return toMappingConfiguration(raw, !selectionHasNumbers);
  let exact = true;
  const lossless = (JSON.parse as ParseWithSource)(text, (_key, value, context) => {
    if (typeof value !== "number") return value;
    if (context?.source === undefined) { exact = false; return value; }
    return native.rawJSON!(context.source);
  }) as BackendMappingConfiguration;
  if (!exact) return toMappingConfiguration(raw, !selectionHasNumbers);
  const exactTransforms: Record<string, { forward?: unknown; reverse?: unknown }> = {};
  for (const entity of (raw.entity_mappings ?? []) as unknown as EntityMapping[]) {
    for (const field of entity.field_mappings ?? []) {
      if (containsNumber(field.forward_transform) || containsNumber(field.reverse_transform)) {
        const exactField = (lossless.entity_mappings as unknown as EntityMapping[])
          .flatMap((candidate) => candidate.field_mappings)
          .find((candidate) => candidate.id === field.id);
        if (exactField) {
          exactTransforms[field.id] = {
            forward: exactField.forward_transform,
            reverse: exactField.reverse_transform,
          };
        }
      }
    }
  }
  return toMappingConfiguration(
    { ...raw, selection: lossless.selection },
    true,
    Object.keys(exactTransforms).length > 0 ? exactTransforms : undefined,
  );
}

function toMappingConfiguration(
  raw: BackendMappingConfiguration,
  selectionNumbersExact = !containsNumber(raw.selection),
  entityTransformExact?: Record<string, { forward?: unknown; reverse?: unknown }>,
): MappingConfiguration {
  return {
    id: raw.id,
    logical_id: raw.logical_id,
    name: raw.name,
    version: raw.version,
    is_latest: raw.is_latest,
    provider_id: raw.provider_id,
    target: raw.target,
    status: raw.status as MappingConfiguration["status"],
    direction: raw.direction as MappingConfiguration["direction"],
    conflict_mode: raw.conflict_mode as MappingConfiguration["conflict_mode"],
    absence_policy: raw.absence_policy,
    selection: raw.selection,
    selection_numbers_exact: selectionNumbersExact,
    retired_at: raw.retired_at ?? undefined,
    // Backend serializes entity_mappings as a free-form object; utoipa emits it
    // as `Record<string, never>[]` (no pinned shape), so narrowing to the real
    // EntityMapping[] needs a structural cast. Fixable only by backend schema work.
    entity_mappings: raw.entity_mappings as unknown as EntityMapping[],
    ...(entityTransformExact ? { entity_transform_exact: entityTransformExact } : {}),
    entity_mappings_numbers_exact: entityTransformExact !== undefined || !containsNumber(raw.entity_mappings ?? {}),
    created_at: raw.created_at,
    created_by: raw.created_by ?? undefined,
    in_flight_job_count: raw.in_flight_job_count,
    // Wire null is an observed empty set, an omitted field is unobserved: pass
    // both through unchanged so no caller invents a run.
    in_flight_job_id: raw.in_flight_job_id,
  };
}

export function isEditableMappingVersion(version: Pick<MappingConfiguration, "status" | "retired_at"> & { is_latest?: unknown }): boolean {
  return version.is_latest === true && !version.retired_at && (version.status === "active" || version.status === "draft");
}

/**
 * The one job shape the backend executes: pull from a provider into the local
 * inventory with source-wins conflict resolution (see
 * `TargetSyncRequest::ensure_supported`). `target` is canonical and explicit:
 * an absent or unknown target is never treated as the local inventory, so a
 * caller cannot silently run a remote-provider mapping against local data.
 *
 * The run picker and the demo validate the same target discriminator.
 */
export function isRunnableMappingConfiguration(shape: unknown): boolean {
  if (!shape || typeof shape !== "object" || !("status" in shape) || !("direction" in shape)
    || !("conflict_mode" in shape) || !("target" in shape)
    || !shape.target || typeof shape.target !== "object" || !("kind" in shape.target)) return false;
  return (
    shape.status === "active" &&
    !("retired_at" in shape && shape.retired_at != null) &&
    shape.direction === "pull" &&
    shape.conflict_mode === "source_wins" &&
    shape.target.kind === "local_inventory"
  );
}

// ── Local inventory target catalog ───────────────────────────────────────────
//
// The canonical entity/field catalogue for the `local_inventory` target. A
// mapping editor reads its source entities and their fields from here, not from
// the remote provider's registry.

export interface LocalInventoryResourceField {
  name: string;
  fieldType: string;
  /** A forward mapping is required to create a new native object. */
  required: boolean;
}

export interface LocalInventoryResource {
  sourceEntity: string;
  targetEntity: string;
  fields: LocalInventoryResourceField[];
}

export interface LocalInventoryResources {
  resources: LocalInventoryResource[];
  providerEnabled?: boolean;
}

export function localInventoryResourcesQueryKey(scopeKey: string) {
  return ["sync", "local-inventory-resources", scopeKey] as const;
}

function toLocalInventoryResource(
  raw: components["schemas"]["LocalInventoryResource"],
): LocalInventoryResource {
  return {
    sourceEntity: raw.source_entity,
    targetEntity: raw.target_entity,
    fields: raw.fields.map((field) => ({
      name: field.name,
      fieldType: field.field_type,
      required: field.required,
    })),
  };
}

/** The full local-inventory target catalogue, optionally annotated for a provider. */
export async function listLocalInventoryResources(
  providerId?: string,
): Promise<LocalInventoryResources> {
  const raw = unwrap(
    await apiClient.GET("/api/v1/sync/targets/local-inventory/resources", {
      params: { query: { provider_id: providerId } },
    }),
  );
  return {
    resources: raw.resources.map(toLocalInventoryResource),
    providerEnabled: raw.provider_enabled ?? undefined,
  };
}

// ── Adapter source catalogue (the provider's own declaration) ────────────────
//
// Source entities and their fields belong to the configured provider, not to the
// native `local_inventory` target catalogue above. `/providers/{id}/source-catalogue`
// is the only owner of that information; a mapping editor reads source fields
// from here and target fields from the target catalogue, never one for the other.

type BackendSourceCatalogue = components["schemas"]["SourceCatalogueResponse"];
export type SourceCatalogueCoverage = components["schemas"]["SourceCoverage"];
export type SourceOperation = components["schemas"]["SourceOperation"];
export type SourceValueSchema = components["schemas"]["SourceValueSchema"];

export interface SourceCatalogueCapability {
  entity: string;
  /** Effective operations for the requested direction once adapter, credential and policy are intersected. */
  operations: SourceOperation[];
  /** Effective field names for the requested direction. */
  fields: string[];
}

export interface SourceCatalogueField {
  name: string;
  value: SourceValueSchema;
  required: boolean;
  nullable: boolean;
  readOnly: boolean;
  /** Unit the source declares; `undefined` means "no declaration", never "default unit". */
  unit?: string;
  description: string;
}

export interface SourceCatalogueResource {
  entity: string;
  /** Operations the adapter declares. They are evidence, never a permission. */
  operations: SourceOperation[];
  /** Adapter tokens with no neutral equivalent, kept verbatim as evidence. */
  unmappedOperations: string[];
  /** Event model the adapter declares; `undefined` when it declares none. */
  eventModel?: string;
  fields: SourceCatalogueField[];
}

export interface SourceCatalogue {
  /** Observation completeness hint; only `complete` may justify treating a resource as absent. */
  coverage: SourceCatalogueCoverage;
  resources: SourceCatalogueResource[];
  /** Effective capability per resource, as decided by the server. */
  capabilities: SourceCatalogueCapability[];
  ruleApplied: boolean;
}

function toSourceCatalogueResource(
  raw: components["schemas"]["SourceResourceSchema"],
): SourceCatalogueResource {
  return {
    entity: raw.entity,
    operations: raw.operations,
    unmappedOperations: raw.unmapped_operations,
    eventModel: raw.event_model ?? undefined,
    fields: raw.fields.map((field) => ({
      name: field.name,
      value: field.value,
      required: field.required,
      nullable: field.nullable,
      readOnly: field.read_only,
      unit: field.unit ?? undefined,
      description: field.description,
    })),
  };
}

export type SourceCatalogueDirection = "pull" | "push" | "bidirectional";

/** Read/write capability owned by the addressed provider type, not by its name or URL. */
export type ProviderDirectionCapability = "write" | "readOnly" | "unknown";

/** NetBox keeps its write choices; Custom and Proxmox are read-only; unknown is not a write. */
export function providerDirectionCapability(
  providerType: string | null | undefined,
): ProviderDirectionCapability {
  if (providerType === "netbox") return "write";
  if (providerType === "custom" || providerType === "proxmox") return "readOnly";
  return "unknown";
}

/**
 * One identity for the provider source-catalogue read.
 *
 * Provider, direction and the authorization revision all belong to the key:
 * two screens must share the same entry only for the same principal, and a
 * different scope must never render the previous scope's declaration.
 */
export function sourceCatalogueQueryKey(
  providerId: string,
  direction: SourceCatalogueDirection,
  scopeKey: string,
) {
  return ["sync", "source-catalogue", providerId, direction, scopeKey] as const;
}

/**
 * The provider's own source catalogue with the server-side effective capability
 * for the requested direction. A pull read grants no remote write, so a
 * read-only source is fully usable here.
 */
export async function getSourceCatalogue(
  providerId: string,
  direction: SourceCatalogueDirection = "pull",
): Promise<SourceCatalogue> {
  const raw: BackendSourceCatalogue = unwrap(
    await apiClient.GET("/api/v1/providers/{id}/source-catalogue", {
      params: { path: { id: providerId }, query: { direction } },
    }),
  );
  return {
    coverage: raw.catalogue.coverage,
    resources: raw.catalogue.resources.map(toSourceCatalogueResource),
    capabilities: raw.capabilities.map((capability) => ({
      entity: capability.entity,
      operations: capability.operations,
      fields: capability.fields,
    })),
    ruleApplied: raw.rule_applied,
  };
}

/** Effective operations the server granted for one resource, or `[]` when it reported none. */
export function effectiveOperations(
  catalogue: SourceCatalogue,
  entity: string,
): SourceOperation[] {
  return catalogue.capabilities.find((capability) => capability.entity === entity)?.operations ?? [];
}

/** Whether the server granted either read operation for one resource. */
export function isReadable(catalogue: SourceCatalogue, entity: string): boolean {
  const operations = effectiveOperations(catalogue, entity);
  return operations.includes("read_one") || operations.includes("read_page");
}

/**
 * The root a field path is authorised by.
 *
 * Mirrors the server's `requested_source_fields`: a requested path is reduced to
 * its first segment, so `primary_ip4.address` is authorised by `primary_ip4` and
 * `interfaces[0].name` by `interfaces`. This is not a second policy interpreter —
 * it only shapes the request the way the engine already does.
 */
export function sourceFieldRoot(path: string): string {
  return path.split(/[.[]/)[0] ?? path;
}

/**
 * Field roots usable for reading one resource in the current direction.
 *
 * A field grant alone does not grant a read operation. Declared metadata never
 * substitutes for either part of the server's effective capability.
 */
export function effectiveFieldRoots(catalogue: SourceCatalogue, entity: string): string[] {
  if (!isReadable(catalogue, entity)) return [];
  return catalogue.capabilities.find((capability) => capability.entity === entity)?.fields ?? [];
}

/** Whether the server granted the root of `sourceField` for this resource and direction. */
export function isFieldPermitted(
  catalogue: SourceCatalogue,
  entity: string,
  sourceField: string,
): boolean {
  const root = sourceFieldRoot(sourceField.trim());
  return root.length > 0 && effectiveFieldRoots(catalogue, entity).includes(root);
}

/** Human-readable rendering of a declared field value, including relation target and cardinality. */
export function describeSourceValue(value: SourceValueSchema): string {
  switch (value.kind) {
    case "scalar":
      return value.scalar;
    case "array":
      return value.items ? `array<${describeSourceValue(value.items)}>` : "array";
    case "object":
      return "object";
    case "relation":
      return `relation → ${value.target} (${value.cardinality})`;
    case "choice":
      return `${describeSourceValue(value.value)} · ${value.choices.length} choices`;
    case "unknown":
      return `unknown: ${value.declared_type}`;
  }
}

function toOperatorMeta(raw: BackendOperatorMeta): OperatorMeta {
  return {
    name: raw.name as OperatorName,
    label: raw.label,
    description: raw.description,
    category: raw.category as OperatorMeta["category"],
    invertibility_hint: raw.invertibility_hint as InvertibilityHint,
    args_schema: raw.args_schema,
    // suggested_reverse is a free-form object the backend emits as
    // `Record<string, never>`; narrowing to the real shape needs a structural
    // cast. Fixable only by backend schema work.
    suggested_reverse: raw.suggested_reverse
      ? (raw.suggested_reverse as unknown as OperatorMeta["suggested_reverse"])
      : undefined,
  };
}

// ── List ─────────────────────────────────────────────────────────────────────

export interface ListMappingConfigurationsQuery {
  provider_id?: string;
  logical_id?: string;
  search?: string;
  direction?: string[];
  sort?: "name" | "versions" | "direction" | "provider_id";
  order?: "asc" | "desc";
  limit?: number;
  offset?: number;
}

export interface MappingConfigurationListResponse {
  items: MappingConfiguration[];
  total: number;
  limit: number;
  offset: number;
}

export async function listMappingConfigurations(
  q: ListMappingConfigurationsQuery,
): Promise<MappingConfigurationListResponse> {
  const raw = unwrap(
    await apiClient.GET("/api/v1/sync/mapping-configurations", {
      params: {
        query: {
          provider_id: q.provider_id,
          logical_id: q.logical_id,
          search: q.search,
          direction: q.direction?.join(","),
          sort: q.sort,
          order: q.order,
          limit: q.limit,
          offset: q.offset,
        },
      },
    }),
  );
  return {
    items: (raw.items ?? []).map((item) => toMappingConfiguration(item)),
    total: raw.total,
    limit: raw.limit,
    offset: raw.offset,
  };
}

// ── Get ──────────────────────────────────────────────────────────────────────

export function mappingConfigurationQueryKey(id: string | undefined, scopeKey: string) {
  return ["sync", "mapping-configuration", id, scopeKey] as const;
}

export async function getMappingConfiguration(id: string, signal?: AbortSignal): Promise<MappingConfiguration> {
  const raw = unwrap(
    await apiClient.GET("/api/v1/sync/mapping-configurations/{id}", {
      params: { path: { id } },
      cache: "no-store",
      signal,
      parseAs: "text",
    }),
  );
  return decodeMappingResponse(raw);
}

// ── Create ───────────────────────────────────────────────────────────────────

export interface CreateMappingConfigurationRequest {
  logical_id: string;
  name: string;
  provider_id: string;
  /** Explicit target; the backend rejects a configuration without one. */
  target: MappingTarget;
  direction: MappingConfiguration["direction"];
  conflict_mode: MappingConfiguration["conflict_mode"];
  absence_policy?: MappingConfiguration["absence_policy"];
  entity_mappings: EntityMapping[];
  selection?: MappingConfiguration["selection"];
}

export async function createMappingConfiguration(
  body: CreateMappingConfigurationRequest,
): Promise<MappingConfiguration> {
  const raw = unwrap(
    await apiClient.POST("/api/v1/sync/mapping-configurations", { body, parseAs: "text", fetch: noReplayFetch }),
  );
  return decodeMappingResponse(raw);
}

// ── Update (creates new version) ─────────────────────────────────────────────

export interface UpdateMappingConfigurationRequest {
  name?: string;
  direction?: MappingConfiguration["direction"];
  conflict_mode?: MappingConfiguration["conflict_mode"];
  entity_mappings?: EntityMapping[];
  selection?: MappingConfiguration["selection"];
}

export async function updateMappingConfiguration(
  id: string,
  body: UpdateMappingConfigurationRequest,
  original?: MappingConfiguration | null,
): Promise<MappingConfiguration> {
  const nextBody = body.entity_mappings && original
    ? { ...body, entity_mappings: preserveExactEntityMappings(body.entity_mappings, original) }
    : body;
  const raw = unwrap(
    await apiClient.PATCH("/api/v1/sync/mapping-configurations/{id}", {
      params: { path: { id } },
      body: nextBody,
      parseAs: "text",
      fetch: noReplayFetch,
    }),
  );
  return decodeMappingResponse(raw);
}

// ── Delete ───────────────────────────────────────────────────────────────────

export async function deleteMappingConfiguration(id: string): Promise<void> {
  await apiClient.DELETE("/api/v1/sync/mapping-configurations/{id}", {
    params: { path: { id } },
    fetch: noReplayFetch,
  });
}

export type BoundSelectionPage = components["schemas"]["BoundPreviewResponse"];

export async function previewBoundSelection(
  id: string,
  page: Pick<BoundSelectionPage, "limit" | "offset">,
  signal?: AbortSignal,
): Promise<BoundSelectionPage> {
  return unwrap(await apiClient.POST("/api/v1/sync/mapping-configurations/{id}/selection-preview", {
    params: { path: { id }, query: { limit: page.limit, offset: page.offset } },
    cache: "no-store",
    signal,
    fetch: noReplayFetch,
  }));
}

export type ProspectiveQemuPreview =
  | { action: "create"; domainId: string; fields: { name?: string; vcpus?: number; memory?: number } }
  | { action: "blocked"; domainId: string; blockers: Array<{ code: string; field?: string }> };

const prospectiveUuid = (value: unknown): value is string =>
  isUuid(value) && value !== "00000000-0000-0000-0000-000000000000";

const prospectiveIdentifier = (value: unknown): value is string =>
  typeof value === "string" && /^[a-zA-Z_][a-zA-Z0-9_]{0,127}$/.test(value);

export async function previewProspectiveQemu(
  mappingId: string,
  vmid: string,
  signal: AbortSignal,
): Promise<ProspectiveQemuPreview> {
  const text = unwrap(await apiClient.POST("/api/v1/sync/mapping-configurations/{id}/prospective-create-preview", {
    params: { path: { id: mappingId } }, parseAs: "text", cache: "no-store", signal, fetch: noReplayFetch,
  }));
  // Validate the wire token before a rounded JavaScript number can be displayed.
  const unsafeNumber = Symbol("unsafe number");
  const wire: unknown = (JSON.parse as ParseWithSource)(text, (key, value, context) => {
    if (typeof value !== "number") return value;
    const source = context?.source;
    if (key === "vcpus") {
      return source && /^(?:0|[1-9][0-9]{0,3})(?:\.[0-9]{1,2}0*)?$/.test(source)
        && value >= 0.01 && value <= 9999.99 ? value : unsafeNumber;
    }
    const integer = source?.match(/^(-?(?:0|[1-9][0-9]*))(?:\.0+)?$/)?.[1];
    return integer && Number.isSafeInteger(value) && BigInt(integer) === BigInt(value) ? value : unsafeNumber;
  });
  const invalid = (): never => { throw new Error("Invalid prospective create preview"); };
  if (!isPlainObject(wire) || wire.intent !== "prospective_create"
    || wire.mapping_version !== mappingId || wire.target_entity !== "piping.inventory.virtualmachine"
    || !isPlainObject(wire.source) || wire.source.source_entity !== "pve.qemu-vms"
    || wire.source.external_id !== vmid || !prospectiveUuid(wire.source.domain_id)
    || !Array.isArray(wire.blockers) || !isPlainObject(wire.fields)) return invalid();

  const domainId = wire.source.domain_id;
  if (wire.action === "create") {
    if (!prospectiveUuid(wire.target_id) || typeof wire.plan_digest !== "string"
      || !wire.plan_digest.trim() || wire.blockers.length !== 0) return invalid();
    const fields: Extract<ProspectiveQemuPreview, { action: "create" }>["fields"] = {};
    if ("name" in wire.fields) {
      if (typeof wire.fields.name !== "string") return invalid();
      fields.name = wire.fields.name;
    }
    if ("vcpus" in wire.fields && wire.fields.vcpus !== null) {
      if (typeof wire.fields.vcpus !== "number" || wire.fields.vcpus <= 0) return invalid();
      fields.vcpus = wire.fields.vcpus;
    }
    if ("memory" in wire.fields && wire.fields.memory !== null) {
      if (typeof wire.fields.memory !== "number" || wire.fields.memory < 0) return invalid();
      fields.memory = wire.fields.memory;
    }
    return { action: "create", domainId, fields };
  }
  if (wire.action !== "blocked" || wire.target_id != null || wire.plan_digest != null
    || Object.keys(wire.fields).length !== 0 || wire.blockers.length === 0) return invalid();
  const blockers = wire.blockers.map((blocker: unknown) => {
    if (!isPlainObject(blocker) || Object.keys(blocker).some((key) => key !== "code" && key !== "field")
      || !prospectiveIdentifier(blocker.code) || (blocker.field != null && typeof blocker.field !== "string")) return invalid();
    // Internal planner paths may contain a digest instead of a displayable field name.
    return prospectiveIdentifier(blocker.field)
      ? { code: blocker.code, field: blocker.field }
      : { code: blocker.code };
  });
  return { action: "blocked", domainId, blockers };
}

// ── Sample record ─────────────────────────────────────────────────────────────

export function isSampleRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export async function getSampleRecord(
  providerId: string,
  entity: string,
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const sample = unwrap(
    await apiClient.GET("/api/v1/providers/{id}/sample-record", {
      cache: "no-store",
      signal,
      params: {
        path: { id: providerId },
        query: { model: entity },
      },
    }),
  );
  if (sample.model !== entity || !isSampleRecord(sample.record)) throw new Error("Invalid sample record");
  return sample.record;
}

// ── Preview ───────────────────────────────────────────────────────────────────

type SampleDraft = Omit<components["schemas"]["MappingConfigurationDraft"], "entity_mappings"> & {
  entity_mappings: EntityMapping[];
};

type MappingSampleConfig = Pick<MappingConfiguration, "name" | "provider_id" | "target" | "direction" | "conflict_mode" | "selection">;

export function sampleMappingDraft(config: MappingSampleConfig, entity: EntityMapping): SampleDraft {
  return {
    name: config.name,
    source_provider_id: config.provider_id,
    target: config.target,
    direction: config.direction,
    conflict_mode: config.conflict_mode,
    ...(config.selection !== undefined && { selection: config.selection }),
    // This record belongs to one source model, even if other models write to the same target.
    entity_mappings: [entity],
  };
}

/** Record-level preview result: the evaluated `result` plus blocking `errors` and non-blocking `warnings`. */
export type PreviewResponse = components["schemas"]["PreviewMappingResultResponse"];

export async function previewMapping(draft: SampleDraft, sample: Record<string, unknown>, signal: AbortSignal): Promise<PreviewResponse> {
  const response = unwrap(
    await apiClient.POST("/api/v1/sync/mapping-configurations/preview", {
      signal,
      body: {
        // OpenAPI marks only this member as a free-form object.
        mapping_config: draft as unknown as BackendPreviewRequest["mapping_config"],
        sample_record: sample,
        direction: "forward",
      },
    }),
  );
  if (!isSampleRecord(response.result) || !Array.isArray(response.errors) || !Array.isArray(response.warnings)) {
    throw new Error("Invalid mapping preview response");
  }
  return response;
}

// ── Operator registry ─────────────────────────────────────────────────────────

export interface OperatorMeta {
  name: OperatorName;
  label: string;
  description: string;
  category:
    | "identity_literal"
    | "string"
    | "type"
    | "lookup"
    | "reference"
    | "normalization";
  invertibility_hint: InvertibilityHint;
  args_schema: Record<string, unknown>;
  suggested_reverse?: {
    operator: OperatorName;
    args_transform: string;
  };
}

export async function listOperators(): Promise<OperatorMeta[]> {
  const raw = unwrap(await apiClient.GET("/api/v1/sync/operators", {}));
  return raw.map(toOperatorMeta);
}

// ── Validation ────────────────────────────────────────────────────────────────

// ── Suggest reverse ───────────────────────────────────────────────────────────

export interface SuggestReverseRequest {
  forward_transform: Transform;
  source_entity: string;
  source_field: string;
}

export interface SuggestReverseResponse {
  reverse_transform: Transform | null;
  note?: string;
}

export async function suggestReverse(
  body: SuggestReverseRequest,
): Promise<SuggestReverseResponse> {
  // SuggestReverseRequest.forward_transform is a free-form object the backend
  // emits as `Record<string, never>`; the real Transform payload and the
  // free-form `reverse_transform` response both need structural casts.
  // Fixable only by backend schema work.
  return unwrap(
    await apiClient.POST("/api/v1/sync/mapping-configurations/suggest-reverse", {
      body: body as unknown as BackendSuggestReverseRequest,
    }),
  ) as SuggestReverseResponse;
}
