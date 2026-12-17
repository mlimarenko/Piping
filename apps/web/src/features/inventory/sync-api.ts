import { apiClient, ApiError, noReplayFetch, unwrap } from "@/shared/api/client";
import type { components, operations } from "@/shared/api/schema.gen";
import { isUuid } from "@/shared/lib/ids";
import type {
  ListQuery,
  Paginated,
  SyncJob,
  SyncJobStatus,
  SyncProvider,
  TestConnectionResult,
} from "@/shared/api/types";

// ── Providers ────────────────────────────────────────────

/**
 * Every write against one source and its inspector/detail actions goes through
 * this one gateway. All of them are no-replay: a session refresh may recover the
 * cookie, but the write is never resent under it automatically. A caller cannot
 * reach a provider write with the default fetch by accident.
 */
type SourceWrite =
  | { kind: "create"; body: components["schemas"]["CreateSourceRequest"] }
  | { kind: "update"; id: string; body: components["schemas"]["UpdateSourceRequest"] }
  | { kind: "delete"; id: string }
  | { kind: "run"; body: { provider_id: string; mapping_version: string } }
  | { kind: "principal"; id: string; body: UpdateSourceServicePrincipalRequest };

async function sourceWrite(request: SourceWrite, signal?: AbortSignal): Promise<unknown> {
  const init = { fetch: noReplayFetch, ...(signal ? { signal } : {}) };
  switch (request.kind) {
    case "create":
      return unwrap(await apiClient.POST("/api/v1/providers", { body: request.body, ...init }));
    case "update":
      return unwrap(await apiClient.PATCH("/api/v1/providers/{id}", {
        params: { path: { id: request.id } }, body: request.body, ...init,
      }));
    case "delete":
      await apiClient.DELETE("/api/v1/providers/{id}", { params: { path: { id: request.id } }, ...init });
      return undefined;
    case "run":
      return unwrap(await apiClient.POST("/api/v1/sync/jobs", { body: request.body, ...init }));
    case "principal":
      return unwrap(await apiClient.PATCH("/api/v1/providers/{id}/service-principal", {
        params: { path: { id: request.id } }, body: request.body, ...init,
      }));
  }
}

type BackendProvider = components["schemas"]["SourceResponse"];
export type SourceServicePrincipal = components["schemas"]["SourceServicePrincipalResponse"];
type UpdateSourceServicePrincipalRequest = components["schemas"]["UpdateSourceServicePrincipalRequest"];

function validateSourcePrincipal(value: SourceServicePrincipal): SourceServicePrincipal {
  if (!value || typeof value.service_principal_id !== "string" || typeof value.domain_id !== "string"
    || typeof value.can_update !== "boolean" || !["active", "disabled", "revoked"].includes(value.status)) {
    throw new Error("Invalid source service principal response");
  }
  return value;
}

export async function getSourcePrincipal(id: string): Promise<SourceServicePrincipal> {
  return validateSourcePrincipal(unwrap(await apiClient.GET("/api/v1/providers/{id}/service-principal", {
    params: { path: { id } },
  })));
}

export async function updateSourcePrincipal(
  id: string,
  body: UpdateSourceServicePrincipalRequest,
  signal?: AbortSignal,
): Promise<SourceServicePrincipal> {
  return validateSourcePrincipal(await sourceWrite({ kind: "principal", id, body }, signal) as SourceServicePrincipal);
}
type ProviderListQuery = ListQuery & {
  order?: "asc" | "desc";
  provider_type?: string;
  is_enabled?: string;
};

function toSyncProvider(raw: BackendProvider): SyncProvider {
  return {
    id: raw.id,
    providerId: raw.provider_type,
    name: raw.name,
    // SourceResponse.config is `unknown` in the contract; the provider definition
    // owns how each key is read and coerced. Secrets are omitted by the wire.
    config: raw.config && typeof raw.config === "object" && !Array.isArray(raw.config)
      ? raw.config as Record<string, unknown>
      : {},
    enabled: raw.is_enabled,
    secretFields: (raw.secret_fields ?? []).map((secret) => ({
      fieldKey: secret.field_key,
      hasValue: secret.has_value,
      enabled: secret.enabled,
    })),
  };
}

export async function listProviders(q?: ProviderListQuery): Promise<Paginated<SyncProvider>> {
  const query: NonNullable<operations["list_providers"]["parameters"]["query"]> = {
    limit: q?.limit,
    offset: q?.offset,
    sort: q?.sort,
    order: q?.order,
    provider_type: q?.provider_type ?? q?.filter?.provider_type,
    is_enabled: q?.is_enabled ?? q?.filter?.is_enabled,
  };
  if (q?.search) query.search = q.search;
  const raw = unwrap(
    await apiClient.GET("/api/v1/providers", {
      params: { query },
    }),
  );
  const items = (raw.items ?? []).map((provider) => toSyncProvider(provider));
  return { items, total: raw.total, limit: raw.limit, offset: raw.offset };
}

/**
 * One provider by its canonical id.
 *
 * The provider list is paginated and filtered, so a selection that is not on the
 * loaded page cannot be resolved from the list rows. This single native read is
 * the canonical lookup; it fails with the API's own 403/404, which the caller
 * renders as unavailable instead of switching to another provider.
 */
export async function getProvider(id: string): Promise<SyncProvider> {
  const raw = unwrap(
    await apiClient.GET("/api/v1/providers/{id}", {
      params: { path: { id } },
    }),
  );
  if (typeof raw?.id !== "string" || raw.id.toLowerCase() !== id.toLowerCase()
    || typeof raw.name !== "string" || typeof raw.provider_type !== "string" || typeof raw.is_enabled !== "boolean") {
    throw new Error("Invalid sync source response");
  }
  return toSyncProvider(raw);
}

export async function createProvider(
  body: Omit<SyncProvider, "id" | "secretFields">,
  signal?: AbortSignal,
): Promise<SyncProvider> {
  const raw = await sourceWrite({
    kind: "create",
    body: {
      provider_type: body.providerId,
      name: body.name,
      config: body.config,
      is_enabled: body.enabled,
    },
  }, signal);
  return toSyncProvider(raw as BackendProvider);
}

export async function updateProvider(
  id: string,
  body: Partial<SyncProvider>,
  signal?: AbortSignal,
): Promise<SyncProvider> {
  const raw = await sourceWrite({
    kind: "update",
    id,
    body: {
      name: body.name,
      config: body.config,
      is_enabled: body.enabled,
    },
  }, signal);
  return toSyncProvider(raw as BackendProvider);
}

export async function deleteProvider(id: string, signal?: AbortSignal): Promise<void> {
  await sourceWrite({ kind: "delete", id }, signal);
}

export async function validateProvider(id: string): Promise<TestConnectionResult> {
  // validate_provider's 200 body is `unknown` in the contract. The route answers
  // `{ id, provider_type, valid: true }` and signals every failure with a non-2xx
  // status, so only an explicit `valid: true` confirms that the source answered:
  // an absent or malformed field never counts as a reachable provider.
  const raw = unwrap(
    await apiClient.POST("/api/v1/providers/{id}/validate", {
      params: { path: { id } },
    }),
  ) as { valid?: unknown; message?: unknown } | null;
  return {
    ok: raw?.valid === true,
    message: typeof raw?.message === "string" ? raw.message : undefined,
    meta: typeof raw === "object" && raw !== null ? raw : undefined,
  };
}

// ── Sync jobs ────────────────────────────────────────────

type BackendSyncJob = components["schemas"]["SyncJobResponse"];
type BackendRunCensus = components["schemas"]["RunCensusEvidence"];
type BackendSyncJobList = components["schemas"]["SyncJobListResponse"];
type RunSelection = NonNullable<BackendSyncJob["selection"]>;

/** Completeness of one run's read, as the API derives it from what the run persisted. */
export type SyncRunCoverageState = components["schemas"]["SourceCoverage"];

/** Why one run's coverage is not `complete`; the API vocabulary is closed. */
export type SyncRunCoverageReason = components["schemas"]["CoverageReason"];

/**
 * UI projection of `SyncRunCoverage`.
 *
 * Only the derived state and the closed reasons: the wire carries no page,
 * record or clock measurement here, so none is invented for display.
 */
export interface SyncRunCoverage {
  state: SyncRunCoverageState;
  /** Empty exactly when `state` is `complete`. */
  reasons: SyncRunCoverageReason[];
}

/**
 * One recorded full read, reduced to what a surface displays.
 *
 * It carries no page or record counts: the counts belong to the response that
 * proved them, and repeating them under another run or area would present old
 * numbers as current.
 */
export interface SyncRunCensusObservation {
  observedAt: string;
  mappingVersion: string;
  runId: string;
}

/**
 * What one response proved about the census of the area it describes.
 *
 * `confirmed` is the current area. `unavailable` says nothing about the current
 * area — its bounds could not be established or its receipt could not be read —
 * so it is never rendered as `none` or as zero. `historical`, when present, is a
 * read of an earlier area: a fact about that read, not the current census.
 */
export type SyncRunCensus =
  | ({ state: "confirmed" } & SyncRunCensusObservation & { historical?: SyncRunCensusObservation })
  | { state: "none" }
  | { state: "unavailable"; historical?: SyncRunCensusObservation };

/**
 * Narrow one wire observation, or `undefined` when it is not this source's.
 *
 * The same bounds guard applies to a historical observation: a recorder run of
 * another provider or another mapping version is not evidence about this area,
 * and a malformed timestamp or run id cannot produce a working link.
 */
function toRunCensusObservation(
  raw: BackendRunCensus["observation"],
  providerId: string,
  mappingVersion?: string,
): SyncRunCensusObservation | undefined {
  if (!raw
    || raw.provider_id !== providerId
    || !isUuid(raw.run_id)
    || typeof raw.mapping_version !== "string" || !raw.mapping_version
    || (mappingVersion !== undefined && raw.mapping_version !== mappingVersion)
    || typeof raw.observed_at !== "string" || !Number.isFinite(Date.parse(raw.observed_at))) {
    return undefined;
  }
  return {
    observedAt: raw.observed_at, mappingVersion: raw.mapping_version, runId: raw.run_id,
  };
}

function toRunCensus(
  raw: BackendRunCensus | null | undefined,
  providerId: string,
  mappingVersion?: string,
): SyncRunCensus | undefined {
  if (raw == null) return undefined;
  const historical = toRunCensusObservation(raw.historical, providerId, mappingVersion);
  if (raw.state === "confirmed") {
    const observation = toRunCensusObservation(raw.observation, providerId, mappingVersion);
    // A confirmed state without a usable observation proves no current census;
    // it stays unknown rather than borrowing or discarding the past one.
    if (!observation) return historical ? { state: "unavailable", historical } : { state: "unavailable" };
    const previous = historical && historical.runId !== observation.runId ? historical : undefined;
    return previous ? { state: "confirmed", ...observation, historical: previous } : { state: "confirmed", ...observation };
  }
  if (raw.state === "unavailable") {
    return historical ? { state: "unavailable", historical } : { state: "unavailable" };
  }
  // `none` claims a proven absence for the current area; a payload that also
  // carries a past observation contradicts that claim, so the honest state is
  // unknown-with-history, not a silent "nothing ever happened".
  if (raw.state === "none") return historical ? { state: "unavailable", historical } : { state: "none" };
  return { state: "unavailable" };
}

const SYNC_JOB_STATUSES: readonly SyncJobStatus[] = ["queued", "running", "completed", "failed"];

const RUN_COVERAGE_STATES: readonly SyncRunCoverageState[] = ["complete", "partial", "unknown"];

const RUN_COVERAGE_REASONS: readonly SyncRunCoverageReason[] = [
  "optional_namespace_withheld",
  "source_record_not_observed",
  "read_not_completed",
  "access_denied",
  "offline_or_unverified_receipt",
  "traversal_receipt_missing",
];

/**
 * Narrow the wire coverage, or `undefined` when the run reported none.
 *
 * An absent object is not `unknown`: the run said nothing about completeness,
 * so the caller must not present it as a known-incomplete read. A token outside
 * the closed vocabulary is rejected rather than shown as a state the API never
 * meant — the caller renders its own generic error text, never this message.
 */
function toRunCoverage(
  raw: components["schemas"]["SyncRunCoverage"] | null | undefined,
): SyncRunCoverage | undefined {
  if (raw == null) return undefined;
  if (!RUN_COVERAGE_STATES.includes(raw.state)) {
    throw new Error(`Unsupported sync run coverage state: ${raw.state}`);
  }
  const reasons: SyncRunCoverageReason[] = [];
  for (const reason of raw.reasons ?? []) {
    if (!RUN_COVERAGE_REASONS.includes(reason)) {
      throw new Error(`Unsupported sync run coverage reason: ${reason}`);
    }
    reasons.push(reason);
  }
  return { state: raw.state, reasons };
}

interface RunSummaryWire {
  id: string;
  status: string;
  started_at?: string | null;
  finished_at?: string | null;
}

interface SyncRunSummary {
  id: string;
  status: SyncJobStatus;
  startedAt?: string;
  finishedAt?: string;
}

function toRunSummary(raw: RunSummaryWire): SyncRunSummary {
  if (typeof raw?.id !== "string" || !raw.id) {
    throw new Error("Invalid sync run response");
  }
  if (!(SYNC_JOB_STATUSES as readonly string[]).includes(raw.status)) {
    throw new Error(`Unsupported sync job status: ${raw.status}`);
  }
  return {
    id: raw.id,
    status: raw.status as SyncJobStatus,
    startedAt: typeof raw.started_at === "string" ? raw.started_at : undefined,
    finishedAt: typeof raw.finished_at === "string" ? raw.finished_at : undefined,
  };
}

function toRunReport(
  raw: RunSummaryWire & {
    stats: unknown;
    coverage?: components["schemas"]["SyncRunCoverage"] | null;
    census?: BackendRunCensus | null;
    selection?: RunSelection | null;
  },
  providerId: string,
  mappingVersion?: string,
): LatestSyncJob {
  const selection = raw.selection;
  return {
    ...toRunSummary(raw),
    stats: raw.stats !== null && typeof raw.stats === "object" && !Array.isArray(raw.stats)
      ? raw.stats as Record<string, unknown>
      : {},
    coverage: toRunCoverage(raw.coverage),
    census: toRunCensus(raw.census, providerId, mappingVersion),
    selection: selection && Object.keys(selection).length === 3
      && [selection.included, selection.excluded, selection.unknown].every(n => Number.isSafeInteger(n) && n >= 0)
      ? selection : undefined,
  };
}

function toSyncJob(raw: BackendSyncJob): SyncJob {
  // `SyncJob` (shared/api/types) predates run coverage; the run surfaces read
  // `LatestSyncJob`/`SyncRunDetail`, which carry it.
  const { id, status, startedAt, finishedAt, stats } = toRunReport(raw, raw.provider_id, raw.mapping_version);
  return {
    id,
    providerId: raw.provider_id,
    mappingVersion: raw.mapping_version,
    status,
    startedAt,
    finishedAt,
    stats,
  };
}

export async function createSyncJob(
  providerId: string,
  mappingVersion: string,
  signal?: AbortSignal,
): Promise<SyncJob> {
  const raw = await sourceWrite({
    kind: "run",
    body: { provider_id: providerId, mapping_version: mappingVersion },
  }, signal);
  return toSyncJob(raw as BackendSyncJob);
}

/**
 * Latest run for one provider, or `null` when the provider has never run.
 *
 * The bounded endpoint answers coverage and stats only; it carries no provider
 * id and no mapping version, so neither is synthesized here.
 */
export interface LatestSyncJob extends SyncRunSummary {
  stats: Record<string, unknown>;
  /** Absent when the run reported no coverage — never presented as `unknown`. */
  coverage?: SyncRunCoverage;
  /** Historical full read for the provider and mapping version, not current source visibility. */
  census?: SyncRunCensus;
  selection?: RunSelection;
}

/**
 * The API's own "this record does not exist" code.
 *
 * Every REST error carries the canonical envelope; a bare 404 without it comes
 * from somewhere else (an unregistered route on an older runtime, a proxy), and
 * that is a deployment mismatch, not an answered question.
 */
const CANONICAL_NOT_FOUND = "NOT_FOUND";

/** True only for a 404 the API itself explained with its canonical envelope. */
export function isCanonicalNotFound(error: unknown): boolean {
  return error instanceof ApiError && error.status === 404 && error.code === CANONICAL_NOT_FOUND;
}

export async function getLatestSyncJob(providerId: string): Promise<LatestSyncJob | null> {
  let raw: components["schemas"]["SyncJobReportResponse"];
  try {
    raw = unwrap(
      await apiClient.GET("/api/v1/sync/jobs/latest", {
        params: { query: { provider_id: providerId } },
      }),
    );
  } catch (error) {
    // The bounded endpoint answers 404 when the provider has no job yet; that
    // is an empty state, not a failure. Only the canonical envelope proves the
    // endpoint ran and the answer is "none" — a bare 404 means the route itself
    // is missing on this runtime and stays an error.
    if (isCanonicalNotFound(error)) return null;
    throw error;
  }
  return toRunReport(raw, providerId.toLowerCase());
}

export interface SyncJobListRow extends SyncRunSummary {
  mappingVersion: string;
}

export async function listSyncJobs(
  providerId: string,
  limit: number,
  offset: number,
): Promise<Paginated<SyncJobListRow>> {
  const raw: BackendSyncJobList = unwrap(await apiClient.GET("/api/v1/sync/jobs", {
    params: { query: { provider_id: providerId, limit, offset } },
  }));
  if (!Array.isArray(raw?.items) || !Number.isSafeInteger(raw.total) || raw.total < 0
    || raw.limit !== limit || raw.offset !== offset
    || raw.items.length !== Math.min(limit, Math.max(0, raw.total - offset))) {
    throw new Error("Invalid sync job history page");
  }
  const items = raw.items.map((item: BackendSyncJobList["items"][number]) => ({
    ...toRunSummary(item),
    mappingVersion: item.mapping_version,
  }));
  return { items, total: raw.total, limit: raw.limit, offset: raw.offset };
}

/**
 * One run by its own id.
 *
 * The read names the owning provider, so a caller addressing a run from a
 * source page can refuse to show it when the two disagree.
 */
export interface SyncRunDetail extends LatestSyncJob {
  providerId: string;
  mappingVersion: string;
}

export async function getSyncJob(id: string): Promise<SyncRunDetail> {
  const raw = unwrap(
    await apiClient.GET("/api/v1/sync/jobs/{id}", {
      params: { path: { id } },
    }),
  );
  if (typeof raw?.id !== "string" || raw.id.toLowerCase() !== id.toLowerCase() || typeof raw.provider_id !== "string"
    || typeof raw.mapping_version !== "string") {
    throw new Error("Invalid sync run response");
  }
  return {
    ...toRunReport(raw, raw.provider_id, raw.mapping_version),
    providerId: raw.provider_id,
    mappingVersion: raw.mapping_version,
  };
}

// ── Durable discrepancies ────────────────────────────────

/** The generated decision vocabulary; the command DTOs are not re-typed here. */
export type SyncConflictDecision = components["schemas"]["Decision"];
export type SyncConflictSummary = components["schemas"]["ConflictSummary"];
export type SyncConflictReceipt = components["schemas"]["DecisionReceipt"];
export type SyncConflictDecisionRequest = components["schemas"]["DecisionRequest"];
export type SyncConflictRefusal = components["schemas"]["RefusedDecision"];

/** A recorded source discrepancy that addresses an inventory object. */
export type SyncObjectConflictLink = components["schemas"]["ConflictObjectLink"];

const CONFLICT_DECISIONS: readonly SyncConflictDecision[] = [
  "rebaseline",
  "keep_local",
  "keep_remote",
  "unlink",
  "confirm_delete",
];

/**
 * One field of a conflict's per-field evidence.
 *
 * This is the only projection parsed by hand: the generated detail/preview
 * declare `baseline`/`observation` as `Record<string, never>[]`. Presence
 * `null` means the wire did not report it: "unknown", never "missing".
 */
export interface SyncConflictField {
  field: string;
  localPresent: boolean | null;
  local: unknown;
  remotePresent: boolean | null;
  remote: unknown;
  masked: boolean;
}

/**
 * `ConflictDetail` with its untyped evidence arrays projected and the binding
 * identity named. Every other field stays the generated contract.
 */
export type SyncConflictDetail = Omit<
  components["schemas"]["ConflictDetail"],
  "baseline" | "observation" | "binding" | "state"
> & {
  baseline: SyncConflictField[];
  observation: SyncConflictField[];
  bindingExists: boolean;
  /** External identity of the bound record; absent when the read has no binding. */
  externalId?: string;
  /** The API offered a command this build cannot label or send; write stays closed. */
  unsupportedDecision: boolean;
};

export type SyncConflictPreview = Omit<components["schemas"]["Preview"], "observation"> & {
  observation: SyncConflictField[];
  unsupportedDecision: boolean;
};

function conflictRecord(raw: unknown): Record<string, unknown> {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    throw new Error("Invalid sync conflict response");
  }
  return raw as Record<string, unknown>;
}

function conflictString(raw: Record<string, unknown>, key: string): string {
  const value = raw[key];
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid sync conflict ${key}`);
  }
  return value;
}

/**
 * A pair is only usable when both ids are non-empty strings. The UUID shape is
 * checked where the route is built, so a malformed pair never becomes a link.
 */
function toObjectConflictLink(
  raw: components["schemas"]["ConflictObjectLink"],
): SyncObjectConflictLink {
  const record = conflictRecord(raw);
  return {
    provider_id: conflictString(record, "provider_id"),
    conflict_id: conflictString(record, "conflict_id"),
    provider_name: conflictString(record, "provider_name"),
  };
}

function toConflictField(raw: unknown): SyncConflictField {
  const field = conflictRecord(raw);
  const presence = (key: string): boolean | null => {
    const value = field[key];
    return typeof value === "boolean" ? value : null;
  };
  return {
    field: conflictString(field, "field"),
    localPresent: presence("local_present"),
    local: field.local,
    remotePresent: presence("remote_present"),
    remote: field.remote,
    masked: field.masked === true,
  };
}

/**
 * Keep only commands this build can label and send.
 *
 * An unknown token is removed from the offered set and marks the response
 * unsupported, so an older UI can never send an unlabelled command.
 */
function toAllowedDecisions(raw: components["schemas"]["Decision"][]): {
  allowed: SyncConflictDecision[];
  unsupported: boolean;
} {
  const allowed: SyncConflictDecision[] = [];
  let unsupported = false;
  for (const decision of raw as unknown[]) {
    if (typeof decision === "string" && (CONFLICT_DECISIONS as readonly string[]).includes(decision)) {
      allowed.push(decision as SyncConflictDecision);
    } else {
      unsupported = true;
    }
  }
  return { allowed, unsupported };
}

function toConflictDetail(raw: components["schemas"]["ConflictDetail"]): SyncConflictDetail {
  const decisions = toAllowedDecisions(raw.allowed_decisions);
  const binding = raw.binding && typeof raw.binding === "object"
    ? raw.binding as Record<string, unknown>
    : null;
  return {
    ...raw,
    baseline: raw.baseline.map(toConflictField),
    observation: raw.observation.map(toConflictField),
    bindingExists: binding !== null,
    externalId: binding && typeof binding.external_id === "string" && binding.external_id.length > 0
      ? binding.external_id
      : undefined,
    allowed_decisions: decisions.allowed,
    unsupportedDecision: decisions.unsupported,
  };
}

function toConflictPreview(raw: components["schemas"]["Preview"]): SyncConflictPreview {
  const decisions = toAllowedDecisions(raw.allowed_decisions);
  return {
    ...raw,
    observation: raw.observation.map(toConflictField),
    allowed_decisions: decisions.allowed,
    unsupportedDecision: decisions.unsupported,
  };
}

/** Unresolved (or explicitly resolved) conflicts visible in one source. */
export async function listSyncConflicts(query: {
  providerId: string;
  resolved?: boolean;
  limit?: number;
  offset?: number;
}, signal?: AbortSignal): Promise<SyncConflictSummary[]> {
  const transportQuery = {
    provider_id: query.providerId,
    resolved: query.resolved,
    limit: query.limit,
    offset: query.offset,
  };
  return unwrap(
    await apiClient.GET("/api/v1/sync/conflicts", {
      params: { query: transportQuery },
      signal,
    }),
  );
}

export async function getSyncConflict(
  providerId: string,
  id: string,
  signal?: AbortSignal,
): Promise<SyncConflictDetail> {
  const params = { path: { id }, query: { provider_id: providerId } };
  return toConflictDetail(unwrap(
    await apiClient.GET("/api/v1/sync/conflicts/{id}", { params, signal }),
  ));
}

/**
 * Sources and conflicts that record one inventory object, when the server has
 * confirmed pairs.
 *
 * The read is address-scoped: it names the canonical content-type token and the
 * object id, and never searches a provider's conflict list. A denied or failed
 * answer rejects, so the caller shows no link and makes no claim about
 * whether discrepancies exist.
 */
export async function getObjectConflictLink(
  objectType: string,
  objectId: string,
  signal?: AbortSignal,
): Promise<SyncObjectConflictLink[]> {
  const params = { query: { object_type: objectType, object_id: objectId } };
  const raw = unwrap(
    await apiClient.GET("/api/v1/sync/conflicts/object-link", { params, signal }),
  );
  if (!Array.isArray(raw)) {
    throw new Error("Invalid sync conflict link response");
  }
  return raw.map(toObjectConflictLink);
}

/**
 * Ask the server which decisions this principal may apply to this object now.
 *
 * The preview carries the token the decision must echo; the read-only detail is
 * not a substitute because it does not re-resolve the live state.
 */
export async function previewSyncConflict(
  providerId: string,
  id: string,
  signal?: AbortSignal,
): Promise<SyncConflictPreview> {
  const params = { path: { id }, query: { provider_id: providerId } };
  return toConflictPreview(unwrap(
    await apiClient.POST("/api/v1/sync/conflicts/{id}/preview", { params, signal }),
  ));
}

export async function decideSyncConflict(
  providerId: string,
  id: string,
  request: SyncConflictDecisionRequest,
): Promise<SyncConflictReceipt> {
  const params = { path: { id }, query: { provider_id: providerId } };
  return unwrap(
    await apiClient.POST("/api/v1/sync/conflicts/{id}/decisions", {
      params,
      body: request,
    }),
  );
}

// ── Pull schedules ───────────────────────────────────────

/**
 * The fields a pull-schedule detail may show.
 *
 * `principal_method` and the occurrence log are deliberately absent: the
 * schedule's principal binding and run history are backend-only state, and the
 * read-only surface exposes the schedule identity, not credentials or jobs.
 */
export interface SyncPullSchedule {
  id: string;
  providerId: string;
  mappingRef: string;
  cronExpression: string;
  timezone: string;
  enabled: boolean;
  nextRunAt?: string;
  lastRunAt?: string;
}

function toSyncPullSchedule(
  raw: components["schemas"]["PullScheduleResponse"],
): SyncPullSchedule {
  return {
    id: raw.id,
    providerId: raw.provider_id,
    mappingRef: raw.mapping_version,
    cronExpression: raw.cron_expression,
    timezone: raw.timezone,
    enabled: raw.enabled,
    nextRunAt: raw.next_run_at ?? undefined,
    lastRunAt: raw.last_run_at ?? undefined,
  };
}

/** One pull schedule by its own id; a denied or missing id surfaces as the API error. */
export async function getPullSchedule(id: string): Promise<SyncPullSchedule> {
  const raw = unwrap(
    await apiClient.GET("/api/v1/sync/pull-schedules/{id}", {
      params: { path: { id } },
    }),
  );
  return toSyncPullSchedule(raw.schedule);
}
