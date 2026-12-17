import { useLocation, Link } from "react-router";
import { ChevronDown, PanelLeftClose } from "lucide-react";
import { useState, useMemo } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "@/shared/lib/utils";
import { navLabelClass, navLabelIconClass } from "@/shared/ui-shared/navLabel";
import PipingLogo from "@/shared/ui-shared/PipingLogo";
import { Hint } from "@/shared/ui-shared/Hint";
import { useBranding } from "@/app/BrandingContext";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger } from "@/shared/ui-primitives/dropdown-menu";
import { AssistantLauncher } from "@/features/assistant";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { resolveNavigation, visibleNavigation, type NavItem } from "@/app/navigation";

interface AppSidebarProps {
  collapsed: boolean;
  onToggle: () => void;
  onNavigate?: () => void;
}

const focusOutline = "focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2";
const row = "flex min-h-11 w-full items-start gap-[8px] rounded-md px-[8px] py-3 text-left text-sm md:min-h-9 md:py-2 pointer-coarse:min-h-11 pointer-coarse:py-3";
const rail = "flex size-10 shrink-0 items-center justify-center rounded-md pointer-coarse:size-[44px]";
const idle = "text-sidebar-foreground hover:bg-sidebar-accent hover:text-foreground focus-visible:outline-sidebar-ring";
const selected = "bg-sidebar-primary font-semibold text-sidebar-primary-foreground focus-visible:outline-sidebar-primary-foreground";

function SidebarLink({ item, label, active, collapsed = false, onNavigate }: {
  item: NavItem;
  label: string;
  active: boolean;
  collapsed?: boolean;
  onNavigate?: () => void;
}) {
  const Icon = item.icon;
  const link = (
    <Link
      to={item.path}
      onClick={onNavigate}
      aria-current={active ? "page" : undefined}
      aria-label={collapsed ? label : undefined}
      className={cn(collapsed ? rail : row, focusOutline, active ? selected : idle)}
    >
      <Icon className={cn("size-4 shrink-0", !collapsed && navLabelIconClass)} aria-hidden="true" />
      {!collapsed && <span className={navLabelClass}>{label}</span>}
    </Link>
  );
  return collapsed ? <Hint content={label} side="right">{link}</Hint> : link;
}

const AppSidebar = ({ collapsed, onToggle, onNavigate }: AppSidebarProps) => {
  const location = useLocation();
  const { t } = useTranslation();
  const { appName } = useBranding();
  const permissions = usePermissions();

  const visibleSections = useMemo(() => visibleNavigation(permissions, "sidebar"), [permissions]);
  const owner = resolveNavigation(location.pathname, location.search);
  const activeSection = visibleSections.find(section => section.labelKey === owner.section?.labelKey);
  const activeItem = activeSection?.items.find(item => item.labelKey === owner.item?.labelKey);
  const activeGroupKey = activeItem && activeSection && activeSection.items.length > 1 ? activeSection.labelKey : undefined;
  const destinationKey = activeItem?.labelKey;
  const [disclosure, setDisclosure] = useState({ destinationKey, activeGroupKey, open: activeGroupKey });
  if (disclosure.destinationKey !== destinationKey || disclosure.activeGroupKey !== activeGroupKey) {
    setDisclosure({ destinationKey, activeGroupKey, open: activeGroupKey });
  }

  const itemLabel = (item: NavItem) => t(item.labelKey, { defaultValue: item.labelDefault });
  const toggleLabel = t("topBar.toggleSidebar");

  return (
    <aside
      data-slot="app-sidebar"
      className={cn(
        "flex h-full max-w-full shrink-0 flex-col border-r border-sidebar-border bg-sidebar transition-[width] duration-150 motion-reduce:transition-none",
        collapsed ? "w-14" : "w-64 md:max-w-[42vw]"
      )}
    >
      <Hint content={collapsed ? toggleLabel : undefined} side="right"><button
        type="button"
        onClick={onToggle}
        aria-label={toggleLabel}
        className={cn(
          "flex h-14 w-full shrink-0 items-center border-b border-sidebar-border transition-colors hover:bg-sidebar-accent",
          collapsed ? "justify-center px-1" : "justify-between px-4"
        )}
      >
        {collapsed ? (
          <PipingLogo size={22} />
        ) : (
          <div className="flex w-full items-center gap-2">
            <PipingLogo size={22} />
            <span className="text-base font-semibold text-foreground tracking-tight truncate">{appName}</span>
            <PanelLeftClose className="ml-auto size-4 text-muted-foreground" aria-hidden="true" />
          </div>
        )}
      </button></Hint>

      <nav className={cn("flex flex-1 flex-col gap-0.5 overflow-y-auto p-[8px]", collapsed && "items-center px-1")} aria-label={t("nav.mainNavigation")}>
        {visibleSections.map(section => {
          const isOpen = disclosure.open === section.labelKey;
          const sectionActive = activeGroupKey === section.labelKey;
          const Icon = section.icon;
          const label = t(section.labelKey);

          if (section.items.length === 1) {
            const item = section.items[0]!;
            return <SidebarLink
              key={section.labelKey}
              item={item}
              label={item.path === section.basePath ? label : itemLabel(item)}
              active={item === activeItem}
              collapsed={collapsed}
              onNavigate={onNavigate}
            />;
          }

          if (collapsed) {
            return (
              <DropdownMenu key={section.labelKey}>
                <Hint content={label} side="right"><DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    className={cn(rail, focusOutline, sectionActive ? selected : idle)}
                    aria-label={label}
                  >
                    <Icon className="size-4 shrink-0" aria-hidden="true" />
                  </button>
                </DropdownMenuTrigger></Hint>
                <DropdownMenuContent
                  side="right"
                  align="start"
                  sideOffset={6}
                  className="w-56 p-1 border-border/40"
                  aria-label={label}
                >
                  <DropdownMenuLabel className="text-xs text-muted-foreground">{label}</DropdownMenuLabel>
                  {section.items.map(item => {
                    const ItemIcon = item.icon;
                    return (
                      <DropdownMenuItem key={item.path} asChild className={cn("min-h-9", item === activeItem && "font-semibold")}>
                        <Link to={item.path} onClick={onNavigate} aria-current={item === activeItem ? "page" : undefined}>
                          <ItemIcon aria-hidden="true" />
                          <span className="min-w-0 break-words">{itemLabel(item)}</span>
                        </Link>
                      </DropdownMenuItem>
                    );
                  })}
                </DropdownMenuContent>
              </DropdownMenu>
            );
          }

          return (
            <div key={section.labelKey} className="flex flex-col gap-0.5">
              <button
                type="button"
                onClick={() => setDisclosure({ destinationKey, activeGroupKey, open: isOpen ? undefined : section.labelKey })}
                className={cn(
                  row, idle, focusOutline, "font-medium", sectionActive && "text-primary"
                )}
                aria-expanded={isOpen}
              >
                <Icon className={cn("size-4", navLabelIconClass)} aria-hidden="true" />
                <span className={navLabelClass}>{label}</span>
                <ChevronDown className={cn(
                  navLabelIconClass,
                  "size-3.5",
                  !isOpen && "-rotate-90"
                )} aria-hidden="true" />
              </button>

              {isOpen && (
                <div className="ml-[12px] flex flex-col gap-0.5 border-l border-sidebar-border pl-[8px]">
                  {section.items.map(item => <SidebarLink
                    key={item.path}
                    item={item}
                    label={itemLabel(item)}
                    active={item === activeItem}
                    onNavigate={onNavigate}
                  />)}
                </div>
              )}
            </div>
          );
        })}
      </nav>

      <div className={cn("shrink-0 border-t border-sidebar-border p-2", collapsed && "px-1")}>
        <AssistantLauncher collapsed={collapsed} />
      </div>

    </aside>
  );
};

export default AppSidebar;
