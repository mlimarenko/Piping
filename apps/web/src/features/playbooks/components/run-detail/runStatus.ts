import type { useTranslation } from "react-i18next";

import { type RunPhase } from "@/features/playbooks/runPhase";

// ---------------------------------------------------------------------------
// Phase → badge variant helpers
// ---------------------------------------------------------------------------

export function phaseVariant(
  phase: RunPhase,
  anyFailed: boolean,
  anyCanceled: boolean,
  anyUnreported = false,
) {
  if (phase === "finished") {
    if (anyFailed) return "status-failed" as const;
    if (anyCanceled) return "status-staging" as const;
    if (anyUnreported) return "status-neutral" as const;
    return "status-active" as const;
  }
  if (phase === "running") return "status-staging" as const;
  return "secondary" as const;
}

export function phaseLabel(
  phase: RunPhase,
  anyFailed: boolean,
  anyCanceled: boolean,
  anyUnreported: boolean,
  t: ReturnType<typeof useTranslation>["t"],
) {
  if (phase === "running") return t("playbooks.runDetail.phase.running");
  if (phase === "finished") {
    if (anyFailed) return t("playbooks.runDetail.phase.failed");
    if (anyCanceled) return t("playbooks.runStatus.canceled");
    if (anyUnreported) return t("playbooks.runStatus.unreported");
    return t("playbooks.runDetail.phase.succeeded");
  }
  return t("playbooks.runDetail.phase.pending");
}

// ---------------------------------------------------------------------------
// Elapsed — seconds → "1m 5s"; the ticking hook stays with the panel
// ---------------------------------------------------------------------------

export function durationSeconds(start: string | null | undefined, end: string | null | undefined): number | undefined {
  if (!start || !end) return undefined;
  const seconds = Math.round((Date.parse(end) - Date.parse(start)) / 1000);
  return Number.isFinite(seconds) ? Math.max(0, seconds) : undefined;
}

export function formatElapsed(seconds: number, locale?: string): string {
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  const sec = new Intl.NumberFormat(locale, { style: "unit", unit: "second", unitDisplay: "narrow" }).format(s);
  if (!m) return sec;
  const min = new Intl.NumberFormat(locale, { style: "unit", unit: "minute", unitDisplay: "narrow" }).format(m);
  return `${min} ${sec}`;
}
