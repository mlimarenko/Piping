import type { TFunction } from "i18next";
import type { PlaybookTargetSet } from "@/features/playbooks/api";

export function targetSetLabel(t: TFunction, targetSet?: PlaybookTargetSet) {
  if (!targetSet) return "—";
  return `${targetSet.name} · ${t(`playbooks.page.targetSetMode.${targetSet.mode}`)}`;
}

/**
 * Describe a fixed daily or weekly time; other cron forms stay in notation.
 */
export function describeScheduleCron(t: TFunction, expression: string, locale?: string): string | null {
  const simple = /^(\d{1,2}) (\d{1,2}) \* \* (\*|[1-7])$/.exec(expression.trim());
  if (!simple || Number(simple[1]) >= 60 || Number(simple[2]) >= 24) return null;
  const time = `${simple[2]!.padStart(2, "0")}:${simple[1]!.padStart(2, "0")}`;
  if (simple[3] === "*") return t("playbooks.page.schedules.dailyAt", { time });
  // The scheduler's Saffron parser numbers Sunday as 1, not 0.
  const weekday = new Intl.DateTimeFormat(locale, { weekday: "long", timeZone: "UTC" })
    .format(new Date(Date.UTC(2024, 0, 6 + Number(simple[3]))));
  return t("playbooks.page.schedules.weeklyAt", { weekday, time });
}

export function formatDateTime(value?: string | null, locale?: string, options?: Intl.DateTimeFormatOptions) {
  if (!value) return "—";
  try { return new Date(value).toLocaleString(locale, options); }
  catch { return value; }
}

export function asJsonObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) return {};
  return value as Record<string, unknown>;
}

export function jsonObjectSize(value: unknown): number {
  return Object.keys(asJsonObject(value)).length;
}
