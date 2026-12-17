import type { ReactNode } from "react";
import { AlertCircle, AlertTriangle, Inbox, Loader2 } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/shared/ui-primitives/button";
import EmptyState from "./EmptyState";
import PageChrome from "./PageChrome";
import PageLayout from "./PageLayout";

interface PageStateProps {
  kind: "loading" | "error" | "empty";
  title?: ReactNode;
  description?: ReactNode;
  action?: ReactNode;
  children?: ReactNode;
}

/** Feedback inside the page canvas; title/navigation remain owned by PageChrome. */
export default function PageState({ kind, title, description, action, children }: PageStateProps) {
  const { t } = useTranslation();
  if (kind === "empty") return <div data-slot="page-state" role="status">
    <EmptyState icon={Inbox} title={title ?? t("noResults")} description={description} actions={action}>{children}</EmptyState>
  </div>;
  if (kind === "error") return <div data-slot="page-state" className="flex min-w-0 flex-wrap items-start gap-2 px-4 py-4">
    <div role="alert" className="flex min-w-0 items-start gap-2">
      <AlertTriangle className="size-5 shrink-0 text-destructive" aria-hidden />
      <div className="min-w-0">
        <h2 className="text-sm font-semibold text-foreground">{title ?? t("dataTable.errorTitle")}</h2>
        {description && <p className="text-sm leading-relaxed text-muted-foreground">{description}</p>}
      </div>
    </div>
    {action}
    {children && <div className="basis-full">{children}</div>}
  </div>;
  return <div data-slot="page-state" role="status"
    className="flex min-w-0 flex-wrap items-start gap-2 px-4 py-4">
    <Loader2 className="size-5 shrink-0 text-muted-foreground motion-safe:animate-spin" aria-hidden />
    <div className="min-w-0">
      <p className="text-sm font-medium text-foreground">{title ?? t("loading")}</p>
      {description && <p className="text-sm leading-relaxed text-muted-foreground">{description}</p>}
      {children}
    </div>
    {action}
  </div>;
}

export function PageRenderError({ reset, visible = true }: { reset: () => void; visible?: boolean }) {
  const { t } = useTranslation();
  return <PageLayout>
    <PageChrome title={t("dataTable.errorTitle")} icon={AlertCircle} visible={visible} />
    <PageState kind="error" title={t("unknownError")} action={<Button onClick={reset}>{t("retry")}</Button>} />
  </PageLayout>;
}
