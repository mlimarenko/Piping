import * as React from "react";

import { cn } from "@/shared/lib/utils";
import { CONTROL_HEIGHT } from "@/shared/ui-primitives/controlSize";

export type InputProps = React.ComponentPropsWithoutRef<"input">;

const Input = React.forwardRef<HTMLInputElement, InputProps>(function Input({ className, ...props }, ref) {
  return (
    <input
      {...props}
      ref={ref}
      data-slot="input"
      className={cn(
        "control-surface block w-full min-w-0 px-3 py-1 text-sm placeholder:text-muted-foreground max-md:text-base pointer-coarse:text-base",
        CONTROL_HEIGHT,
        className,
      )}
    />
  );
});
Input.displayName = "Input";

export { Input };
