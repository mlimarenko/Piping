import { setupServer } from "msw/node";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { handlers } from "../handlers";
import { DEMO_ROLE_CAMERA, DEMO_ROLE_LAB } from "../inventory-identities";

const server = setupServer(...handlers);
const base = `${window.location.origin}/api/v1/connections/targets`;
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());

interface Target {
  name: string;
  role_id: string;
  role_name: string;
  target_kind: string;
}

interface TargetPage {
  items: Target[];
  total: number;
  limit: number;
  offset: number;
  ordering?: Array<{ field: string; direction: "asc" | "desc" }>;
}

async function list(query = ""): Promise<TargetPage> {
  const response = await fetch(`${base}${query}`);
  expect(response.ok).toBe(true);
  return response.json();
}

const orderingQuery = (keys: unknown) => encodeURIComponent(JSON.stringify(keys));

describe("demo connection targets", () => {
  it("labels builtin ordering fields with the native translation keys", async () => {
    const response = await fetch(`${window.location.origin}/api/v1/inventory/list-fields?context=connections`);
    expect(response.ok).toBe(true);
    const result = await response.json() as { fields: Array<{ field: string; label_key: string }> };
    expect(Object.fromEntries(result.fields.map((field) => [field.field, field.label_key]))).toEqual({
      name: "name",
      primaryIp: "inventory.resources.fields.primaryIp",
      status: "status",
      targetKind: "inventoryOrdering.fields.targetKind",
      site: "inventory.resources.fields.site",
      region: "inventory.resources.fields.region",
      role: "inventory.resources.fields.role",
      deviceType: "inventory.resources.fields.deviceType",
      tenant: "inventory.resources.fields.tenant",
      platform: "inventory.resources.fields.platform",
      cluster: "inventory.resources.fields.cluster",
    });
  });

  it("filters the actual role subset and combines search, ordering and pagination", async () => {
    const all = await list();
    expect(all.total).toBe(11);
    const role = all.items.find((item) => item.role_name === "Linux Server");
    expect(role).toBeDefined();
    const roleId = role!.role_id;
    const roleQuery = `role_id=${encodeURIComponent(roleId)}`;
    const filtered = await list(`?${roleQuery}`);
    expect(filtered.total).toBe(5);
    expect(filtered.items.every((item) => item.role_id === roleId)).toBe(true);

    const result = await list(`?${roleQuery}&search=fra&ordering=${orderingQuery([{ field: "name", direction: "desc" }])}&limit=1&offset=1`);
    expect(result).toMatchObject({ total: 2, limit: 1, offset: 1, items: [{ name: "fra-db-01" }] });
  });

  it("combines multi-value filters and rejects malformed ordering or group dimensions", async () => {
    const result = await list("?target_kind=virtual_machine&status=planned,active");
    expect(result.total).toBe(2);
    expect(result.items.every((item) => item.target_kind === "virtual_machine")).toBe(true);
    expect((await fetch(`${base}?ordering=not-json`)).status).toBe(400);
    expect((await fetch(`${base}?ordering=${orderingQuery([{ field: "staleColumn", direction: "asc" }])}`)).status).toBe(400);
    expect((await fetch(`${base}?group_order=unknown_dimension`)).status).toBe(400);
    expect((await fetch(`${base}?limit=invalid`)).status).toBe(400);
  });

  it("projects categorized ordering only for fields that support it", async () => {
    const category = "00000000-0000-0000-0000-000000000001";
    const role = { field: "role", direction: "asc", category_value_ids: [category] };
    const query = new URLSearchParams({
      context: "connections",
      projection: "ordering",
      ordering: JSON.stringify([{ field: "name", direction: "asc", category_value_ids: [category] }, role]),
    });
    const response = await fetch(`${window.location.origin}/api/v1/inventory/list-fields?${query}`);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result.ordering).toEqual([role]);
    expect(result.fields.map((field: { field: string }) => field.field)).toEqual(["role"]);
  });

  it("derives effective ordering from ordering and workspace group_order, preserving explicit emptiness", async () => {
    // A stale key is dropped, and the tree group prefix sorts before the echoed
    // user ordering: site, role, then name desc.
    const grouped = await list(`?group_order=${encodeURIComponent("site,role")}&ordering=${orderingQuery([
      { field: "staleColumn", direction: "asc" },
      { field: "name", direction: "desc" },
    ])}&limit=3&offset=2`);
    expect(grouped).toMatchObject({
      total: 11,
      limit: 3,
      offset: 2,
      ordering: [{ field: "name", direction: "desc" }],
    });
    expect(grouped.items.map((item) => item.name)).toEqual(["web-prod-01", "db-primary-01", "edge-router-01"]);

    const settingUrl = `${window.location.origin}/api/v1/admin/settings/defaults/inventory.display.ordering`;
    const saved = { contexts: { connections: [{ field: "name", direction: "desc" }] } };
    const put = await fetch(settingUrl, {
      method: "PUT",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ value: saved }),
    });
    expect(put.ok).toBe(true);
    try {
      // Explicit [] stays empty in the echo but still lets group_order order rows.
      const explicitEmpty = await list(`?ordering=[]&group_order=${encodeURIComponent("role")}`);
      expect(explicitEmpty.total).toBe(11);
      expect(explicitEmpty.ordering).toEqual([]);
      expect(explicitEmpty.items.map((item) => item.name)).toEqual([
        "nvr-ams-01", "cam-fra-entrance", "win-rdp-jump", "fra-rdp-jump", "vnc-lab-01",
        "web-prod-01", "db-primary-01", "fra-web-01", "fra-db-01", "app-node-02", "edge-router-01",
      ]);

      // Omitted ordering falls back to the saved preference; empty group_order is valid.
      const omitted = await list("?group_order=");
      expect(omitted.ordering).toEqual([{ field: "name", direction: "desc" }]);
      expect(omitted.items.map((item) => item.name)).toEqual([
        "win-rdp-jump", "web-prod-01", "vnc-lab-01", "nvr-ams-01", "fra-web-01", "fra-rdp-jump",
        "fra-db-01", "edge-router-01", "db-primary-01", "cam-fra-entrance", "app-node-02",
      ]);
    } finally {
      await fetch(settingUrl, { method: "DELETE" });
    }
  });

  it("projects shared roles into the catalogue and the role filter", async () => {
    const rolesResponse = await fetch(`${window.location.origin}/api/v1/inventory/device_roles`);
    expect(rolesResponse.ok).toBe(true);
    const roles = await rolesResponse.json() as { items: Array<{ id: string; name: string }> };
    for (const role of [DEMO_ROLE_LAB, DEMO_ROLE_CAMERA]) {
      expect(roles.items).toContainEqual(expect.objectContaining({ id: role.id, name: role.name }));
    }

    const lab = await list(`?role_id=${encodeURIComponent(DEMO_ROLE_LAB.id)}`);
    expect(lab.total).toBe(1);
    expect(lab.items).toEqual([expect.objectContaining({ name: "vnc-lab-01", role_id: DEMO_ROLE_LAB.id, role_name: DEMO_ROLE_LAB.name })]);

    const cameras = await list(`?role_id=${encodeURIComponent(DEMO_ROLE_CAMERA.id)}`);
    expect(cameras.total).toBe(2);
    expect(cameras.items.map((item) => item.name).sort()).toEqual(["cam-fra-entrance", "nvr-ams-01"]);
    expect(cameras.items.every((item) => item.role_name === DEMO_ROLE_CAMERA.name)).toBe(true);

    const labVm = await (await fetch(`${window.location.origin}/api/v1/inventory/virtual_machines/00000000-0000-4000-8001-000000000013`)).json();
    expect(labVm).toMatchObject({ role_id: DEMO_ROLE_LAB.id, role_name: DEMO_ROLE_LAB.name });
    for (const id of ["00000000-0000-4000-8001-000000000021", "00000000-0000-4000-8001-000000000022"]) {
      const device = await (await fetch(`${window.location.origin}/api/v1/inventory/devices/${id}`)).json();
      expect(device).toMatchObject({ role_id: DEMO_ROLE_CAMERA.id, role_name: DEMO_ROLE_CAMERA.name });
    }
  });
});
