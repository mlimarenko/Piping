import { Link } from "react-router";
import { useTranslation } from "react-i18next";
import {
  Activity,
  BookOpen,
  Copy,
  KeyRound,
  ScrollText,
} from "lucide-react";
import PageChrome from "@/shared/ui-shared/PageChrome";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { Hint } from "@/shared/ui-shared/Hint";
import SurfaceCard, { SurfaceCardContent } from "@/shared/ui-shared/SurfaceCard";
import { Badge } from "@/shared/ui-primitives/badge";
import { Button } from "@/shared/ui-primitives/button";
import { notify } from "@/shared/lib/notifications";
import { writeBrowserClipboardText } from "@/shared/lib/clipboard";

const START_STEPS = ["step1", "step2", "step3"] as const;

const DOCS_URL = "https://piping.space/docs/mcp";
const CREATE_TOKEN_TO = "/user/settings?create=token";

const McpAdminPage = () => {
  const { t } = useTranslation();
  // The audit link leads to a VIEW_AUDIT-gated route; MCP onboarding itself stays
  // available to every authenticated caller because it uses a personal PAT.
  const { can } = usePermissions();
  const canOpenAudit = can("VIEW_AUDIT", "AUDIT_EVENT", "entry");
  const endpoint =
    typeof window === "undefined" ? "/api/v1/mcp" : `${window.location.origin}/api/v1/mcp`;
  const clientConfig = JSON.stringify(
    {
      mcpServers: {
        piping: {
          url: endpoint,
          headers: { Authorization: "Bearer <your-api-token>" },
        },
      },
    },
    null,
    2,
  );

  const copy = async (value: string) => {
    try {
      await writeBrowserClipboardText(value);
      notify("success", t("mcpAdmin.copied"));
    } catch {
      notify("error", t("mcpAdmin.copyFailed"));
    }
  };
  const copyButton = (label: string, value: string) => (
    <Hint content={label}>
      <Button type="button" variant="ghost" size="icon-sm" aria-label={label} onClick={() => void copy(value)}>
        <Copy aria-hidden className="size-4" />
      </Button>
    </Hint>
  );

  return (
    <div className="flex min-w-0 flex-col gap-6">
      <PageChrome
        title={t("mcpAdmin.title")}
        icon={Activity}
        description={t("mcpAdmin.description")}
        badge={t("mcpAdmin.badge")}
        actions={
          <>
            <Button asChild variant="outline" size="sm" className="gap-1.5">
              <a href={DOCS_URL} target="_blank" rel="noopener noreferrer">
                <BookOpen className="h-3.5 w-3.5" />
                {t("mcpAdmin.actions.openDocs")}
              </a>
            </Button>
            {canOpenAudit && (
              <Button asChild variant="outline" size="sm" className="gap-1.5">
                <Link to="/audit-logs">
                  <ScrollText className="h-3.5 w-3.5" />
                  {t("mcpAdmin.actions.openAudit")}
                </Link>
              </Button>
            )}
            <Button asChild className="gap-1.5">
              <Link to={CREATE_TOKEN_TO}>
                <KeyRound className="h-3.5 w-3.5" />
                {t("mcpAdmin.actions.createToken")}
              </Link>
            </Button>
          </>
        }
      />

      <SurfaceCard className="@container">
        <SurfaceCardContent className="grid gap-5 p-[min(1rem,16px)] [overflow-wrap:anywhere] @3xl:grid-cols-2">
          <section className="min-w-0 space-y-3.5">
            <h2 className="text-sm font-semibold text-foreground">{t("mcpAdmin.start.title")}</h2>
            <ol className="space-y-2.5">
              {START_STEPS.map((key, index) => (
                <li key={key} className="flex gap-3">
                  <span className="flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-accent text-xs font-semibold text-primary">
                    {index + 1}
                  </span>
                  <p className="min-w-0 break-words text-sm leading-relaxed text-muted-foreground">
                    {t(`mcpAdmin.start.${key}`)}
                  </p>
                </li>
              ))}
            </ol>
            <div className="flex flex-wrap items-center gap-2 pt-2">
              <h3 className="text-sm font-medium">{t("mcpAdmin.endpoint.title")}</h3>
              <Badge variant="secondary" className="rounded-md text-xs">
                2025-06-18
              </Badge>
            </div>
            <div className="flex min-w-0 items-center gap-2 rounded-md bg-background px-3 py-1">
              <code className="min-w-0 flex-1 font-mono text-sm text-foreground [overflow-wrap:anywhere]">{endpoint}</code>
              {copyButton(t("mcpAdmin.endpoint.copy"), endpoint)}
            </div>
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
              {t("mcpAdmin.endpoint.description")}
            </p>

          </section>
          <section className="min-w-0">
            <div className="flex items-center justify-between gap-2">
              <h2 className="text-sm font-semibold">{t("mcpAdmin.config.title")}</h2>
              {copyButton(t("mcpAdmin.config.copy"), clientConfig)}
            </div>
            <pre className="mt-2 whitespace-pre-wrap rounded-md bg-background p-[min(.75rem,12px)] font-mono text-xs leading-relaxed [overflow-wrap:anywhere]">
              {clientConfig}
            </pre>
            <p className="mt-2 text-xs leading-relaxed text-muted-foreground">
              {t("mcpAdmin.config.note")}
            </p>
          </section>
        </SurfaceCardContent>
      </SurfaceCard>
    </div>
  );
};

export default McpAdminPage;
