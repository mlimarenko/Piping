import { PanelLeft } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import { useTranslation } from "react-i18next";
import UserMenu from "./UserMenu";
import { usePageChromeHosts } from "@/shared/ui-shared/pageChromeContext";
import { GlobalSearch } from "@/features/search/GlobalSearch";

interface TopBarProps {
  onToggleMobileSidebar?: () => void;
  showMobileToggle?: boolean;
  mobileSidebarOpen?: boolean;
}

const TopBar = ({ onToggleMobileSidebar, showMobileToggle, mobileSidebarOpen = false }: TopBarProps) => {
  const { t } = useTranslation();
  const { owner, actionsBlocked, setTitleHost, setActionsHost } = usePageChromeHosts();

  return (
    <header data-slot="app-header" className="@container/header page-gutters flex min-h-14 shrink-0 flex-wrap items-center gap-y-[8px] border-b border-border bg-background py-[8px] sm:gap-x-4">
      {/* Left: mobile toggle + title */}
      <div className="flex min-w-0 max-w-full flex-1 items-center gap-1 sm:basis-40 sm:gap-2 @max-[18rem]/header:contents">
        {showMobileToggle && (
          <Button id="mobile-navigation-toggle" variant="ghost" size="icon-sm" className="shrink-0 max-sm:-ml-[8px]" onClick={onToggleMobileSidebar} aria-label={t("topBar.toggleSidebar")} aria-haspopup="dialog" aria-expanded={mobileSidebarOpen}>
            <PanelLeft className="h-4 w-4" />
          </Button>
        )}
        <div ref={setTitleHost} data-slot="page-title-host" className="min-w-0 flex-1 @max-[18rem]/header:order-2 @max-[18rem]/header:basis-full" />
        {!owner && <span role="status" className="text-sm text-muted-foreground">{t("loading")}</span>}
      </div>
      <div ref={setActionsHost} data-slot="page-actions-host" hidden={actionsBlocked} inert={actionsBlocked} aria-hidden={actionsBlocked || undefined} className="flex min-w-0 max-w-full flex-wrap items-center gap-2 empty:hidden @min-[32rem]/header:max-w-[calc(100%-20rem)]" />

      {/* Right: user */}
      <div data-slot="top-bar-tools" className="ml-auto flex shrink-0 items-center max-sm:-mr-[8px] sm:gap-1">
        <GlobalSearch />
        <UserMenu />
      </div>
    </header>
  );
};

export default TopBar;
