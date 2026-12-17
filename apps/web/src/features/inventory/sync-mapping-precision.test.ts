import { afterEach, beforeEach, expect, it, vi } from "vitest";

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("VITE_API_BASE_URL", window.location.origin);
  const NativeRequest = Request;
  vi.stubGlobal("Request", class extends NativeRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(typeof input === "string" && input.startsWith("/") ? new URL(input, window.location.origin) : input, init);
    }
  });
});
afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); });

it("round-trips include equals and exclude contains alongside opaque predicates", async () => {
  vi.resetModules();
  const raw = `{"id":"rule:1","logical_id":"rule","name":"Rule","version":1,"is_latest":true,"provider_id":"provider","target":{"kind":"local_inventory"},"status":"active","direction":"pull","conflict_mode":"source_wins","absence_policy":"retain_and_report","entity_mappings":[{"id":"entity","source_entity":"devices","target_entity":"Devices","enabled":true,"field_mappings":[]}],"created_at":"2026-01-01","in_flight_job_count":0,"selection":{"filters":{"devices":{"include_ids":["one"],"exclude_ids":["two"],"include":[{"field":"opaque","equals":9007199254740991.1}]},"sites":{"exclude":[{"field":"name","equals":"other"}]}}}}`;
  let document = raw;
  let outgoing = "";
  const NativeRequest = Request;
  vi.stubGlobal("Request", class extends NativeRequest {
    constructor(input: RequestInfo | URL, init?: RequestInit) {
      super(typeof input === "string" && input.startsWith("/") ? new URL(input, "http://localhost") : input, init);
    }
  });
  vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
    if (request.method === "PATCH") {
      outgoing = await request.text();
      const parse = JSON.parse as unknown as (text: string, reviver: (key: string, value: unknown, context: { source: string }) => unknown) => { selection: unknown };
      const rawJSON = (JSON as unknown as { rawJSON: (value: string) => unknown }).rawJSON;
      const payload = parse(outgoing, (_key, value, context) => typeof value === "number" ? rawJSON(context.source) : value);
      document = JSON.stringify({ ...JSON.parse(raw), selection: payload.selection });
    }
    return new Response(document, { headers: { "content-type": "application/json" } });
  }));
  const { getMappingConfiguration, updateMappingConfiguration } = await import("./sync-mapping-api");
  const saved = await getMappingConfiguration("rule:1");
  const selection = saved.selection!;
  await updateMappingConfiguration("rule:1", { selection: { ...selection, filters: {
    ...selection.filters,
    devices: { ...selection.filters!.devices, include: [
      ...selection.filters!.devices!.include!, { field: "name", equals: "edge" },
    ], exclude: [{ field: "tags", contains: "retired" }] },
  } } });
  expect(outgoing).toContain('"equals":9007199254740991.1');
  const body = JSON.parse(outgoing);
  expect(body.selection.filters.devices).toMatchObject({
    include_ids: ["one"], exclude_ids: ["two"],
    include: [expect.any(Object), { field: "name", equals: "edge" }],
    exclude: [{ field: "tags", contains: "retired" }],
  });
  let reloaded = await getMappingConfiguration("rule:1");
  expect(JSON.stringify(reloaded.selection)).toContain('"equals":9007199254740991.1');
  expect(reloaded.selection?.filters?.sites).toEqual({ exclude: [{ field: "name", equals: "other" }] });
  // Remove a supported condition after a fresh read; only the new selection goes on the wire.
  outgoing = "";
  const current = reloaded.selection!;
  await updateMappingConfiguration("rule:1", { selection: { ...current, filters: {
    ...current.filters, devices: { ...current.filters!.devices, exclude: [] },
  } } });
  const exact = (JSON.parse as unknown as (text: string, reviver: (key: string, value: unknown, context: { source: string }) => unknown) => unknown)(
    outgoing,
    (_key, value, context) => typeof value === "number" ? (JSON as unknown as { rawJSON: (v: string) => unknown }).rawJSON(context.source) : value,
  );
  expect(exact).toEqual({ selection: { filters: {
    devices: {
      include_ids: ["one"], exclude_ids: ["two"],
      include: [
        { field: "opaque", equals: (JSON as unknown as { rawJSON: (v: string) => unknown }).rawJSON("9007199254740991.1") },
        { field: "name", equals: "edge" },
      ], exclude: [],
    },
    sites: { exclude: [{ field: "name", equals: "other" }] },
  } } });
  reloaded = await getMappingConfiguration("rule:1");
  expect(reloaded.selection?.filters?.devices?.exclude).toEqual([]);
  expect(JSON.stringify(reloaded.selection)).toContain('"equals":9007199254740991.1');
});

it("preserves wire number lexemes when editing another resource's IDs", async () => {
  const raw = `{"id":"rule:1","logical_id":"rule","name":"Rule","version":1,"is_latest":true,"provider_id":"provider","target":{"kind":"local_inventory"},"status":"active","direction":"pull","conflict_mode":"source_wins","absence_policy":"retain_and_report","entity_mappings":[],"created_at":"2026-01-01","in_flight_job_count":0,"selection":{"filters":{"devices":{"include":[{"field":"a","equals":9007199254740991.1},{"field":"b","equals":9007199254740993},{"field":"c","equals":1.0},{"field":"d","equals":1e3},{"field":"opaque","equals":{"nested":[0.0000000000000000001]}}]},"sites":{"include_ids":["one"]}}}}`;
  let outgoing = "";
  const fetch = vi.fn(async (request: Request) => {
    if (request.method === "PATCH") outgoing = await request.text();
    return new Response(raw, { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  const { getMappingConfiguration, updateMappingConfiguration, createMappingConfiguration } = await import("./sync-mapping-api");
  const saved = await getMappingConfiguration("rule:1");
  expect(saved.selection_numbers_exact).toBe(true);
  const selection = saved.selection!;
  const updated = await updateMappingConfiguration("rule:1", {
    selection: { ...selection, filters: { ...selection.filters, sites: { include_ids: ["one", "two"], include: [{ field: "rank", equals: 42 }] } } },
  });
  expect(outgoing).toContain('"equals":9007199254740991.1');
  expect(outgoing).toContain('"equals":9007199254740993');
  expect(outgoing).toContain('"equals":1.0');
  expect(outgoing).toContain('"equals":1e3');
  expect(outgoing).toContain('"nested":[0.0000000000000000001]');
  expect(outgoing).toContain('"include_ids":["one","two"]');
  expect(outgoing).toContain('"equals":42');
  expect(JSON.stringify(updated.selection)).toContain('"equals":9007199254740991.1');
  const created = await createMappingConfiguration({
    logical_id: "rule", name: "Rule", provider_id: "provider", target: { kind: "local_inventory" },
    direction: "pull", conflict_mode: "source_wins", entity_mappings: [],
  });
  expect(JSON.stringify(created.selection)).toContain('"equals":1e3');
});

it("creates a new numeric literal mapping without a precision block", async () => {
  let outgoing = "";
  const fetch = vi.fn((request: Request) => {
    if (request.method === "POST") outgoing = request.body ? "has-body" : "";
    return Promise.resolve(new Response(mappingWire(TWO_MAPPINGS), { headers: { "content-type": "application/json" } }));
  });
  vi.stubGlobal("fetch", fetch);
  const { createMappingConfiguration } = await import("./sync-mapping-api");
  await createMappingConfiguration({
    logical_id: "rule", name: "Rule", provider_id: "provider", target: { kind: "local_inventory" },
    direction: "pull", conflict_mode: "source_wins",
    entity_mappings: [{ enabled: true, id: "entity-a", source_entity: "virtualization.virtual-machines", target_entity: "piping.inventory.virtualmachine", field_mappings: [{ enabled: true, id: "f", source_field: "vcpus", target_field: "vcpus", forward_transform: { operator: "literal", args: { value: 42, value_type: "number" } }, reverse_transform: null }] }],
  });
  expect(outgoing).toBe("has-body");
});

it("keeps response errors as API errors when reading text", async () => {
  vi.stubGlobal("fetch", vi.fn(() => Promise.resolve(Response.json({ message: "Forbidden" }, { status: 403 }))));
  const { getMappingConfiguration } = await import("./sync-mapping-api");
  await expect(getMappingConfiguration("rule:1")).rejects.toMatchObject({ status: 403 });
});

it.each(["rawJSON", "parse context"])("marks numeric selection as inexact without %s", async missing => {
  const nativeJSON = JSON;
  const fallbackJSON = Object.create(nativeJSON) as typeof JSON;
  if (missing === "rawJSON") Object.defineProperty(fallbackJSON, "rawJSON", { value: undefined });
  else fallbackJSON.parse = (text, reviver) => nativeJSON.parse(text, reviver && function (key, value: unknown) {
    return reviver.call(this, key, value);
  });
  vi.stubGlobal("JSON", fallbackJSON);
  const raw = `{"id":"rule:1","logical_id":"rule","name":"Rule","version":1,"is_latest":true,"provider_id":"provider","target":{"kind":"local_inventory"},"status":"active","direction":"pull","conflict_mode":"source_wins","absence_policy":"retain_and_report","entity_mappings":[],"created_at":"2026-01-01","in_flight_job_count":0,"selection":{"filters":{"devices":{"include":[{"field":"a","equals":9007199254740991.1}]}}}}`;
  let outgoing = "";
  vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
    if (request.method === "PATCH") outgoing = await request.text();
    return new Response(raw, { headers: { "content-type": "application/json" } });
  }));
  const { getMappingConfiguration, updateMappingConfiguration } = await import("./sync-mapping-api");
  const saved = await getMappingConfiguration("rule:1");
  expect(saved.selection_numbers_exact).toBe(false);
  await updateMappingConfiguration("rule:1", { name: "Renamed" });
  expect(JSON.parse(outgoing)).toEqual({ name: "Renamed" });
});

it.each(["POST", "PATCH", "DELETE"] as const)("returns the original denial without repeating a mapping %s after refresh", async method => {
  const attempts: string[] = [];
  vi.stubGlobal("fetch", (request: Request) => {
    if (new URL(request.url).pathname === "/api/v1/auth/session-refresh") {
      attempts.push("refresh");
      return Promise.resolve(new Response(null, { status: 204 }));
    }
    attempts.push(request.method);
    return Promise.resolve(Response.json({ message: "Unauthorized" }, { status: 401 }));
  });
  const api = await import("./sync-mapping-api");
  const write = method === "POST" ? api.createMappingConfiguration({
    logical_id: "rule", name: "Rule", provider_id: "provider", target: { kind: "local_inventory" },
    direction: "pull", conflict_mode: "source_wins", entity_mappings: [],
  }) : method === "PATCH" ? api.updateMappingConfiguration("rule:1", { name: "Renamed" }) : api.deleteMappingConfiguration("rule:1");
  await expect(write).rejects.toMatchObject({ status: 401 });
  expect(attempts).toEqual([method, "refresh"]);
});

function mappingWire(entityMappings: string): string {
  return `{"id":"rule:1","logical_id":"rule","name":"Rule","version":1,"is_latest":true,"provider_id":"provider","target":{"kind":"local_inventory"},"status":"active","direction":"pull","conflict_mode":"source_wins","absence_policy":"retain_and_report","entity_mappings":${entityMappings},"created_at":"2026-01-01","in_flight_job_count":0,"selection":{"filters":{"devices":{"include_ids":["one"],"exclude_ids":[],"include":[],"exclude":[]}}}}`;
}

const TWO_MAPPINGS = `[{"enabled":true,"id":"entity-a","source_entity":"virtualization.virtual-machines","target_entity":"piping.inventory.virtualmachine","field_mappings":[{"enabled":true,"id":"field-vcpus","source_field":"vcpus","target_field":"vcpus","forward_transform":{"operator":"literal","args":{"value":9007199254740991.1,"value_type":"string"}},"reverse_transform":null},{"enabled":true,"id":"field-name","source_field":"name","target_field":"name","forward_transform":{"operator":"identity","args":{"field":"name"}},"reverse_transform":{"operator":"literal","args":{"value":9007199254740993,"value_type":"number"}}}]},{"enabled":true,"id":"entity-b","source_entity":"virtualization.clusters","target_entity":"piping.inventory.cluster","field_mappings":[{"enabled":true,"id":"field-status","source_field":"status","target_field":"status","forward_transform":{"operator":"identity","args":{"field":"status"}},"reverse_transform":null}]}]`;

const ROUND_TRIP_CRITICAL_MAPPINGS = `[{"enabled":true,"id":"entity-a","source_entity":"virtualization.virtual-machines","target_entity":"piping.inventory.virtualmachine","field_mappings":[{"enabled":true,"id":"field-critical","source_field":"name","target_field":"name","round_trip_critical":true,"forward_transform":{"operator":"identity","args":{"field":"name"}},"reverse_transform":null},{"enabled":true,"id":"field-control","source_field":"status","target_field":"status","round_trip_critical":false,"forward_transform":{"operator":"identity","args":{"field":"status"}},"reverse_transform":null}]}]`;

it("keeps authored round_trip_critical through an unrelated transform edit", async () => {
  let outgoing = "";
  vi.stubGlobal("fetch", vi.fn(async (request: Request) => {
    if (request.method === "PATCH") outgoing = await request.text();
    return new Response(mappingWire(ROUND_TRIP_CRITICAL_MAPPINGS), { headers: { "content-type": "application/json" } });
  }));
  const { getMappingConfiguration, updateMappingConfiguration } = await import("./sync-mapping-api");
  const saved = await getMappingConfiguration("rule:1");
  expect(saved.entity_mappings[0]!.field_mappings.map((field) => field.round_trip_critical)).toEqual([true, false]);

  const next = structuredClone(saved.entity_mappings);
  const entity = next[0]!;
  entity.field_mappings.find((field) => field.id === "field-critical")!.forward_transform = {
    operator: "trim",
    args: { field: "name" },
  };
  // A genuinely new field has no authored flag; the server default stays false.
  entity.field_mappings.push({
    id: "field-new",
    source_field: "notes",
    target_field: "notes",
    enabled: true,
    forward_transform: { operator: "identity", args: { field: "notes" } },
    reverse_transform: null,
  });

  await updateMappingConfiguration("rule:1", { entity_mappings: next }, saved);

  const fields = JSON.parse(outgoing).entity_mappings[0].field_mappings as Array<Record<string, unknown>>;
  expect(fields.find((field) => field.id === "field-critical")?.round_trip_critical).toBe(true);
  expect(fields.find((field) => field.id === "field-control")?.round_trip_critical).toBe(false);
  expect(fields.find((field) => field.id === "field-new")).not.toHaveProperty("round_trip_critical");
  expect(outgoing).not.toContain('"selection"');
});

it("preserves an untouched exact transform literal when another field mapping changes", async () => {
  let outgoing = "";
  const fetch = vi.fn(async (request: Request) => {
    if (request.method === "PATCH") outgoing = await request.text();
    return new Response(mappingWire(TWO_MAPPINGS), { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  const { getMappingConfiguration, updateMappingConfiguration } = await import("./sync-mapping-api");
  const saved = await getMappingConfiguration("rule:1");
  expect(saved.entity_mappings_numbers_exact).toBe(true);

  const next = structuredClone(saved.entity_mappings);
  const nameField = next[0]!.field_mappings.find((field) => field.id === "field-name")!;
  nameField.forward_transform = { operator: "trim", args: { field: "name" } };

  await updateMappingConfiguration("rule:1", { entity_mappings: next }, saved);

  expect(outgoing).toContain('"value":9007199254740991.1');
  expect(outgoing).not.toContain('"value":9007199254740991,');
  expect(outgoing).toContain('"operator":"trim"');
  // The untouched reverse transform keeps its exact integer token too.
  expect(outgoing).toContain('"reverse_transform":{"operator":"literal","args":{"value":9007199254740993,"value_type":"number"}}');
  // The untouched selection is not rewritten.
  expect(outgoing).not.toContain('"selection"');
});

it("blocks sending an untouched numeric transform when the engine has no exact JSON", async () => {
  const nativeJSON = JSON;
  const fallbackJSON = Object.create(nativeJSON) as typeof JSON;
  Object.defineProperty(fallbackJSON, "rawJSON", { value: undefined });
  vi.stubGlobal("JSON", fallbackJSON);
  let patchSent = false;
  const fetch = vi.fn((request: Request) => {
    if (request.method === "PATCH") patchSent = true;
    return Promise.resolve(new Response(mappingWire(TWO_MAPPINGS), { headers: { "content-type": "application/json" } }));
  });
  vi.stubGlobal("fetch", fetch);
  const { getMappingConfiguration, updateMappingConfiguration, MappingTransformPrecisionError } = await import("./sync-mapping-api");
  const saved = await getMappingConfiguration("rule:1");
  expect(saved.entity_mappings_numbers_exact).toBe(false);

  const next = structuredClone(saved.entity_mappings);
  const nameField = next[0]!.field_mappings.find((field) => field.id === "field-name")!;
  nameField.forward_transform = { operator: "trim", args: { field: "name" } };

  await expect(
    updateMappingConfiguration("rule:1", { entity_mappings: next }, saved),
  ).rejects.toBeInstanceOf(MappingTransformPrecisionError);
  expect(patchSent).toBe(false);

  // Editing that literal itself is an authored value, not a round trip.
  const literalField = next[0]!.field_mappings.find((field) => field.id === "field-vcpus")!;
  literalField.forward_transform = { operator: "literal", args: { value: "123", value_type: "string" } };
  // Changing the authored reverse transform removes the last untouched numeric one.
  const reverseField = next[0]!.field_mappings.find((field) => field.id === "field-name")!;
  reverseField.reverse_transform = { operator: "literal", args: { value: "7", value_type: "number" } };
  await updateMappingConfiguration("rule:1", { entity_mappings: next }, saved);
  expect(patchSent).toBe(true);
});

it("keeps an exact selection editable when only transforms lack lossless JSON", async () => {
  const fallbackJSON = Object.create(JSON) as typeof JSON;
  Object.defineProperty(fallbackJSON, "rawJSON", { value: undefined });
  vi.stubGlobal("JSON", fallbackJSON);
  const bodies: string[] = [];
  const fetch = vi.fn(async (request: Request) => {
    if (request.method === "PATCH") bodies.push(await request.text());
    return new Response(mappingWire(TWO_MAPPINGS), { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  const { getMappingConfiguration, updateMappingConfiguration } = await import("./sync-mapping-api");
  const saved = await getMappingConfiguration("rule:1");
  expect(saved.selection_numbers_exact).toBe(true);
  expect(saved.entity_mappings_numbers_exact).toBe(false);

  // ID/name edits and an exact selection change do not resend entity_mappings.
  await updateMappingConfiguration("rule:1", { name: "Renamed" }, saved);
  const selection = saved.selection!;
  await updateMappingConfiguration("rule:1", {
    selection: { ...selection, filters: { ...selection.filters, virtualization: { include_ids: ["one", "two"], exclude_ids: [], include: [], exclude: [] } } },
  }, saved);
  expect(bodies).toHaveLength(2);
  expect(bodies[0]).toBe(JSON.stringify({ name: "Renamed" }));
  expect(bodies[1]).not.toContain("entity_mappings");
  expect(bodies[1]).toContain('"include_ids":["one","two"]');
});

it("keeps the exact numeric value when only its value_type changes", async () => {
  let outgoing = "";
  const fetch = vi.fn(async (request: Request) => {
    if (request.method === "PATCH") outgoing = await request.text();
    return new Response(mappingWire(TWO_MAPPINGS), { headers: { "content-type": "application/json" } });
  });
  vi.stubGlobal("fetch", fetch);
  const { getMappingConfiguration, updateMappingConfiguration } = await import("./sync-mapping-api");
  const saved = await getMappingConfiguration("rule:1");
  expect(saved.entity_mappings_numbers_exact).toBe(true);

  const next = structuredClone(saved.entity_mappings);
  const literalField = next[0]!.field_mappings.find((field) => field.id === "field-vcpus")!;
  const transform = literalField.forward_transform as { operator: string; args: Record<string, unknown> };
  // Only the sibling metadata changes; the numeric value is not edited.
  transform.args.value_type = "number";

  await updateMappingConfiguration("rule:1", { entity_mappings: next }, saved);

  expect(outgoing).toContain('"value":9007199254740991.1');
  expect(outgoing).toContain('"value_type":"number"');
  expect(outgoing).not.toContain('"value":9007199254740991,');
});

it("fails closed when only value_type changes without a lossless number, and allows an explicit value", async () => {
  const fallbackJSON = Object.create(JSON) as typeof JSON;
  Object.defineProperty(fallbackJSON, "rawJSON", { value: undefined });
  vi.stubGlobal("JSON", fallbackJSON);
  let patchSent = false;
  const fetch = vi.fn((request: Request) => {
    if (request.method === "PATCH") patchSent = true;
    return Promise.resolve(new Response(mappingWire(TWO_MAPPINGS), { headers: { "content-type": "application/json" } }));
  });
  vi.stubGlobal("fetch", fetch);
  const { getMappingConfiguration, updateMappingConfiguration, MappingTransformPrecisionError } = await import("./sync-mapping-api");
  const saved = await getMappingConfiguration("rule:1");
  const next = structuredClone(saved.entity_mappings);
  const literalField = next[0]!.field_mappings.find((field) => field.id === "field-vcpus")!;
  const transform = literalField.forward_transform as { operator: string; args: Record<string, unknown> };
  transform.args.value_type = "number";

  await expect(
    updateMappingConfiguration("rule:1", { entity_mappings: next }, saved),
  ).rejects.toBeInstanceOf(MappingTransformPrecisionError);
  expect(patchSent).toBe(false);

  // Explicit replacements of the remaining numeric transforms are the author's decision.
  transform.args.value = "123";
  const reverseField = next[0]!.field_mappings.find((field) => field.id === "field-name")!;
  reverseField.reverse_transform = { operator: "literal", args: { value: "7", value_type: "number" } };
  await updateMappingConfiguration("rule:1", { entity_mappings: next }, saved);
  expect(patchSent).toBe(true);
});
