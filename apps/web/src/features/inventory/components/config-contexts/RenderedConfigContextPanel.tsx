import { useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQuery } from "@tanstack/react-query";
import { Loader2, AlertCircle, Check, Copy } from "lucide-react";
import FormSection from "@/shared/ui-shared/FormSection";
import { Hint } from "@/shared/ui-shared/Hint";
import {
  getRenderedConfigContext,
  type ConfigContextEntityKind,
} from "@/features/inventory/config-contexts-api";
import { useSetting } from "@/shared/settings/hooks";
import {
  CONFIG_CONTEXT_FORMATS,
  CONFIG_CONTEXT_FORMAT_SETTING_KEY,
  DEFAULT_CONFIG_CONTEXT_FORMAT,
  type ConfigContextFormat,
} from "@/shared/settings/registry";
import { serializeStructured } from "@/shared/lib/structuredFormat";
import { writeBrowserClipboardText } from "@/shared/lib/clipboard";
import { notify } from "@/shared/lib/notifications";
import { Button } from "@/shared/ui-primitives/button";
import { cn } from "@/shared/lib/utils";

interface RenderedConfigContextPanelProps {
  kind: ConfigContextEntityKind;
  entityId: string;
  /**
   * Render the panel's own "Config context" title + hint. Off when the panel is
   * embedded under a section header that already names it (e.g. the inspector),
   * so the title is not duplicated.
   */
  showHeader?: boolean;
}

/** True when the rendered context is effectively empty (no keys). */
function isEmptyObject(value: unknown): boolean {
  return (
    value === null ||
    value === undefined ||
    (typeof value === "object" && !Array.isArray(value) && Object.keys(value).length === 0)
  );
}

function FormatSwitcher({
  value,
  onChange,
  label,
}: {
  value: ConfigContextFormat;
  onChange: (next: ConfigContextFormat) => void;
  label: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className="inline-flex shrink-0 overflow-hidden rounded-md border border-border"
    >
      {CONFIG_CONTEXT_FORMATS.map((format) => {
        const active = format === value;
        return (
          <button
            key={format}
            type="button"
            aria-pressed={active}
            onClick={() => onChange(format)}
            className={cn(
              "min-h-8 px-2 text-sm font-medium transition-colors",
              "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
              active
                ? "bg-primary/15 text-primary"
                : "text-muted-foreground hover:bg-accent/20 hover:text-foreground",
            )}
          >
            {format}
          </button>
        );
      })}
    </div>
  );
}

/**
 * Read-only "Config context" panel for a device/VM detail surface. Shows the
 * RENDERED merged context — inherited config contexts overlaid with this
 * entity's `local_context_data` (local wins, NetBox semantics) — plus the
 * contributing contexts in resolution order when present. The display format
 * (JSON / YAML / TOML) follows the effective `inventory.config_context.format`
 * setting (instance default + per-user override; default JSON) and the inline
 * switcher writes the user override.
 */
const RenderedConfigContextPanel = ({
  kind,
  entityId,
  showHeader = true,
}: RenderedConfigContextPanelProps) => {
  const { t } = useTranslation();
  const format = useSetting<ConfigContextFormat>(
    CONFIG_CONTEXT_FORMAT_SETTING_KEY,
    DEFAULT_CONFIG_CONTEXT_FORMAT,
  );
  const [copied, setCopied] = useState(false);

  const query = useQuery({
    queryKey: ["inventory", "config-context", kind, entityId],
    queryFn: ({ signal }) => getRenderedConfigContext(kind, entityId, signal),
  });

  const serialized = useMemo(
    () => serializeStructured(query.data?.rendered, format.value),
    [query.data, format.value],
  );
  const sources = query.data?.sources ?? [];
  const hasLocal = !isEmptyObject(query.data?.local_context_data);
  const empty = isEmptyObject(query.data?.rendered);

  const copy = () => {
    void writeBrowserClipboardText(serialized.text).then(
      () => {
        setCopied(true);
        window.setTimeout(() => setCopied(false), 1200);
      },
      () => notify("warning", t("connections.clipboard.receiveUnavailable")),
    );
  };

  const CopyIcon = copied ? Check : Copy;

  const content = (
    <>
      {query.isPending ? (
        <div role="status" className="flex items-center gap-2 py-2 text-sm text-muted-foreground">
          <Loader2 aria-hidden="true" className="size-4 animate-spin" />{t("loading")}
        </div>
      ) : query.isError ? (
        <div role="alert" className="flex flex-wrap items-center gap-2 text-sm">
          <AlertCircle aria-hidden="true" className="size-4 text-status-negative" />
          {t("configContexts.loadFailed")}
          <Button type="button" size="sm" variant="outline" onClick={() => void query.refetch()}>{t("retry")}</Button>
        </div>
      ) : empty ? (
        <p className="text-sm text-muted-foreground">{t("configContexts.rendered.empty")}</p>
      ) : (
        <>
          <div className="flex flex-wrap items-start justify-between gap-2">
            <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1">
              {sources.map((source) => (
                <Hint passive key={source.context_id} content={t("configContexts.rendered.sourceWeight", { weight: source.weight })}><span
                  tabIndex={0}
                  className="surface-chip inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-xs text-muted-foreground"
                >
                  {source.context_name}
                  <span className="font-mono tabular-nums text-foreground/45">{source.weight}</span>
                </span></Hint>
              ))}
              {hasLocal && (
                <span className="inline-flex items-center gap-1 rounded bg-primary/15 px-1.5 py-0.5 text-xs font-medium text-primary">
                  {t("configContexts.rendered.localLayer")}
                </span>
              )}
            </div>
            <FormatSwitcher
              value={format.value}
              onChange={(next) => format.setValue(next)}
              label={t("configContexts.rendered.formatLabel")}
            />
          </div>

          <div className="relative">
            <Hint content={copied ? t("copied") : t("copy")}><button
              type="button"
              onClick={copy}
              aria-label={t("copy")}
              className={cn(
                "absolute right-1.5 top-1.5 inline-flex size-9 items-center justify-center rounded-sm",
                "text-muted-foreground transition-colors hover:bg-accent/40 hover:text-foreground",
                "focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring",
                copied && "text-primary",
              )}
            >
              <CopyIcon className="h-3 w-3" />
            </button></Hint>
            <pre className="max-h-[260px] overflow-auto rounded-md border border-border bg-background p-2.5 pr-9 font-mono text-[11px] leading-relaxed text-foreground">
              {serialized.text}
            </pre>
            {serialized.fellBackToJson && (
              <p className="mt-1 text-xs text-muted-foreground">
                {t("configContexts.rendered.tomlFallback")}
              </p>
            )}
          </div>
        </>
      )}
    </>
  );
  return showHeader ? (
    <FormSection title={t("configContexts.rendered.section")} description={t("configContexts.rendered.hint")} contentClassName="flex flex-col gap-2">
      {content}
    </FormSection>
  ) : <div className="flex min-w-0 flex-col gap-2">{content}</div>;
};

export default RenderedConfigContextPanel;
