import { beforeEach, describe, expect, it, vi } from "vitest";

const apiMocks = vi.hoisted(() => ({
  DELETE: vi.fn(),
  GET: vi.fn(),
  POST: vi.fn(),
  PATCH: vi.fn(),
}));

vi.mock("@/shared/api/client", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    apiClient: apiMocks,
    unwrap: (result: { data?: unknown; error?: unknown }) => {
      if (result.error) {
        if (result.error instanceof Error) throw result.error;
        throw new Error(typeof result.error === "string" ? result.error : "API mock error");
      }
      return result.data;
    },
  };
});

import { ApiError, noReplayFetch } from "@/shared/api/client";
import {
  createProvider,
  createSyncJob,
  deleteProvider,
  getLatestSyncJob,
  getProvider,
  getSyncJob,
  listProviders,
  updateProvider,
  updateSourcePrincipal,
  validateProvider,
} from "./sync-api";

const SOURCE = {
  id: "01a0f419-0000-4000-8000-000000000001",
  name: "Printum NetBox",
  provider_type: "netbox",
  config: { base_url: "http://172.31.0.1:18001" },
  is_enabled: true,
  secret_fields: [{ field_key: "api_token", has_value: true, enabled: true }],
};

beforeEach(() => {
  Object.values(apiMocks).forEach((mock) => mock.mockReset());
});

describe("listProviders projection", () => {
  it("maps secret-field presence and never invents transport state", async () => {
    apiMocks.GET.mockResolvedValue({
      data: { items: [SOURCE], total: 1, limit: 25, offset: 0 },
    });

    const page = await listProviders({ limit: 25, offset: 0 });
    const provider = page.items[0];

    expect(provider?.secretFields).toEqual([
      { fieldKey: "api_token", hasValue: true, enabled: true },
    ]);
    // The wire carries no per-provider status/last-sync/last-error; the UI must
    // not fabricate them.
    expect(provider).not.toHaveProperty("status");
    expect(provider).not.toHaveProperty("lastSync");
    expect(provider).not.toHaveProperty("lastError");
  });
});

describe("getProvider", () => {
  it("does not substitute a different source for the requested ID", async () => {
    const requested = "92834059-c39f-4b2d-aaf2-b8494920b471";
    apiMocks.GET.mockResolvedValue({ data: SOURCE });

    await expect(getProvider(requested)).rejects.toThrow("Invalid sync source response");
    expect(apiMocks.GET).toHaveBeenCalledWith("/api/v1/providers/{id}", {
      params: { path: { id: requested } },
    });
  });
});

describe("updateProvider", () => {
  it("sends only the provided config patch so the backend merge keeps the stored token", async () => {
    apiMocks.PATCH.mockResolvedValue({ data: SOURCE });

    await updateProvider(SOURCE.id, { config: { base_url: "http://new.example.com" } });

    expect(apiMocks.PATCH).toHaveBeenCalledWith("/api/v1/providers/{id}", {
      params: { path: { id: SOURCE.id } },
      body: {
        name: undefined,
        config: { base_url: "http://new.example.com" },
        is_enabled: undefined,
      },
      // Every addressed provider write is no-replay: a plain enable/name toggle
      // included, so a refreshed cookie never resends it automatically.
      fetch: noReplayFetch,
    });
  });

  it("accepts an abort signal for the no-replay write", async () => {
    apiMocks.PATCH.mockResolvedValue({ data: SOURCE });
    const controller = new AbortController();

    await updateProvider(SOURCE.id, { enabled: false }, controller.signal);

    expect(apiMocks.PATCH).toHaveBeenCalledWith("/api/v1/providers/{id}", {
      params: { path: { id: SOURCE.id } },
      body: { name: undefined, config: undefined, is_enabled: false },
      fetch: noReplayFetch,
      signal: controller.signal,
    });
  });
});

describe("createProvider", () => {
  it("sends typed config and disables session replay for the credential write", async () => {
    apiMocks.POST.mockResolvedValue({ data: SOURCE });

    await createProvider({
      providerId: "proxmox",
      name: "PVE lab",
      config: { base_url: "https://pve.example.com:8006", token_identity: "pve@pam!ro", ssl_verify: true, api_token: "secret" },
      enabled: false,
    });

    expect(apiMocks.POST).toHaveBeenCalledWith("/api/v1/providers", {
      body: {
        provider_type: "proxmox",
        name: "PVE lab",
        config: { base_url: "https://pve.example.com:8006", token_identity: "pve@pam!ro", ssl_verify: true, api_token: "secret" },
        is_enabled: false,
      },
      fetch: noReplayFetch,
    });
  });
});

describe("getLatestSyncJob", () => {
  it("projects the latest job from the bounded provider-scoped endpoint", async () => {
    apiMocks.GET.mockResolvedValue({
      data: {
        id: "job-1",
        status: "completed",
        started_at: "2026-02-01T00:00:00Z",
        finished_at: "2026-02-01T00:01:00Z",
        stats: { created: 3 },
      },
    });

    const job = await getLatestSyncJob(SOURCE.id);

    expect(apiMocks.GET).toHaveBeenCalledWith("/api/v1/sync/jobs/latest", {
      params: { query: { provider_id: SOURCE.id } },
    });
    expect(job).toEqual({
      id: "job-1",
      status: "completed",
      startedAt: "2026-02-01T00:00:00Z",
      finishedAt: "2026-02-01T00:01:00Z",
      stats: { created: 3 },
    });
  });

  it("treats the API's own not-found answer as an empty state, not a failure", async () => {
    apiMocks.GET.mockResolvedValue({
      error: new ApiError({
        status: 404,
        code: "NOT_FOUND",
        message: "No sync job for provider",
      }),
    });

    await expect(getLatestSyncJob(SOURCE.id)).resolves.toBeNull();
  });

  it("keeps a bare 404 an error, so a runtime without the route is not read as an empty history", async () => {
    apiMocks.GET.mockResolvedValue({
      error: new ApiError({ status: 404, message: "Not Found" }),
    });

    await expect(getLatestSyncJob(SOURCE.id)).rejects.toBeInstanceOf(ApiError);
  });
});

describe("run coverage projection", () => {
  it("carries the state and reasons the run persisted, and a real zero", async () => {
    apiMocks.GET.mockResolvedValue({
      data: {
        id: "job-1",
        status: "completed",
        started_at: "2026-02-01T00:00:00Z",
        finished_at: "2026-02-01T00:01:00Z",
        stats: { extracted: 0 },
        coverage: { state: "partial", reasons: ["access_denied", "read_not_completed"] },
      },
    });

    const job = await getLatestSyncJob(SOURCE.id);

    expect(job?.coverage).toEqual({
      state: "partial",
      reasons: ["access_denied", "read_not_completed"],
    });
    expect(job?.stats).toEqual({ extracted: 0 });
  });

  it("accepts the closed reason for a previously known record that was not observed", async () => {
    apiMocks.GET.mockResolvedValue({
      data: {
        id: "job-1",
        status: "completed",
        stats: {},
        coverage: { state: "partial", reasons: ["source_record_not_observed"] },
      },
    });

    const job = await getLatestSyncJob(SOURCE.id);

    expect(job?.coverage).toEqual({
      state: "partial",
      reasons: ["source_record_not_observed"],
    });
  });

  it("leaves a run without coverage unreported instead of calling it unknown", async () => {
    apiMocks.GET.mockResolvedValue({
      data: { id: "job-1", status: "completed", stats: {} },
    });

    const job = await getLatestSyncJob(SOURCE.id);

    expect(job?.coverage).toBeUndefined();
  });

  it("rejects a coverage value outside the closed vocabulary", async () => {
    apiMocks.GET.mockResolvedValue({
      data: {
        id: "job-1",
        status: "completed",
        stats: {},
        coverage: { state: "mostly", reasons: [] },
      },
    });

    await expect(getLatestSyncJob(SOURCE.id)).rejects.toThrow(/coverage/);
  });
});

describe("run census projection", () => {
  const RUN_ID = "01a23748-916b-77f7-af27-29221b70f6b5";
  const OBSERVED_AT = "2026-01-12T00:02:00Z";
  const run = (census: unknown) => ({
    data: {
      id: "job-7", provider_id: SOURCE.id, mapping_version: "cfg-1:3", status: "completed",
      started_at: "2026-01-12T00:00:00Z", finished_at: OBSERVED_AT, stats: {}, census,
    },
  });

  it("keeps an earlier read as history when the current area is unknown", async () => {
    apiMocks.GET.mockResolvedValue(run({
      state: "unavailable",
      historical: { provider_id: SOURCE.id, mapping_version: "cfg-1:3", observed_at: OBSERVED_AT, run_id: RUN_ID },
    }));

    const job = await getSyncJob("job-7");

    // The current area is unknown, not "none", and the past read is carried
    // separately rather than merged into it.
    expect(job.census).toEqual({
      state: "unavailable",
      historical: { observedAt: OBSERVED_AT, mappingVersion: "cfg-1:3", runId: RUN_ID },
    });
  });

  it.each([
    { provider_id: "01a0f419-0000-4000-8000-000000000002", mapping_version: "cfg-1:3" },
    { provider_id: SOURCE.id, mapping_version: "cfg-1:2" },
  ])("does not borrow a past observation of another area ($provider_id / $mapping_version)", async (scope) => {
    apiMocks.GET.mockResolvedValue(run({
      state: "unavailable",
      historical: { ...scope, observed_at: OBSERVED_AT, run_id: RUN_ID },
    }));

    const job = await getSyncJob("job-7");

    expect(job.census).toEqual({ state: "unavailable" });
  });

  it("does not read a none that still carries a past read as a proven absence", async () => {
    apiMocks.GET.mockResolvedValue(run({
      state: "none",
      historical: { provider_id: SOURCE.id, mapping_version: "cfg-1:3", observed_at: OBSERVED_AT, run_id: RUN_ID },
    }));

    const job = await getSyncJob("job-7");

    expect(job.census).toEqual({
      state: "unavailable",
      historical: { observedAt: OBSERVED_AT, mappingVersion: "cfg-1:3", runId: RUN_ID },
    });
  });

  it.each([
    { provider_id: SOURCE.id, mapping_version: "cfg-1:3", observed_at: OBSERVED_AT, run_id: "not-a-run-id" },
    { provider_id: SOURCE.id, mapping_version: "cfg-1:3", observed_at: "invalid timestamp", run_id: RUN_ID },
  ])("drops an unusable past observation instead of inventing a link", async (historical) => {
    apiMocks.GET.mockResolvedValue(run({ state: "unavailable", historical }));

    const job = await getSyncJob("job-7");

    expect(job.census).toEqual({ state: "unavailable" });
  });

  it("keeps the current observation and its earlier one apart", async () => {
    const currentAt = "2026-02-01T00:01:00Z";
    apiMocks.GET.mockResolvedValue(run({
      state: "confirmed",
      observation: { provider_id: SOURCE.id, mapping_version: "cfg-1:3", observed_at: currentAt, run_id: RUN_ID },
      historical: { provider_id: SOURCE.id, mapping_version: "cfg-1:3", observed_at: OBSERVED_AT, run_id: "d8f6e047-6b81-46ac-858c-f26c58030256" },
    }));

    const job = await getSyncJob("job-7");

    expect(job.census).toEqual({
      state: "confirmed", observedAt: currentAt, mappingVersion: "cfg-1:3", runId: RUN_ID,
      historical: { observedAt: OBSERVED_AT, mappingVersion: "cfg-1:3", runId: "d8f6e047-6b81-46ac-858c-f26c58030256" },
    });
  });
});

describe("getSyncJob", () => {
  it.each([
    { included: 1, excluded: 0 },
    { included: -1, excluded: 0, unknown: 0 },
    { included: Number.MAX_SAFE_INTEGER + 1, excluded: 0, unknown: 0 },
    { included: 1, excluded: 0, unknown: 0, pending: 2 },
  ])("omits an incomplete or unsupported selection outcome (%o)", async selection => {
    apiMocks.GET.mockResolvedValue({ data: {
      id: "job-7", provider_id: SOURCE.id, mapping_version: "cfg-1:3", status: "completed",
      stats: { committed: 1 }, selection,
    } });
    const run = await getSyncJob("job-7");
    expect(run.selection).toBeUndefined();
    expect(run.stats).toEqual({ committed: 1 });
  });

  it("reads one run by id together with its owning provider and coverage", async () => {
    apiMocks.GET.mockResolvedValue({
      data: {
        id: "job-7",
        provider_id: SOURCE.id,
        mapping_version: "cfg-1:3",
        status: "completed",
        started_at: "2026-02-01T00:00:00Z",
        finished_at: "2026-02-01T00:02:00Z",
        stats: { committed: 0 },
        coverage: { state: "complete", reasons: [] },
      },
    });

    const run = await getSyncJob("job-7");

    expect(apiMocks.GET).toHaveBeenCalledWith("/api/v1/sync/jobs/{id}", {
      params: { path: { id: "job-7" } },
    });
    expect(run).toMatchObject({
      id: "job-7",
      providerId: SOURCE.id,
      mappingVersion: "cfg-1:3",
      status: "completed",
      coverage: { state: "complete", reasons: [] },
    });
    expect(run.stats).toEqual({ committed: 0 });
  });

  it("keeps a missing run an error instead of an empty result", async () => {
    apiMocks.GET.mockResolvedValue({
      error: new ApiError({ status: 404, code: "NOT_FOUND", message: "Sync job not found" }),
    });

    await expect(getSyncJob("job-x")).rejects.toBeInstanceOf(ApiError);
  });

  it("does not display a different run under the requested run ID", async () => {
    apiMocks.GET.mockResolvedValue({
      data: { id: "different-job", status: "completed", provider_id: SOURCE.id, mapping_version: "cfg-1:3" },
    });

    await expect(getSyncJob("job-7")).rejects.toThrow("Invalid sync run response");
  });
});

describe("validateProvider", () => {
  it("confirms the connection only on an explicit successful validation", async () => {
    apiMocks.POST.mockResolvedValue({
      data: { id: SOURCE.id, provider_type: "netbox", valid: true },
    });

    await expect(validateProvider(SOURCE.id)).resolves.toMatchObject({ ok: true });
  });

  it("does not report a 200 without `valid` as reachable", async () => {
    apiMocks.POST.mockResolvedValue({
      data: { id: SOURCE.id, provider_type: "netbox" },
    });

    const result = await validateProvider(SOURCE.id);

    expect(result.ok).toBe(false);
  });
});

describe("single no-replay write path for one source", () => {
  const providerBody = { providerId: "proxmox", name: "PVE", config: {}, enabled: false };
  const providerRaw = { data: SOURCE };
  const cases: Array<{
    name: string;
    call: (signal: AbortSignal) => Promise<unknown>;
    mock: "POST" | "PATCH" | "DELETE";
    url: string;
    response: { data?: unknown };
  }> = [
    { name: "create", mock: "POST", url: "/api/v1/providers", response: providerRaw, call: (signal) => createProvider(providerBody, signal) },
    { name: "update", mock: "PATCH", url: "/api/v1/providers/{id}", response: providerRaw, call: (signal) => updateProvider(SOURCE.id, { enabled: false }, signal) },
    { name: "delete", mock: "DELETE", url: "/api/v1/providers/{id}", response: { data: undefined }, call: (signal) => deleteProvider(SOURCE.id, signal) },
    { name: "run", mock: "POST", url: "/api/v1/sync/jobs", response: { data: { id: "job-1", provider_id: SOURCE.id, mapping_version: "cfg:1", status: "queued", stats: {} } }, call: (signal) => createSyncJob(SOURCE.id, "cfg:1", signal) },
    { name: "principal", mock: "PATCH", url: "/api/v1/providers/{id}/service-principal", response: { data: { service_principal_id: "p", domain_id: "d", status: "disabled", can_update: true } }, call: (signal) => updateSourcePrincipal(SOURCE.id, { status: "disabled" }, signal) },
  ];

  it.each(cases)("$name goes no-replay with its signal", async ({ call, mock, url, response }) => {
    apiMocks[mock].mockResolvedValue(response);
    const controller = new AbortController();

    await call(controller.signal);

    const options = apiMocks[mock].mock.calls[0]?.[1] as Record<string, unknown>;
    expect(apiMocks[mock]).toHaveBeenCalledWith(url, expect.objectContaining({
      fetch: noReplayFetch,
      signal: controller.signal,
    }));
    expect(options.fetch).toBe(noReplayFetch);
  });
});
