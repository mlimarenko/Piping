import { useId, useLayoutEffect, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { Info, type LucideIcon } from "lucide-react";
import { useTranslation } from "react-i18next";
import { ActionGroup } from "@/shared/ui-primitives/action-group";
import { Button } from "@/shared/ui-primitives/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/shared/ui-primitives/popover";
import { cn } from "@/shared/lib/utils";
import { usePageChromeHosts, usePageChromeRegistration } from "./pageChromeContext";

interface PageChromeProps {
  title: ReactNode;
  description?: ReactNode;
  /** Accessible name of the description popover trigger when `description` is not plain text. */
  descriptionLabel?: string;
  icon?: LucideIcon;
  actions?: ReactNode;
  /** null reserves the count line while the collection loads. */
  badge?: string | number | null;
  className?: string;
  visible?: boolean;
}

/** A routed page's sole heading and actions live in the application header. */
export default function PageChrome({ title, description, descriptionLabel, icon: Icon, actions, badge, className, visible = true }: PageChromeProps) {
  const id = useId();
  const { t } = useTranslation();
  const { claim } = usePageChromeRegistration();
  const { navigationToken, owner, titleHost } = usePageChromeHosts();
  useLayoutEffect(() => visible ? claim({ id, navigationToken }) : undefined, [claim, id, navigationToken, visible]);
  if (!visible || owner?.id !== id || owner.navigationToken !== navigationToken) return null;
  const infoLabel = descriptionLabel ?? (typeof description === "string" ? description : "Page information");
  const badgeLabel = typeof badge === "number" ? t("items", { count: badge }) : badge;
  return <>
    {titleHost && createPortal(<div data-slot="page-chrome" className={cn("min-w-0 flex-wrap items-center gap-x-2 gap-y-1 sm:flex", className)}>
      <div className="min-w-0 max-w-full items-center gap-2 text-balance sm:flex">
        {Icon && <Icon className="hidden size-4 shrink-0 text-primary sm:block" aria-hidden="true" />}
        <h1 data-slot="app-header-title" className="min-w-0 align-middle text-base font-semibold tracking-tight text-foreground [overflow-wrap:anywhere] max-sm:inline">{title}</h1>
        {description && <Popover><PopoverTrigger asChild><Button variant="ghost" size="icon-sm" className="align-middle" aria-label={infoLabel}><Info className="size-4" aria-hidden="true" /></Button></PopoverTrigger>
          <PopoverContent className="max-w-[calc(100vw-2rem)] text-sm" align="start">{description}</PopoverContent></Popover>}
      </div>
      {badge !== undefined && <span data-slot="page-chrome-badge" className={cn(
        "block max-w-full text-xs tabular-nums text-muted-foreground [overflow-wrap:anywhere]",
        typeof badge !== "string" && "min-h-[1lh] w-[16ch]",
      )}>{badgeLabel}</span>}
    </div>, titleHost)}
    {actions && <PageActions>{actions}</PageActions>}
  </>;
}

/** Active child panels contribute actions without replacing their workspace title. */
export function PageActions({ children, visible = true }: { children: ReactNode; visible?: boolean }) {
  const { actionsHost } = usePageChromeHosts();
  return visible && actionsHost ? createPortal(<ActionGroup data-page-actions="" className="[&>*]:max-w-full [&>div]:flex-wrap">{children}</ActionGroup>, actionsHost) : null;
}
