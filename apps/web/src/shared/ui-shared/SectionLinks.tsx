import { useLayoutEffect, useRef, type ComponentType, type ReactNode } from "react";
import { Link, type LinkProps, type To } from "react-router";
import { cn } from "@/shared/lib/utils";
import { revealHorizontally } from "@/shared/ui-primitives/horizontal-viewport";
import "@/shared/ui-primitives/tabs.css";
import { Hint } from "./Hint";
import TabStrip from "./TabStrip";

export interface SectionLinkItem<TValue extends string = string> {
  value: TValue;
  label: string;
  to: To;
  icon?: ComponentType<{ className?: string; "aria-hidden"?: boolean }>;
  /** null reserves a pending count; undefined means this link has no count. */
  badge?: ReactNode;
}

function SectionBadge({ value }: { value: ReactNode }) {
  return <span data-slot="section-link-badge" className="inline-flex h-[1lh] w-[5.25ch] shrink-0 items-center justify-center whitespace-nowrap text-xs tabular-nums">
    {typeof value === "number" && value > 9999
      ? <Hint passive content={String(value)}><span aria-label={String(value)}>9999+</span></Hint>
      : value}
  </span>;
}

interface SectionLinksProps<TValue extends string> {
  items: readonly SectionLinkItem<TValue>[];
  activeValue: TValue;
  label: string;
  className?: string;
  linkOptions?: Pick<LinkProps, "replace" | "state" | "preventScrollReset">;
  onNavigate?: (value: TValue) => void;
  /** Folder links match the in-place tabs; inline links form a compact switcher. */
  variant?: "tabs" | "inline";
}

/** URL sections use links; in-page panels use SectionTabs with TabsContent. */
export default function SectionLinks<TValue extends string>({
  items, activeValue, label, className, linkOptions, onNavigate, variant = "tabs",
}: SectionLinksProps<TValue>) {
  const navRef = useRef<HTMLElement>(null);
  const following = useRef(true);
  const expectedScroll = useRef(0);
  const membership = JSON.stringify(items.map(item => item.value));
  const folders = variant === "tabs";
  useLayoutEffect(() => {
    if (!folders) return;
    const nav = navRef.current;
    if (!nav) return;
    const active = nav.querySelector<HTMLElement>('[aria-current="page"]');
    following.current = true;
    if (active) expectedScroll.current = revealHorizontally(nav, active);
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const focused = nav.querySelector<HTMLElement>("a:focus-visible");
      const target = focused ?? active;
      if (target && following.current) expectedScroll.current = revealHorizontally(nav, target);
    });
    observer.observe(nav);
    nav.querySelectorAll<HTMLElement>('[data-slot="section-link"]').forEach(link => observer.observe(link));
    return () => observer.disconnect();
  }, [activeValue, folders, membership]);
  const navigation = (
    <div className={cn("min-w-0 max-w-full shrink-0 text-sm", folders ? "folder-tabs folder-tabs__strip" : className)}
      data-slot="section-links-frame" data-variant={variant}>
      <nav ref={navRef} aria-label={label} data-slot="section-links" data-tabs-viewport={folders ? "" : undefined}
        onFocus={(event) => {
          if (!folders) return;
          following.current = true;
          expectedScroll.current = revealHorizontally(event.currentTarget, event.target);
        }}
        onScroll={(event) => {
          // Removing the paging buttons can clamp scrollLeft before the resize callback.
          const nav = event.currentTarget;
          const expected = Math.min(Math.abs(expectedScroll.current), nav.scrollWidth - nav.clientWidth);
          if (Math.abs(Math.abs(nav.scrollLeft) - expected) > 1) following.current = false;
        }}
        className={folders ? "folder-tabs__viewport" : undefined}>
        <div className={folders ? "folder-tabs__list" : "flex flex-wrap gap-1"}>
        {items.map(({ value, label: title, to, icon: Icon, badge }) => (
          <Link
            {...linkOptions}
            key={value}
            to={to}
            aria-current={value === activeValue ? "page" : undefined}
            data-slot="section-link"
            data-tab-label={folders ? title : undefined}
            className={cn("inline-flex items-center justify-center gap-2", folders ? "folder-tabs__tab"
              : "min-h-11 rounded-md px-3 font-medium text-muted-foreground hover:bg-accent hover:text-foreground aria-[current=page]:bg-card aria-[current=page]:text-foreground",
              badge !== undefined && "gap-1 pe-1")}
            onClick={onNavigate ? (event) => {
              if (!event.defaultPrevented && event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
                onNavigate(value);
              }
            } : undefined}
          >
            {Icon ? <Icon className="size-4 shrink-0" aria-hidden /> : null}
            <span className="min-w-0">{title}</span>
            {badge !== undefined && <>{" "}<SectionBadge value={badge} /></>}
          </Link>
        ))}
        </div>
      </nav>
    </div>
  );
  return folders ? <TabStrip className={cn("w-full", className)}>{navigation}</TabStrip> : navigation;
}
