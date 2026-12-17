/** One execution environment as a launch form names it. */
export type LaunchEnvironmentChoice = { id: string; name: string };

/**
 * The single precedence owner for a project-source launch environment:
 * a deliberate choice, then the repeat draft's pinned environment, then the
 * installation default. A list row is never consulted here.
 */
export function resolveLaunchEnvironment({
  chosen,
  pinned,
  serverDefault,
}: {
  chosen?: LaunchEnvironmentChoice | null;
  pinned?: LaunchEnvironmentChoice | null;
  serverDefault?: LaunchEnvironmentChoice | null;
}): LaunchEnvironmentChoice | null {
  return chosen ?? pinned ?? serverDefault ?? null;
}

/**
 * True only for the installation-owned packaged runner. PIP-813 seeds exactly
 * `{ "system": true, "owner": "packaged_runner" }`; the API refuses to update or
 * delete that row, so the UI must not offer it as an editable environment.
 */
export function isInstallationEnvironment(environment: unknown): boolean {
  if (typeof environment !== "object" || environment === null) return false;
  const metadata = (environment as { metadata?: unknown }).metadata;
  if (typeof metadata !== "object" || metadata === null || Array.isArray(metadata)) return false;
  const marker = metadata as Record<string, unknown>;
  return marker.system === true && marker.owner === "packaged_runner";
}
