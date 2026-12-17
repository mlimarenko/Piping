/**
 * One-time enrollment grant material. The grant never leaves the browser except
 * as its SHA-256 verifier; only the authorized registration interaction may
 * display it, and it is never part of a list, log or cache entry.
 */

const GRANT_BYTES = 32;

function toHex(bytes: Uint8Array): string {
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** 64 lowercase hex characters, the shape the enrollment contract accepts. */
export function generateGrant(): string {
  const bytes = new Uint8Array(GRANT_BYTES);
  crypto.getRandomValues(bytes);
  return toHex(bytes);
}

/** Hex SHA-256 verifier persisted by the API in place of the grant. */
export async function sha256Hex(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return toHex(new Uint8Array(digest));
}

/**
 * The runner reads its grant from stdin, never argv, so the copyable command
 * pipes it once and keeps it out of shell history arguments.
 */
export function buildEnrollmentInvocation(enrollCommand: string, grant: string): string {
  return `printf '%s\\n' '${grant}' | ${enrollCommand}`;
}
