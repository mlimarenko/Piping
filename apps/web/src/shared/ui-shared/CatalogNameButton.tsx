import type { ComponentProps } from "react";
import { Button } from "@/shared/ui-primitives/button";

import { cn } from "@/shared/lib/utils";

type CatalogNameButtonProps = Omit<ComponentProps<typeof Button>, "variant" | "size">;

/**
 * Name control that opens a table row. It keeps the compact 24px line
 * for a fine pointer and follows the shared Button 44px target on touch.
 */
export function CatalogNameButton({ className, ...props }: CatalogNameButtonProps) {
  return (
    <Button
      data-row-action=""
      type={props.asChild ? undefined : "button"}
      variant="ghost"
      size="xs"
      className={cn(
        "-mx-1 h-auto min-h-6 w-max max-w-[min(100%+0.5rem,var(--table-name-width))] justify-start rounded-sm border-0 bg-transparent px-1 py-0",
        "whitespace-normal [overflow-wrap:anywhere] text-left text-sm font-medium text-foreground",
        "hover:bg-transparent hover:underline",
        className,
      )}
      {...props}
    />
  );
}
