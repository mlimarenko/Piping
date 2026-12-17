import { act, renderHook } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { PropsWithChildren } from "react";
import { afterEach, expect, it, vi } from "vitest";
import { DEFAULT_CATEGORY, type InventoryCategory } from "./components/inventory/inventoryCategories";
import { countInventoryResources } from "./api";
import { useInventoryResourceCounts } from "./useInventoryResourceCounts";

vi.mock("./api", () => ({ countInventoryResources: vi.fn() }));
const count = vi.mocked(countInventoryResources);
const category: InventoryCategory = { ...DEFAULT_CATEGORY, entities: ["Sites", "Locations", "Regions"] };

function renderCounts(client: QueryClient) {
  const wrapper = ({ children }: PropsWithChildren) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return renderHook((scope: string) => useInventoryResourceCounts(category, scope, "Sites", 9, 1, true), { wrapper, initialProps: "operator" });
}
const advance = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

afterEach(() => {
  count.mockReset();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it("waits for the monotonic deadline when a timer fires early", async () => {
  vi.useFakeTimers();
  let now = 0;
  vi.spyOn(performance, "now").mockImplementation(() => now);
  count.mockResolvedValue(0);
  const client = new QueryClient();
  const view = renderCounts(client);
  try {
    await advance(0);
    now = 149;
    await advance(150);
    expect(count).not.toHaveBeenCalled();
    now = 150;
    await advance(1);
    expect(count.mock.calls.map(([entity]) => entity)).toEqual(["Locations"]);
  } finally {
    view.unmount();
    client.clear();
  }
});

it("discards a nearly elapsed slot when the tab is hidden", async () => {
  vi.useFakeTimers();
  count.mockResolvedValue(0);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  const client = new QueryClient();
  const view = renderCounts(client);
  try {
    await advance(149);
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(1);
    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(149);
    expect(count).not.toHaveBeenCalled();
    await advance(1);
    expect(count.mock.calls.map(([entity]) => entity)).toEqual(["Locations"]);
  } finally {
    view.unmount();
    client.clear();
  }
});

it("leaves a foreground request and mutation alone, and resumes only in a visible tab", async () => {
  vi.useFakeTimers();
  count.mockResolvedValue(0);
  const client = new QueryClient();
  let finishPage!: (rows: string) => void;
  let finishWrite!: () => void;
  const fetch = client.fetchQuery({ queryKey: ["page"], queryFn: () => new Promise<string>(resolve => { finishPage = resolve; }) });
  const mutation = client.getMutationCache().build(client, {
    mutationFn: () => new Promise<void>(resolve => { finishWrite = resolve; }),
  }).execute(undefined);
  const view = renderCounts(client);
  const visibility = vi.spyOn(document, "visibilityState", "get").mockReturnValue("visible");
  try {
    await advance(500);
    expect(count).not.toHaveBeenCalled();
    finishPage("rows");
    await fetch;
    await advance(500);
    expect(count).not.toHaveBeenCalled();
    visibility.mockReturnValue("hidden");
    document.dispatchEvent(new Event("visibilitychange"));
    finishWrite();
    await mutation;
    await advance(500);
    expect(count).not.toHaveBeenCalled();

    visibility.mockReturnValue("visible");
    document.dispatchEvent(new Event("visibilitychange"));
    await advance(151);
    expect(count.mock.calls.map(([entity]) => entity)).toEqual(["Locations"]);
    await advance(151);
    expect(count.mock.calls.map(([entity]) => entity)).toEqual(["Locations", "Regions"]);
  } finally {
    view.unmount();
    client.clear();
  }
});

it("cancels the in-flight read and never sends queued counts after leaving", async () => {
  vi.useFakeTimers();
  count.mockImplementation((_entity, signal) =>
    new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true })));
  const client = new QueryClient();
  const view = renderCounts(client);
  await advance(1_000);
  expect(count).toHaveBeenCalledTimes(1);
  const signal = count.mock.calls[0]![1];
  view.unmount();
  expect(signal.aborted).toBe(true);
  await advance(1_000);
  expect(count).toHaveBeenCalledTimes(1);
  client.clear();
});

it("does not show a fresh count from a different authorization scope", async () => {
  vi.useFakeTimers();
  const client = new QueryClient({ defaultOptions: { queries: { staleTime: 30_000 } } });
  count.mockResolvedValue(24);
  const view = renderCounts(client);
  try {
    await advance(320);
    expect(view.result.current.get("Locations")).toBe(24);
    count.mockResolvedValue(0);
    view.rerender("restricted");
    expect(view.result.current.get("Locations")).toBeUndefined();
    await advance(320);
    expect(view.result.current.get("Locations")).toBe(0);
  } finally {
    view.unmount();
    client.clear();
  }
});

it("continues after an individual count times out without retrying it", async () => {
  vi.useFakeTimers();
  const deadline = new AbortController();
  vi.spyOn(AbortSignal, "timeout").mockReturnValueOnce(deadline.signal);
  count.mockImplementationOnce((_entity, signal) =>
    new Promise((_resolve, reject) => signal.addEventListener("abort", () => reject(new DOMException("Timed out", "TimeoutError")), { once: true })))
    .mockResolvedValue(0);
  const client = new QueryClient();
  const view = renderCounts(client);
  try {
    await advance(151);
    deadline.abort();
    await advance(160);
    expect(count.mock.calls.map(([entity]) => entity)).toEqual(["Locations", "Regions"]);
    expect(view.result.current.get("Locations")).toBe("error");
    expect(view.result.current.get("Regions")).toBe(0);
  } finally {
    view.unmount();
    client.clear();
  }
});
