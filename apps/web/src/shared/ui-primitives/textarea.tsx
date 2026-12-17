import * as React from "react";

import { cn } from "@/shared/lib/utils";

export type TextareaProps = React.ComponentPropsWithoutRef<"textarea">;

const Textarea = React.forwardRef<HTMLTextAreaElement, TextareaProps>(function Textarea({ className, ...props }, ref) {
  return (
    <textarea
      {...props}
      ref={ref}
      data-slot="textarea"
      className={cn(
        "control-surface block min-h-[5.5rem] w-full min-w-0 resize-y px-3 py-2 text-sm placeholder:text-muted-foreground max-md:text-base pointer-coarse:text-base",
        className,
      )}
    />
  );
});
Textarea.displayName = "Textarea";

export { Textarea };
