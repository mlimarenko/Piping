import type { QueryClient, QueryFunctionContext } from "@tanstack/react-query";

const queues = new WeakMap<QueryClient, Promise<void>>();
const meta = { backgroundInventoryCount: true };

function waitForReadSlot(client: QueryClient, signal: AbortSignal): Promise<void> {
  signal.throwIfAborted();
  return new Promise((resolve, reject) => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    let deadline: number | undefined;
    const quiet = () => document.visibilityState !== "hidden" && !client.isMutating()
      && !client.isFetching({ predicate: query => !query.meta?.backgroundInventoryCount });
    const update = () => {
      if (!quiet()) {
        clearTimeout(timer);
        timer = undefined;
        deadline = undefined;
      } else if (timer === undefined) {
        deadline ??= performance.now() + 150;
        const remaining = deadline - performance.now();
        if (remaining <= 0) { cleanup(); resolve(); return; }
        timer = setTimeout(() => {
          timer = undefined;
          update();
        }, remaining);
      }
    };
    const unsubscribeReads = client.getQueryCache().subscribe(event => {
      if ((event.type === "updated" || event.type === "removed") && !event.query.meta?.backgroundInventoryCount) update();
    });
    const unsubscribeWrites = client.getMutationCache().subscribe(event => {
      if (event.type === "updated" || event.type === "removed") update();
    });
    const abort = () => { cleanup(); reject(new DOMException("Aborted", "AbortError")); };
    function cleanup() {
      clearTimeout(timer);
      unsubscribeReads();
      unsubscribeWrites();
      signal.removeEventListener("abort", abort);
      document.removeEventListener("visibilitychange", update);
    }
    signal.addEventListener("abort", abort, { once: true });
    document.addEventListener("visibilitychange", update);
    update();
  });
}

export function backgroundInventoryCount(read: (signal: AbortSignal) => Promise<number>) {
  return {
    meta,
    retry: false,
    queryFn: ({ client, signal }: QueryFunctionContext) => {
      const next = (queues.get(client) ?? Promise.resolve()).then(async () => {
        await waitForReadSlot(client, signal);
        signal.throwIfAborted();
        return read(AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
      });
      queues.set(client, next.then(() => {}, () => {}));
      return next;
    },
  };
}
