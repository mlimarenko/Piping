import { forwardRef } from "react";
import type { ComponentPropsWithoutRef } from "react";
import { Ellipsis } from "lucide-react";

import { cn } from "@/shared/lib/utils";
import { Hint } from "./Hint";
import { Button } from "@/shared/ui-primitives/button";
import { COMPACT_ICON_BOX } from "@/shared/ui-primitives/controlSize";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/shared/ui-primitives/dropdown-menu";

export interface RowActionsProps extends ComponentPropsWithoutRef<typeof DropdownMenu> {
  label: string;
  disabled?: boolean;
  className?: string;
  contentProps?: Omit<ComponentPropsWithoutRef<typeof DropdownMenuContent>, "children">;
}

const RowActions = forwardRef<HTMLButtonElement, RowActionsProps>(
  ({ label, disabled, className, contentProps, children, ...props }, ref) => (
    <DropdownMenu {...props}>
      <Hint content={label}>
        <span className="inline-flex shrink-0 rounded-sm"
          tabIndex={disabled ? 0 : undefined} aria-disabled={disabled || undefined} aria-label={disabled ? label : undefined}>
            <DropdownMenuTrigger asChild disabled={disabled}>
              <Button
                ref={ref}
                data-slot="row-actions-trigger"
                type="button"
                variant="ghost"
                size="icon-sm"
                className={cn(COMPACT_ICON_BOX, className)}
                aria-label={label}
                disabled={disabled}
                onClick={(event) => event.stopPropagation()}
              >
                <Ellipsis className="size-[min(1rem,24px)]" aria-hidden="true" />
              </Button>
            </DropdownMenuTrigger>
        </span>
      </Hint>
      <DropdownMenuContent
        align="end"
        {...contentProps}
        className={cn("min-w-[min(12rem,var(--radix-dropdown-menu-content-available-width))]", contentProps?.className)}
        onClick={(event) => {
          event.stopPropagation();
          contentProps?.onClick?.(event);
        }}
      >
        {children}
      </DropdownMenuContent>
    </DropdownMenu>
  ),
);
RowActions.displayName = "RowActions";

export default RowActions;
