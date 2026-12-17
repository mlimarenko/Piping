import type { HostLabelEntry, HostMetricSelection } from "@/features/observability/api";
import {
  hostLabelMetricDescriptor,
  hostLabelMetricItem,
} from "@/features/observability/hostLabelProjection";
import {
  metricExpiryTime,
  metricFreshness,
  metricHasValue,
  metricKey,
  metricValueSummary,
} from "@/features/observability/metricHelpers";
import { metricCardStatus } from "@/features/observability/metricDisplay";
import { AVAILABILITY_SEMANTIC, isNativePing, resolvedSelectedMetrics } from "./hostMonitoringSelection";

export type HostAvailabilityState = "up" | "down" | "unknown" | "stale";

function pingSourceKey(options: unknown): unknown {
  return options != null && typeof options === "object" && "native_ping_source_key" in options
    ? options.native_ping_source_key
    : undefined;
}

export function resolveHostAvailability(
  selection: HostMetricSelection | undefined,
  entry: Pick<HostLabelEntry, "metrics" | "stale"> | undefined,
  now: number = Date.now(),
): { state: HostAvailabilityState; recheckAt?: number; reason?: "noPing" | "notConfigured" } {
  if (selection && !selection.configured) return { state: "unknown", reason: "notConfigured" };
  const descriptor = selection?.metrics?.find(metric => metric.semantic === AVAILABILITY_SEMANTIC);
  if (!descriptor || !entry || !resolvedSelectedMetrics(selection).includes(descriptor)) return { state: "unknown" };
  const key = metricKey(descriptor);
  // The host-label cache is not the authority for which descriptor this caller may see.
  const metric = entry.metrics?.find((candidate) =>
    candidate.semantic === AVAILABILITY_SEMANTIC &&
    candidate.query === descriptor.query &&
    metricKey(hostLabelMetricDescriptor(candidate)) === key,
  );
  if (!metric) return { state: "unknown" };
  if (entry.stale) return { state: "stale" };

  const item = hostLabelMetricItem(metric);
  const needsNativeClock = isNativePing(descriptor);
  if (needsNativeClock) {
    const sourceKey = pingSourceKey(descriptor.options);
    if (typeof sourceKey !== "string" || !sourceKey || pingSourceKey(metric.options) !== sourceKey) {
      return { state: "unknown" };
    }
  }
  if (!metricHasValue(item)) return needsNativeClock
    ? { state: "unknown", reason: "noPing" }
    : { state: "unknown" };
  const freshness = metricFreshness(item, now);
  if (freshness === "stale") return { state: "stale" };
  if (needsNativeClock && freshness !== "fresh") return { state: "unknown" };

  const summary = metricValueSummary(item, { value_type: descriptor.value_type, unit: descriptor.unit });
  const status = metricCardStatus(descriptor, item, summary);
  if (status !== "normal" && status !== "critical") return { state: "unknown" };
  return {
    state: status === "normal" ? "up" : "down",
    recheckAt: metricExpiryTime(item) ?? undefined,
  };
}
