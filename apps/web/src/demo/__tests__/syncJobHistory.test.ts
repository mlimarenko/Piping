import { setupServer } from "msw/node";
import { afterAll, beforeAll, expect, it } from "vitest";
import { handlers } from "../handlers";

const server = setupServer(...handlers);
const api = `${window.location.origin}/api/v1`;

beforeAll(() => server.listen({ onUnhandledRequest: "error" }));
afterAll(() => server.close());

it("returns an empty history only for a known demo source, with the requested pagination", async () => {
  const providers = await fetch(`${api}/providers`);
  const { items: [provider] } = await providers.json() as { items: Array<{ id: string }> };
  if (!provider) throw new Error("No demo provider");

  const history = await fetch(`${api}/sync/jobs?provider_id=${provider.id}&limit=50&offset=100`);
  expect(history.status).toBe(200);
  expect(await history.json()).toEqual({ items: [], total: 0, limit: 50, offset: 100 });

  const missing = await fetch(`${api}/sync/jobs?provider_id=96d6ecd8-630a-457a-b52b-ad4bab0ada13`);
  expect(missing.status).toBe(404);
  expect(await missing.json()).not.toHaveProperty("total");
});

it("creates a synthetic run only for a runnable mapping and returns it consistently", async () => {
  const { items: [provider] } = await (await fetch(`${api}/providers`)).json();
  const { items: [mapping] } = await (await fetch(`${api}/sync/mapping-configurations?provider_id=${provider.id}`)).json();
  expect(mapping.conflict_mode).toBe("source_wins");
  const post = (mapping_version: string) => fetch(`${api}/sync/jobs`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ provider_id: provider.id, mapping_version }),
  });
  expect((await post("invalid")).status).toBe(400);
  expect((await (await fetch(`${api}/sync/jobs?provider_id=${provider.id}`)).json()).total).toBe(0);
  const response = await post(mapping.id);
  expect(response.status).toBe(200);
  const job = await response.json();
  expect(job).toMatchObject({ provider_id: provider.id, mapping_version: mapping.id, status: "completed" });
  expect(job).not.toHaveProperty("census");
  expect(job).not.toHaveProperty("coverage");
  expect(await (await fetch(`${api}/sync/jobs/${job.id}`)).json()).toEqual(job);
  expect(await (await fetch(`${api}/sync/jobs/latest?provider_id=${provider.id}`)).json()).toEqual({
    id: job.id, status: job.status, started_at: job.started_at, finished_at: job.finished_at, stats: {},
  });
  const history = await (await fetch(`${api}/sync/jobs?provider_id=${provider.id}&limit=1&offset=0`)).json();
  expect(history).toEqual({ total: 1, limit: 1, offset: 0, items: [{
    id: job.id, mapping_version: mapping.id, status: job.status, started_at: job.started_at, finished_at: job.finished_at,
  }] });
  const next = await (await fetch(`${api}/sync/jobs?provider_id=${provider.id}&limit=1&offset=1`)).json();
  expect(next).toMatchObject({ total: 1, items: [] });
});
