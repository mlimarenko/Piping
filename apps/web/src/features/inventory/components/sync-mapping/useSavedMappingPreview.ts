import { useEffect, useRef, useState } from "react";
import { ApiError } from "@/shared/api/client";

type PreviewFailure = "session" | "denied" | "unsupported" | "stale" | "failed";
type PreviewState<Q, T> =
  | { kind: "idle" }
  | { kind: "loading"; request: Q }
  | { kind: "ready"; value: T }
  | { kind: "failure"; request: Q; reason: PreviewFailure };

function failure(error: unknown): PreviewFailure {
  if (!(error instanceof ApiError)) return "failed";
  if (error.status === 401) return "session";
  if (error.status === 403) return "denied";
  if (error.status === 404 || error.status === 409) return "stale";
  if (error.status === 400) return "unsupported";
  return "failed";
}

/** Mount under the saved version and actor key. Only load() observes a provider. */
export function useSavedMappingPreview<Q, T>(
  read: (request: Q, signal: AbortSignal) => Promise<T>,
  accepts?: (value: T) => boolean,
) {
  const [state, setState] = useState<PreviewState<Q, T>>({ kind: "idle" });
  const inFlight = useRef<AbortController | null>(null);
  useEffect(() => () => inFlight.current?.abort(), []);

  async function load(request: Q) {
    inFlight.current?.abort();
    const controller = new AbortController();
    inFlight.current = controller;
    setState({ kind: "loading", request });
    try {
      const value = await read(request, controller.signal);
      if (!controller.signal.aborted) {
        setState(accepts && !accepts(value)
          ? { kind: "failure", request, reason: "stale" }
          : { kind: "ready", value });
      }
    } catch (error) {
      if (!controller.signal.aborted) setState({ kind: "failure", request, reason: failure(error) });
    }
  }
  return { state, load };
}
