import * as React from "react";

import { cn } from "@/shared/lib/utils";

export interface ActionGroupProps extends React.ComponentPropsWithoutRef<"div"> {
  align?: "start" | "end";
  "data-slot"?: string;
}

/** Wrapping row of related actions; the owner keeps its own order and labels. */
const ActionGroup = React.forwardRef<HTMLDivElement, ActionGroupProps>(function ActionGroup(
  { align = "start", className, "data-slot": dataSlot = "action-group", ...props },
  ref,
) {
  return (
    <div
      {...props}
      ref={ref}
      data-slot={dataSlot}
      data-align={align}
      className={cn("flex min-w-0 flex-wrap gap-2", align === "end" && "justify-end", className)}
    />
  );
});
ActionGroup.displayName = "ActionGroup";

export { ActionGroup };
