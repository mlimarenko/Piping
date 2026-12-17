import type { SyncProvider } from "@/shared/api/types";

/**
 * The one owner of the saved-preflight guard for the explicit connection check.
 *
 * A PVE check needs a node and a VM id that are already saved; a half or absent
 * pair is not a usable scope, so the check must not be sent.
 */
export function sourcePreflightMissing(provider: SyncProvider): boolean {
  if (provider.providerId !== "proxmox") return false;
  const node = provider.config.preflight_node;
  const vmid = provider.config.preflight_vmid;
  return !(typeof node === "string" && node.length > 0 && typeof vmid === "number");
}
