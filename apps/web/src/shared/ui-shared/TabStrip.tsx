import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useTranslation } from "react-i18next";
import { Button } from "@/shared/ui-primitives/button";
import { COMPACT_ICON_BOX } from "@/shared/ui-primitives/controlSize";
import { cn } from "@/shared/lib/utils";

// An edge preview must not change the measured width or the number of lines in the rail.
function fitEdgeLabels(viewport: HTMLElement) {
  const rail = viewport.getBoundingClientRect();
  const tabs = Array.from(viewport.querySelectorAll<HTMLElement>("[data-tab-label]"), tab => ({
    tab, bounds: tab.getBoundingClientRect(),
  }));
  for (const { tab, bounds } of tabs) {
    const visible = Math.min(rail.right, bounds.right) - Math.max(rail.left, bounds.left);
    if (visible <= 0 || bounds.width - visible <= 1) {
      tab.removeAttribute("data-clipped");
      tab.style.removeProperty("--tab-preview-width");
      continue;
    }
    tab.dataset.clipped = visible < 44 ? "sliver" : bounds.left < rail.left ? "left" : "right";
    tab.style.setProperty("--tab-preview-width", `${visible}px`);
  }
}

/** Page the strip without selecting a different tab or following a link. */
export default function TabStrip({ className, children }: { className?: string; children: ReactNode }) {
  const { t } = useTranslation();
  const frame = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });

  useLayoutEffect(() => {
    const root = frame.current;
    const viewport = root?.querySelector<HTMLElement>("[data-tabs-viewport]");
    const list = viewport?.firstElementChild;
    if (!root || !viewport || !list) return;

    const update = () => {
      // Measure against the full strip, not the space left between the arrows.
      const rem = parseFloat(getComputedStyle(document.documentElement).fontSize);
      const paged = root.clientWidth >= 16 * rem && list.scrollWidth > root.clientWidth + 1;
      const rtl = getComputedStyle(viewport).direction === "rtl";
      const position = Math.abs(viewport.scrollLeft);
      const start = position > 1;
      const end = position < viewport.scrollWidth - viewport.clientWidth - 1;
      fitEdgeLabels(viewport);
      const left = paged && (rtl ? end : start);
      const right = paged && (rtl ? start : end);
      if (!left && !right && root.ownerDocument.activeElement?.parentElement === root) {
        list.querySelector<HTMLElement>('[aria-current="page"], [role="tab"][aria-selected="true"]')?.focus({ preventScroll: true });
      }
      setEdges(current => current.left === left && current.right === right ? current : { left, right });
    };
    const wheel = (event: WheelEvent) => {
      if (event.ctrlKey || event.shiftKey || Math.abs(event.deltaY) <= Math.abs(event.deltaX)) return;
      const before = viewport.scrollLeft;
      const unit = event.deltaMode === WheelEvent.DOM_DELTA_LINE ? 16
        : event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? viewport.clientWidth : 1;
      viewport.scrollLeft += event.deltaY * unit;
      if (viewport.scrollLeft !== before) event.preventDefault();
    };
    update();
    const resize = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    resize?.observe(root);
    resize?.observe(viewport);
    resize?.observe(list);
    viewport.addEventListener("scroll", update, { passive: true });
    viewport.addEventListener("wheel", wheel, { passive: false });
    return () => {
      resize?.disconnect();
      viewport.removeEventListener("scroll", update);
      viewport.removeEventListener("wheel", wheel);
    };
  }, []);

  const arrows = edges.left || edges.right;
  const arrow = (side: "left" | "right") => {
    const left = side === "left";
    const Icon = left ? ChevronLeft : ChevronRight;
    return <Button type="button" variant="ghost" size="icon-sm" data-tabs-page
      className={cn(COMPACT_ICON_BOX, "h-auto min-h-[44px] w-[44px] self-stretch rounded-none border-0")}
      aria-disabled={!edges[side]} tabIndex={edges[side] ? undefined : -1}
      aria-label={t(left ? "scrollTabsLeft" : "scrollTabsRight")}
      onClick={() => {
        if (!edges[side]) return;
        const viewport = frame.current?.querySelector<HTMLElement>("[data-tabs-viewport]");
        if (viewport) viewport.scrollLeft += (left ? -1 : 1) * viewport.clientWidth * 0.8;
      }}>
      <Icon className="size-[min(1rem,24px)]" aria-hidden />
    </Button>;
  };
  return <div ref={frame} data-slot="tab-strip" data-paged={arrows || undefined}
    className={cn("flex min-w-0 max-w-full shrink-0 items-center rtl:flex-row-reverse", className)}>
    {arrows && arrow("left")}
    <div className="min-w-0 flex-1">{children}</div>
    {arrows && arrow("right")}
  </div>;
}
