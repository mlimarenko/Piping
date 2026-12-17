import { useCallback } from "react";
import { useLocation, useNavigate } from "react-router";
import { PLAYBOOK_TAB_ROUTES } from "./playbookNavigation";

export const PLAYBOOK_RETURN_PARAM = "returnTo";

/** Return destinations stay on current automation routes, never a supplied origin. */
export function playbookReturnHref(value: string | null, fallback = PLAYBOOK_TAB_ROUTES.schedules): string {
  if (!value?.startsWith("/playbooks/")) return fallback;
  const url = new URL(value, "https://playbooks.invalid");
  return url.origin === "https://playbooks.invalid" && (url.pathname === PLAYBOOK_TAB_ROUTES.catalog ||
    /^\/playbooks\/(?:projects|jobs|runs|schedules|settings)(?:\/|$)/.test(url.pathname))
    ? url.pathname + url.search + url.hash : fallback;
}

export function withPlaybookReturn(href: string, returnHref: string): string {
  const url = new URL(href, "https://playbooks.invalid");
  url.searchParams.set(PLAYBOOK_RETURN_PARAM, returnHref);
  return url.pathname + url.search + url.hash;
}

const RETURN_ENTRY_STATE_KEY = "playbookReturnEntry";

export interface PlaybookReturnEntryState {
  [RETURN_ENTRY_STATE_KEY]: string;
}

/**
 * History state for a link that opens an editor from a list or card already in
 * history. The editor can then pop back to that exact entry instead of pushing
 * a duplicate of the return address, which left the closed editor behind the
 * card for the browser Back button to reopen.
 */
export function playbookReturnEntryState(returnHref: string): PlaybookReturnEntryState {
  return { [RETURN_ENTRY_STATE_KEY]: returnHref };
}

/** True when this entry can pop to the return entry named by `returnHref`. */
export function isPlaybookReturnEntry(state: unknown, returnHref: string): boolean {
  if (typeof state !== "object" || state === null) return false;
  const value = (state as Record<string, unknown>)[RETURN_ENTRY_STATE_KEY];
  if (typeof value !== "string" || !value.startsWith("/playbooks/")) return false;
  return playbookReturnHref(value) === returnHref;
}

/**
 * One Back handler for every playbook editor opened from a list or card.
 *
 * `returnHref` is the destination already resolved by `playbookReturnHref`; it
 * is re-checked here so a direct entry never navigates to a foreign origin.
 * When the entry carries the return-entry marker, Back pops to that existing
 * list/card; otherwise it replaces the editor with the return address, so the
 * browser Back cannot reopen the form that was just closed.
 */
export function usePlaybookReturnBack(returnHref: string): () => void {
  const navigate = useNavigate();
  const location = useLocation();
  const target = playbookReturnHref(returnHref, PLAYBOOK_TAB_ROUTES.catalog);
  return useCallback(() => {
    if (isPlaybookReturnEntry(location.state, target)) { void navigate(-1); return; }
    void navigate(target, { replace: true });
  }, [location.state, navigate, target]);
}
