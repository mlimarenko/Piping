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

import {
  effectiveFieldRoots,
  getSampleRecord,
  getSourceCatalogue,
  isFieldPermitted,
  isReadable,
  listLocalInventoryResources,
  listMappingConfigurations,
  previewBoundSelection,
  previewProspectiveQemu,
  sourceCatalogueQueryKey,
  sourceFieldRoot,
  updateMappingConfiguration,
} from "./sync-mapping-api";
import { isRunnableMappingConfiguration } from "./sync-mapping-api";
import { ApiError, noReplayFetch } from "@/shared/api/client";

beforeEach(() => {
  Object.values(apiMocks).forEach((mock) => mock.mockReset());
});

it("passes the provider record, not its HTTP envelope, to the mapping editor", async () => {
  const record = { name: "Router A", status: null };
  apiMocks.GET.mockResolvedValue({ data: { model: "dcim.devices", record } });
  expect(await getSampleRecord("provider-1", "dcim.devices")).toEqual(record);
});

it.each([
  { model: "dcim.sites", record: { name: "Foreign sample" } },
  { model: "dcim.devices", record: null },
  { model: "dcim.devices", record: [] },
])("does not evaluate a different model or a malformed record", async sample => {
  apiMocks.GET.mockResolvedValue({ data: sample });
  await expect(getSampleRecord("provider-1", "dcim.devices")).rejects.toThrow();
});

it("requests bound selection by exact saved version and page, without a draft body", async () => {
  const id = "11111111-1111-4111-8111-111111111111:2";
  const page = {
    scope: "visible_bound_virtual_machines", mapping_version: id,
    limit: 25, offset: 50, total: 54, items: [],
  };
  const { signal } = new AbortController();
  apiMocks.POST.mockResolvedValue({ data: page });

  expect(await previewBoundSelection(id, { limit: 25, offset: 50 }, signal)).toBe(page);
  expect(apiMocks.POST).toHaveBeenCalledExactlyOnceWith(
    "/api/v1/sync/mapping-configurations/{id}/selection-preview",
    {
      params: { path: { id }, query: { limit: 25, offset: 50 } },
      cache: "no-store", signal, fetch: expect.any(Function),
    },
  );
  expect(apiMocks.GET).not.toHaveBeenCalled();
});

describe("previewProspectiveQemu", () => {
  const id = "11111111-1111-4111-8111-111111111111:2";
  const domainId = "22222222-2222-4222-8222-222222222222";
  const signal = new AbortController().signal;
  const create = {
    intent: "prospective_create", mapping_version: id, action: "create",
    source: { source_entity: "pve.qemu-vms", external_id: "100", domain_id: domainId },
    target_entity: "piping.inventory.virtualmachine", target_id: "33333333-3333-4333-8333-333333333333",
    plan_digest: "digest", blockers: [], fields: { name: "vm", vcpus: 2, memory: 4096 },
  };
  const blocked = {
    ...create, action: "blocked", target_id: null, plan_digest: null,
    fields: {}, blockers: [{ code: "field_mapping_missing", field: "cluster" }],
  };
  const reply = (value: unknown) => apiMocks.POST.mockResolvedValue({ data: JSON.stringify(value) });

  it("requests exactly the saved version and returns only safe display fields", async () => {
    reply({ ...create, fields: { ...create.fields, secret: "hidden", other: { name: "hidden" } } });
    expect(await previewProspectiveQemu(id, "100", signal)).toEqual({
      action: "create", domainId, fields: create.fields,
    });
    expect(apiMocks.POST).toHaveBeenCalledExactlyOnceWith(
      "/api/v1/sync/mapping-configurations/{id}/prospective-create-preview",
      { params: { path: { id } }, parseAs: "text", cache: "no-store", signal, fetch: noReplayFetch },
    );
    expect(apiMocks.GET).not.toHaveBeenCalled();
  });

  it("accepts native zero memory and an integral decimal CPU token", async () => {
    apiMocks.POST.mockResolvedValue({ data: JSON.stringify(create).replace(
      '"vcpus":2,"memory":4096', '"vcpus":2.0,"memory":0',
    ) });
    expect(await previewProspectiveQemu(id, "100", signal)).toEqual({
      action: "create", domainId, fields: { name: "vm", vcpus: 2, memory: 0 },
    });
  });

  it("accepts absent display fields without inventing values", async () => {
    reply({ ...create, fields: {} });
    expect(await previewProspectiveQemu(id, "100", signal)).toEqual({ action: "create", domainId, fields: {} });
  });

  it("omits explicit nullable native fields without substituting zero", async () => {
    reply({ ...create, fields: { name: "vm", memory: null, vcpus: null } });
    expect(await previewProspectiveQemu(id, "100", signal)).toEqual({
      action: "create", domainId, fields: { name: "vm" },
    });
  });

  it.each([["0.25", 0.25], ["1.50", 1.5], ["2.0", 2], ["9999.99", 9999.99]])(
    "accepts native CPU token %s",
    async (token, expected) => {
      apiMocks.POST.mockResolvedValue({ data: JSON.stringify(create).replace('"vcpus":2', `"vcpus":${token}`) });
      expect(await previewProspectiveQemu(id, "100", signal)).toEqual({
        action: "create", domainId, fields: { ...create.fields, vcpus: expected },
      });
    },
  );

  it.each(["9007199254740991.1", "9007199254740992", "0.251", "1.0000000000000001", "-1", "0", "10000", '"2"'])(
    "rejects invalid or inexact CPU token %s",
    async (value) => {
      apiMocks.POST.mockResolvedValue({ data: JSON.stringify(create).replace('"vcpus":2', `"vcpus":${value}`) });
      await expect(previewProspectiveQemu(id, "100", signal)).rejects.toThrow();
    },
  );

  it("returns value-free blockers", async () => {
    reply(blocked);
    expect(await previewProspectiveQemu(id, "100", signal)).toEqual({
      action: "blocked", domainId, blockers: [{ code: "field_mapping_missing", field: "cluster" }],
    });
  });

  it("removes system paths and digests while preserving blocker codes", async () => {
    reply({ ...blocked, blockers: [
      { code: "mapping_invalid", field: "mapping.fields.target.sha256:e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855" },
      { code: "field_mapping_missing", field: "mapping.fields.secret" },
      { code: "mapping_invalid", field: "unexpected:detail" },
      { code: "field_mapping_missing", field: "status" },
    ] });
    expect(await previewProspectiveQemu(id, "100", signal)).toEqual({
      action: "blocked", domainId, blockers: [
        { code: "mapping_invalid" },
        { code: "field_mapping_missing" },
        { code: "mapping_invalid" },
        { code: "field_mapping_missing", field: "status" },
      ],
    });
  });

  it.each([
    { ...create, intent: "other" },
    { ...create, mapping_version: `${id}0` },
    { ...create, source: { ...create.source, external_id: 100 } },
    { ...create, source: { ...create.source, source_entity: "pve.lxc" } },
    { ...create, source: { ...create.source, domain_id: "00000000-0000-0000-0000-000000000000" } },
    { ...create, target_entity: "dcim.device" },
    { ...create, target_entity: "virtualization.virtualmachine" },
    { ...create, fields: { name: { value: "private" } } },
    { ...create, fields: { name: null } },
    { ...create, fields: { memory: -1 } },
    { ...create, fields: { memory: 9007199254740992 } },
    { ...create, target_id: "00000000-0000-0000-0000-000000000000" },
    { ...create, plan_digest: " " },
    { ...create, blockers: [{ code: "blocked" }] },
    { ...blocked, fields: { memory: 9007199254740992 } },
    { ...blocked, target_id: create.target_id },
    { ...blocked, plan_digest: "digest" },
    { ...blocked, blockers: [] },
    { ...blocked, blockers: [{ code: "blocked", value: "private" }] },
    { ...blocked, blockers: [{ code: "raw secret text" }] },
    { ...blocked, blockers: [{ code: "blocked", field: { raw: "private" } }] },
  ])("rejects inconsistent or value-bearing wire responses", async (response) => {
    reply(response);
    await expect(previewProspectiveQemu(id, "100", signal)).rejects.toThrow();
  });

  it("preserves HTTP ApiError", async () => {
    const error = new ApiError({ status: 403, message: "denied" });
    apiMocks.POST.mockResolvedValue({ error });
    await expect(previewProspectiveQemu(id, "100", signal)).rejects.toBe(error);
  });
});

it("does not write a null selector when saving an unrelated mapping change", async () => {
  const id = "11111111-1111-4111-8111-111111111111:2";
  apiMocks.PATCH.mockResolvedValue({
    data: JSON.stringify({ id, name: "Renamed", absence_policy: "delete_source_owned", selection: { filters: {} }, entity_mappings: [] }),
  });
  const saved = await updateMappingConfiguration(id, { name: "Renamed" });
  expect(saved.selection).toEqual({ filters: {} });
  expect(saved.absence_policy).toBe("delete_source_owned");
  expect(apiMocks.PATCH).toHaveBeenCalledExactlyOnceWith("/api/v1/sync/mapping-configurations/{id}", {
    params: { path: { id } }, body: { name: "Renamed" }, parseAs: "text", fetch: noReplayFetch,
  });
});

describe("listMappingConfigurations", () => {
  it("can request the canonical unscoped list", async () => {
    apiMocks.GET.mockResolvedValue({
      data: {
        items: [],
        total: 0,
        limit: 500,
        offset: 0,
      },
    });

    await listMappingConfigurations({ limit: 500, offset: 0 });

    expect(apiMocks.GET).toHaveBeenCalledWith("/api/v1/sync/mapping-configurations", {
      params: {
        query: {
          provider_id: undefined,
          logical_id: undefined,
          search: undefined,
          direction: undefined,
          sort: undefined,
          order: undefined,
          limit: 500,
          offset: 0,
        },
      },
    });
  });

  it("forwards standardized search, enum filter, and sort params", async () => {
    apiMocks.GET.mockResolvedValue({
      data: {
        items: [],
        total: 0,
        limit: 500,
        offset: 0,
      },
    });

    await listMappingConfigurations({
      provider_id: "provider-1",
      search: "cash registers",
      direction: ["pull", "bidirectional"],
      sort: "versions",
      order: "desc",
      limit: 500,
      offset: 0,
    });

    expect(apiMocks.GET).toHaveBeenCalledWith("/api/v1/sync/mapping-configurations", {
      params: {
        query: {
          provider_id: "provider-1",
          logical_id: undefined,
          search: "cash registers",
          direction: "pull,bidirectional",
          sort: "versions",
          order: "desc",
          limit: 500,
          offset: 0,
        },
      },
    });
  });

  it("forwards logical_id when drilling into a single mapping group", async () => {
    apiMocks.GET.mockResolvedValue({
      data: {
        items: [],
        total: 0,
        limit: 50,
        offset: 0,
      },
    });

    await listMappingConfigurations({
      provider_id: "provider-1",
      logical_id: "11111111-1111-4111-8111-111111111111",
      sort: "versions",
      order: "asc",
      limit: 50,
      offset: 0,
    });

    expect(apiMocks.GET).toHaveBeenCalledWith("/api/v1/sync/mapping-configurations", {
      params: {
        query: {
          provider_id: "provider-1",
          logical_id: "11111111-1111-4111-8111-111111111111",
          search: undefined,
          direction: undefined,
          sort: "versions",
          order: "asc",
          limit: 50,
          offset: 0,
        },
      },
    });
  });
});

describe("isRunnableMappingConfiguration", () => {
  const runnable = {
    status: "active" as const,
    direction: "pull" as const,
    conflict_mode: "source_wins" as const,
    target: { kind: "local_inventory" as const },
  };

  it("accepts only the supported pull-into-local shape", () => {
    expect(isRunnableMappingConfiguration(runnable)).toBe(true);
  });

  it("rejects a provider target rather than assuming the local inventory", () => {
    expect(
      isRunnableMappingConfiguration({
        ...runnable,
        target: { kind: "provider", provider_id: "11111111-1111-4111-8111-111111111111" },
      }),
    ).toBe(false);
  });

  it("rejects a draft version, a push direction and a non-source-wins mode", () => {
    expect(isRunnableMappingConfiguration({ ...runnable, status: "draft" })).toBe(false);
    expect(isRunnableMappingConfiguration({ ...runnable, retired_at: "2026-11-16T09:30:00Z" })).toBe(false);
    expect(isRunnableMappingConfiguration({ ...runnable, direction: "push" })).toBe(false);
    expect(isRunnableMappingConfiguration({ ...runnable, conflict_mode: "target_wins" })).toBe(false);
  });
});

describe("local inventory target catalogue", () => {
  it("projects the catalogue resources and their typed fields", async () => {
    apiMocks.GET.mockResolvedValue({
      data: {
        resources: [
          {
            source_entity: "dcim.devices",
            target_entity: "devices",
            fields: [
              { name: "name", field_type: "string", required: true },
              { name: "serial", field_type: "string", required: false },
            ],
          },
        ],
        provider_enabled: true,
      },
    });

    const catalogue = await listLocalInventoryResources("provider-1");

    expect(apiMocks.GET).toHaveBeenCalledWith(
      "/api/v1/sync/targets/local-inventory/resources",
      { params: { query: { provider_id: "provider-1" } } },
    );
    expect(catalogue.providerEnabled).toBe(true);
    expect(catalogue.resources).toEqual([
      {
        sourceEntity: "dcim.devices",
        targetEntity: "devices",
        fields: [
          { name: "name", fieldType: "string", required: true },
          { name: "serial", fieldType: "string", required: false },
        ],
      },
    ]);
  });

});

describe("provider source catalogue", () => {
  const cataloguePayload = {
    catalogue: {
      coverage: "partial",
      resources: [
        {
          entity: "dcim.cables",
          event_model: null,
          operations: ["read_page", "create"],
          unmapped_operations: ["trace"],
          fields: [
            { name: "label", value: { kind: "scalar", scalar: "text" }, required: true, nullable: false, read_only: false, unit: null, description: "" },
            { name: "custom_secret", value: { kind: "scalar", scalar: "text" }, required: false, nullable: true, read_only: true, unit: null, description: "" },
          ],
        },
      ],
    },
    capabilities: [{ entity: "dcim.cables", operations: ["read_page"], fields: ["label"] }],
    rule_applied: false,
  };

  it("keeps provider, direction and authorization scope in one catalogue identity", () => {
    expect(sourceCatalogueQueryKey("provider-1", "pull", "scope:a")).toEqual([
      "sync", "source-catalogue", "provider-1", "pull", "scope:a",
    ]);
    // A different principal or direction is a different entry, never a hit.
    expect(sourceCatalogueQueryKey("provider-1", "pull", "scope:b")).not.toEqual(
      sourceCatalogueQueryKey("provider-1", "pull", "scope:a"),
    );
    expect(sourceCatalogueQueryKey("provider-1", "push", "scope:a")).not.toEqual(
      sourceCatalogueQueryKey("provider-1", "pull", "scope:a"),
    );
  });

  it("reads metadata and the effective capability for the requested direction", async () => {
    apiMocks.GET.mockResolvedValue({ data: cataloguePayload });

    const catalogue = await getSourceCatalogue("provider-1", "push");

    expect(apiMocks.GET).toHaveBeenCalledWith("/api/v1/providers/{id}/source-catalogue", {
      params: { path: { id: "provider-1" }, query: { direction: "push" } },
    });
    expect(catalogue.coverage).toBe("partial");
    expect(catalogue.resources[0]?.unmappedOperations).toEqual(["trace"]);
    // declared operations stay evidence, the grant comes from capabilities
    expect(catalogue.resources[0]?.operations).toEqual(["read_page", "create"]);
    expect(isReadable(catalogue, "dcim.cables")).toBe(true);
    expect(effectiveFieldRoots(catalogue, "dcim.cables")).toEqual(["label"]);
  });

  it("authorises a nested path by its granted root only", async () => {
    apiMocks.GET.mockResolvedValue({
      data: {
        ...cataloguePayload,
        capabilities: [{ entity: "dcim.cables", operations: ["read_page"], fields: ["primary_ip4"] }],
      },
    });
    const catalogue = await getSourceCatalogue("provider-1");

    expect(sourceFieldRoot("primary_ip4.address")).toBe("primary_ip4");
    expect(sourceFieldRoot("interfaces[0].name")).toBe("interfaces");
    expect(isFieldPermitted(catalogue, "dcim.cables", "primary_ip4.address")).toBe(true);
    expect(isFieldPermitted(catalogue, "dcim.cables", "custom_secret")).toBe(false);
    expect(isFieldPermitted(catalogue, "dcim.cables", "primary_ip4_extra")).toBe(false);
  });

  it.each([
    { operations: [] },
    { operations: ["create"] },
    { operations: ["update"] },
  ])("does not turn field grants without read operations into read permission: $operations", async ({ operations }) => {
    apiMocks.GET.mockResolvedValue({
      data: {
        ...cataloguePayload,
        capabilities: [{ entity: "dcim.cables", operations, fields: ["label"] }],
      },
    });
    const catalogue = await getSourceCatalogue("provider-1");

    expect(isReadable(catalogue, "dcim.cables")).toBe(false);
    expect(effectiveFieldRoots(catalogue, "dcim.cables")).toEqual([]);
    expect(isFieldPermitted(catalogue, "dcim.cables", "label")).toBe(false);
  });
});
