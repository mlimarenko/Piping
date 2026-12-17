import * as React from "react";
import { Slot } from "@radix-ui/react-slot";
import { cva, type VariantProps } from "class-variance-authority";
import { Loader2 } from "lucide-react";

import { cn } from "@/shared/lib/utils";

/**
 * Control geometry follows the product standard: 36 px desktop, 44 px on
 * coarse pointers and narrow screens, including xs and icon sizes used by
 * table sorting. The coarse minimums live in the base classes so any size,
 * padding override or short label still renders a 44 x 44 CSS px target.
 */
const buttonVariants = cva(
  "inline-flex shrink-0 select-none items-center justify-center gap-2 rounded-md border border-transparent text-sm font-semibold transition-colors max-md:min-h-[44px] max-md:min-w-[44px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px] disabled:cursor-not-allowed disabled:border-border disabled:bg-secondary disabled:text-muted-foreground aria-disabled:cursor-not-allowed aria-disabled:border-border aria-disabled:bg-secondary aria-disabled:text-muted-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0 [&_svg:not([class*='size-'])]:size-4",
  {
    variants: {
      variant: {
        default: "bg-[hsl(var(--primary-fill))] text-primary-foreground hover:brightness-95 active:brightness-90 aria-expanded:brightness-95",
        outline: "border-border bg-background text-foreground hover:bg-accent hover:text-accent-foreground aria-expanded:bg-accent",
        secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80 aria-expanded:bg-secondary/80",
        ghost: "text-foreground hover:bg-accent hover:text-accent-foreground aria-expanded:bg-accent",
        destructive: "bg-destructive/10 text-destructive hover:bg-destructive/20 focus-visible:border-destructive/40 aria-expanded:bg-destructive/20",
        link: "text-primary underline-offset-4 hover:underline",
      },
      size: {
        default: "min-h-9 px-3 py-1",
        xs: "min-h-6 px-2 py-0.5 text-xs",
        sm: "min-h-8 px-2.5 py-1",
        lg: "min-h-11 px-4 py-1.5",
        icon: "size-9",
        "icon-xs": "size-7",
        "icon-sm": "size-8",
        "icon-lg": "size-11",
      },
    },
    compoundVariants: [
      { size: ["default", "xs", "sm", "lg"], className: "max-w-full whitespace-normal [overflow-wrap:anywhere]" },
    ],
    defaultVariants: {
      variant: "default",
      size: "default",
    },
  },
);

export interface ButtonProps
  extends React.ComponentPropsWithoutRef<"button">,
    VariantProps<typeof buttonVariants> {
  asChild?: boolean;
  /** Show pending work inside the button and disable it while the action runs. */
  loading?: boolean;
}

const Button = React.forwardRef<HTMLButtonElement, ButtonProps>(function Button(
  { asChild = false, variant = "default", size = "default", className, children, loading = false, disabled, ...props },
  ref,
) {
  const classes = cn(buttonVariants({ variant, size, className }));
  // Keep a consumer's aria-busy when this button owns no pending state.
  const busy = loading ? true : props["aria-busy"];

  if (asChild) {
    return (
      <Slot
        {...props}
        ref={ref}
        data-slot="button"
        data-variant={variant}
        data-size={size}
        aria-busy={busy}
        className={classes}
      >
        {children}
      </Slot>
    );
  }

  return (
    <button
      {...props}
      ref={ref}
      data-slot="button"
      data-variant={variant}
      data-size={size}
      disabled={disabled || loading}
      aria-busy={busy}
      className={classes}
    >
      {loading ? <Loader2 className="size-4 animate-spin" aria-hidden /> : null}
      {children}
    </button>
  );
});
Button.displayName = "Button";

export { Button, buttonVariants };
