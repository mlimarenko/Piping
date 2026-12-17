import { ApiError } from "@/shared/api/client";

/**
 * The one validation reason an installation returns when its local runner is
 * disabled by an install variable. It is a single named refusal, not a class of
 * launch failures: a 502, a failed image resolution or any other validation
 * error keeps its own message.
 */
export const ENDPOINT_RUNNER_DISABLED_REASON = "endpoint_runner_disabled";

/** True only for the canonical `400 VALIDATION_ERROR` envelope carrying that reason. */
export function endpointRunnerDisabled(error: unknown): boolean {
  return error instanceof ApiError && error.status === 400
    && error.reasonCode === ENDPOINT_RUNNER_DISABLED_REASON;
}

/**
 * Copy key for a managed launch refusal. The disabled-runner reason is checked
 * before the status buckets so it is never reported as a generic preview or
 * confirmation failure, and no other status inherits its explanation.
 */
export function launchFailureKey(error: unknown, operation: "review" | "confirm"): string {
  if (endpointRunnerDisabled(error)) return "playbooks.managedLaunch.runnerDisabled";
  const status = error instanceof ApiError ? error.status : 0;
  if (status === 409) return "playbooks.managedLaunch.changed";
  if (status === 401 || status === 403 || status === 404) return "playbooks.managedLaunch.denied";
  return operation === "confirm"
    ? "playbooks.managedLaunch.confirmFailed"
    : "playbooks.managedLaunch.previewFailed";
}
