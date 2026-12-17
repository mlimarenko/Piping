import { useLayoutEffect, useRef, type ComponentProps } from "react";
import * as RadixTabs from "@radix-ui/react-tabs";
import { cn } from "@/shared/lib/utils";
import { revealHorizontally } from "./horizontal-viewport";
import "./tabs.css";

// shadcn radix-nova, with a scrolling folder rail for Piping's workspaces.
export function Tabs({ className, onValueChange, ...props }: ComponentProps<typeof RadixTabs.Root>) {
  const selections = useRef(new Set<string>());
  return (
    <RadixTabs.Root {...props} data-slot="tabs" className={cn("folder-tabs", className)}
      onValueChange={onValueChange && (value => {
        const changes = selections.current;
        if (changes.has(value)) return;
        // A pointer press may select the same controlled tab on both press and focus.
        changes.add(value);
        queueMicrotask(() => changes.delete(value));
        onValueChange(value);
      })}
    />
  );
}

export function TabsList({ className, ...props }: ComponentProps<typeof RadixTabs.List>) {
  const railRef = useRef<HTMLDivElement>(null);

  useLayoutEffect(() => {
    const rail = railRef.current;
    const list = rail?.querySelector('[role="tablist"]');
    if (!rail || !list) return;

    const revealSelection = (preferFocus = false) => {
      const current = (preferFocus && rail.querySelector<HTMLElement>('[role="tab"]:focus-visible'))
        || rail.querySelector<HTMLElement>('[role="tab"][aria-selected="true"]');
      if (current) revealHorizontally(rail, current);
    };

    revealSelection();
    const pending = new MutationObserver(() => revealSelection());
    pending.observe(list, { childList: true, subtree: true, attributeFilter: ["aria-selected"] });
    let frameId = 0;
    const bounds = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(() => {
      cancelAnimationFrame(frameId);
      frameId = requestAnimationFrame(() => revealSelection(true));
    });
    bounds?.observe(rail);
    bounds?.observe(list);

    return () => {
      pending.disconnect();
      bounds?.disconnect();
      cancelAnimationFrame(frameId);
    };
  }, []);

  return (
    <div data-slot="tabs-strip" className="folder-tabs__strip">
      <div ref={railRef} data-tabs-viewport="" className="folder-tabs__viewport"
        onFocusCapture={event => {
          if (event.target.matches(":focus-visible")) revealHorizontally(event.currentTarget, event.target);
        }}>
        <RadixTabs.List {...props} data-slot="tabs-list" className={cn("folder-tabs__list", className)} />
      </div>
    </div>
  );
}

export function TabsTrigger({ className, ...props }: ComponentProps<typeof RadixTabs.Trigger>) {
  return <RadixTabs.Trigger {...props} data-slot="tabs-trigger" className={cn("folder-tabs__tab", className)} />;
}

export function TabsContent({ className, ...props }: ComponentProps<typeof RadixTabs.Content>) {
  return <RadixTabs.Content {...props} data-slot="tabs-content" className={cn("folder-tabs__content", className)} />;
}
