import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/shared/ui-primitives/button";

import { ApiError } from "@/shared/api/client";
import FormSelect, { type FormSelectOption } from "@/shared/ui-shared/FormSelect";
import {
  useSelectableSiteRunners,
  type SelectableSiteRunner,
  type SiteRunnerSelection,
} from "./selectableSiteRunners";

const BUNDLED_VALUE = "__bundled_runner__";

/** The dispatched option value carries both the runner identity and generation. */
function runnerValue(runner: SelectableSiteRunner): string {
  return `runner:${runner.runner_id}:${runner.generation}`;
}

/** A saved reference that is no longer a current choice keeps its own value. */
function savedValue(selection: SiteRunnerSelection): string {
  return `saved:${selection.runner_id}:${selection.generation}`;
}

function parseRunnerValue(value: string): { runner_id: string; generation: number } | null {
  if (!value.startsWith("runner:")) return null;
  const rest = value.slice("runner:".length);
  const separator = rest.lastIndexOf(":");
  if (separator <= 0) return null;
  const generation = Number(rest.slice(separator + 1));
  if (!Number.isSafeInteger(generation)) return null;
  return { runner_id: rest.slice(0, separator), generation };
}

export interface SiteRunnerFieldProps {
  value: SiteRunnerSelection | null;
  onChange: (runner: SelectableSiteRunner | null) => void;
  /** Load choices only where the workflow can address a site runner. */
  enabled?: boolean;
  disabled?: boolean;
  /** Keep the explicit bundled-runner choice. Defaults to true. */
  allowBundled?: boolean;
  required?: boolean;
  id?: string;
  label?: ReactNode;
  hint?: ReactNode;
  className?: string;
}

type SavedState = "none" | "current" | "missing" | "stale";

/**
 * One operator-facing site-runner field for managed launches, schedules and the
 * future Git Source view. Choices come only from the server-filtered
 * permissions-scoped read; the bundled runner is an explicit mutually exclusive
 * option and a stale saved reference is shown, never silently replaced.
 */
export function SiteRunnerField({
  value,
  onChange,
  enabled = true,
  disabled = false,
  allowBundled = true,
  required = false,
  id,
  label,
  hint,
  className,
}: Readonly<SiteRunnerFieldProps>) {
  const { t } = useTranslation();
  const generatedId = useId();
  const fieldId = id ?? generatedId;
  const choices = useSelectableSiteRunners(enabled);
  const loading = enabled && choices.isPending;
  const failed = enabled && choices.isError;
  const available = choices.data ?? [];
  const savedChoice = value
    ? available.find((runner) => runner.runner_id === value.runner_id)
    : undefined;
  const savedState: SavedState = !value
    ? "none"
    : !savedChoice
      ? "missing"
      : savedChoice.generation === value.generation
        ? "current"
        : "stale";
  const stateLabel = savedState === "current" && savedChoice
    ? savedChoice.name
    : savedState === "stale"
      ? t("siteRunnerField.staleGeneration")
      : savedState === "missing"
        ? t("siteRunnerField.unavailable")
        : t("siteRunnerField.bundled");

  const options: FormSelectOption<string>[] = [
    ...(allowBundled
      ? [{ value: BUNDLED_VALUE, label: t("siteRunnerField.bundled") }]
      : []),
    ...(value && (savedState === "missing" || savedState === "stale")
      ? [{ value: savedValue(value), label: stateLabel, disabled: true }]
      : []),
    ...available.map((runner) => ({
      value: runnerValue(runner),
      label: `${runner.name} · ${runner.site_name}${runner.site_slug ? ` (${runner.site_slug})` : ""} · ${t("siteRunnerField.online")}`,
    })),
  ];
  const displayValue = savedState === "current" && savedChoice
    ? runnerValue(savedChoice)
    : value && (savedState === "missing" || savedState === "stale")
      ? savedValue(value)
      : allowBundled
        ? BUNDLED_VALUE
        : "";

  return (
    <div className={className}>
      <FormSelect
        id={fieldId}
        label={label ?? t("siteRunnerField.label")}
        help={hint}
        required={required}
        value={displayValue}
        onValueChange={(next) => {
          if (next === BUNDLED_VALUE) {
            onChange(null);
            return;
          }
          const parsed = parseRunnerValue(next);
          if (!parsed) return;
          const runner = available.find((candidate) =>
            candidate.runner_id === parsed.runner_id
            && candidate.generation === parsed.generation);
          if (runner) onChange(runner);
        }}
        options={options}
        disabled={disabled || loading}
        placeholder={t("siteRunnerField.placeholder")}
      />
      {loading && (
        <p role="status" className="mt-1 text-xs text-muted-foreground">
          {t("siteRunnerField.loading")}
        </p>
      )}
      {failed && (
        <p role="alert" className="mt-1 flex flex-wrap items-center gap-2 text-xs text-destructive">
          {choices.error instanceof ApiError && [401, 403].includes(choices.error.status)
            ? t("siteRunnerField.denied")
            : t("siteRunnerField.loadFailed")}
          <Button type="button" size="sm" variant="outline" onClick={() => void choices.refetch()}>
            {t("retry")}
          </Button>
        </p>
      )}
      {!loading && !failed && available.length === 0 && (
        <p role="status" className="mt-1 text-xs text-muted-foreground">
          {t("siteRunnerField.empty")}
        </p>
      )}
      {savedState === "stale" && !loading && (
        <p role="status" className="mt-1 text-xs text-status-warning">
          {t("siteRunnerField.staleGenerationHint")}
        </p>
      )}
      {savedState === "missing" && !loading && !failed && (
        <p role="status" className="mt-1 text-xs text-status-warning">
          {t("siteRunnerField.unavailableHint")}
        </p>
      )}
    </div>
  );
}
