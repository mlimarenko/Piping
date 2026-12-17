import * as React from "react";
import * as CheckboxPrimitive from "@radix-ui/react-checkbox";
import { Check, Minus } from "lucide-react";

import { cn } from "@/shared/lib/utils";

const Checkbox = React.forwardRef<
  React.ElementRef<typeof CheckboxPrimitive.Root>,
  React.ComponentPropsWithoutRef<typeof CheckboxPrimitive.Root>
>(({ className, children, ...props }, ref) => (
  <CheckboxPrimitive.Root
    ref={ref}
    className={cn(
      "peer group/checkbox inline-flex size-4 shrink-0 items-center justify-center rounded bg-transparent p-0 disabled:cursor-not-allowed disabled:opacity-50",
      className,
    )}
    {...props}
  >
    <span aria-hidden="true" className="flex size-4 max-h-full max-w-full shrink-0 items-center justify-center rounded border border-muted-foreground group-hover/checkbox:border-foreground group-data-[state=checked]/checkbox:border-primary group-data-[state=checked]/checkbox:bg-primary group-data-[state=checked]/checkbox:text-primary-foreground">
      <CheckboxPrimitive.Indicator className="flex size-full items-center justify-center">
        {props.checked === "indeterminate" ? <Minus className="size-full" /> : <Check className="size-full" />}
      </CheckboxPrimitive.Indicator>
    </span>
    {children}
  </CheckboxPrimitive.Root>
));
Checkbox.displayName = CheckboxPrimitive.Root.displayName;

export { Checkbox };
