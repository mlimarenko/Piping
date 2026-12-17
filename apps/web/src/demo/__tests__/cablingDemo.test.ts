import { setupServer } from "msw/node";
import { afterAll, assert, beforeAll, describe, expect, it } from "vitest";
import { inventoryTableListPathFor, type CablingEndpointItem, type CablingResourceLink, type CablingTrace } from "@/features/inventory/api";
import { isInventoryEntityKey } from "@/features/inventory/resourceLinks";
import type { components } from "@/shared/api/schema.gen";
import { handlers } from "../handlers";
import { DEMO_DEVICE_WEB_PROD } from "../inventory-identities";

const server = setupServer(...handlers);
const origin = window.location.origin;
beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());

async function readLink(link: CablingResourceLink): Promise<void> {
  if (!isInventoryEntityKey(link.entity)) throw new Error(`Unknown inventory entity: ${link.entity}`);
  const path = inventoryTableListPathFor(link.entity);
  expect(path, `${link.entity} has a list path`).toBeDefined();
  const response = await fetch(`${origin}${path}/${link.id}`);
  expect(response.ok, `${link.entity} ${link.id} (${link.label})`).toBe(true);
  const row = await response.json() as { name?: string; label?: string };
  expect(row.name ?? row.label, `${link.entity} ${link.id} label`).toBe(link.label);
}

type DeviceRow = components["schemas"]["DeviceListRowResponse"];

async function readDevices(query: Record<string, string>): Promise<DeviceRow[]> {
  const params = new URLSearchParams({ ...query, limit: "100" });
  const response = await fetch(`${origin}/api/v1/inventory/devices?${params}`);
  expect(response.ok).toBe(true);
  return ((await response.json()) as { items: DeviceRow[] }).items;
}

describe("demo cabling inspector links", () => {
  it("resolves every parent, location and related link to a registered inventory row", async () => {
    const response = await fetch(`${origin}/api/v1/inventory/cabling/endpoints?limit=100`);
    expect(response.ok).toBe(true);
    const page = await response.json() as { items: CablingEndpointItem[] };
    expect(page.items).toHaveLength(4);
    for (const item of page.items) {
      for (const link of [item.parent, ...Object.values(item.location), ...item.related_links]) {
        if (link) await readLink(link);
      }
    }
  });

  it("traces the shared demo cable between two registered hosts", async () => {
    const response = await fetch(`${origin}/api/v1/inventory/cabling/trace?endpoint_id=00000000-0000-4000-8000-000000006901`);
    expect(response.ok).toBe(true);
    const trace = await response.json() as CablingTrace;
    expect(trace.state).toBe("complete");
    expect(trace.segments).toHaveLength(1);
    const cable = trace.segments[0]?.cable;
    assert(cable);
    await readLink({ entity: "Cables", ...cable });
  });

  it("keeps every inspector host visible under the rack and device-type filters", async () => {
    const response = await fetch(`${origin}/api/v1/inventory/cabling/endpoints?limit=100`);
    expect(response.ok).toBe(true);
    const page = await response.json() as { items: CablingEndpointItem[] };
    const rack = page.items[0]?.location.rack;
    assert(rack);
    const parents = page.items.flatMap((item) => item.parent ? [item.parent] : []);

    const rackRows = await readDevices({ rack_id: rack.id });
    const rackIds = new Set(rackRows.map((row) => row.id));
    for (const parent of parents) {
      expect(rackIds.has(parent.id), `${parent.label} responds to rack_id=${rack.id}`).toBe(true);
    }
    for (const row of rackRows) {
      expect(row.rack_id, `${row.name} rack_id`).toBe(rack.id);
      expect(row.rack_name, `${row.name} rack_name`).toBe(rack.label);
    }

    const webProd = rackRows.find(row => row.id === DEMO_DEVICE_WEB_PROD.id);
    assert(webProd?.device_type_id);
    const typeRows = await readDevices({ device_type_id: webProd.device_type_id });
    expect(typeRows).toContainEqual(webProd);
    for (const row of typeRows) {
      expect(row.device_type_id).toBe(webProd.device_type_id);
      expect(row.device_type_name).toBe(webProd.device_type_name);
    }

    for (const row of await readDevices({})) {
      expect(Boolean(row.rack_id), `${row.name} rack relation`).toBe(Boolean(row.rack_name));
      expect(Boolean(row.device_type_id), `${row.name} device-type relation`).toBe(Boolean(row.device_type_name));
    }
  });
});
