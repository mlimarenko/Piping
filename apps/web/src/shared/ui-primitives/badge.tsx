import * as React from "react";
import { cva, type VariantProps } from "class-variance-authority";

import { cn } from "@/shared/lib/utils";

const badgeVariants = cva(
  "badge inline-flex items-center rounded-full px-2.5 py-0.5 text-xs font-semibold transition-colors",
  {
    variants: {
      variant: {
        default: "bg-primary text-primary-foreground hover:bg-primary/80",
        secondary: "bg-secondary text-secondary-foreground hover:bg-secondary/80",
        destructive: "bg-destructive text-destructive-foreground hover:bg-destructive/80",
        outline: "border text-foreground",
        // Status variants — colour only; caller is responsible for i18n text
        "status-active":          "bg-status-positive/10 text-status-positive",
        "status-planned":         "bg-status-info/10 text-status-info",
        "status-offline":         "bg-status-negative/10 text-status-negative",
        "status-decommissioning": "bg-status-negative/10 text-status-negative",
        "status-staging":         "bg-status-warning/10 text-status-warning",
        "status-failed":          "bg-status-negative/10 text-status-negative",
        "status-neutral":         "bg-muted/40 text-muted-foreground",
      },
    },
    defaultVariants: {
      variant: "default",
    },
  },
);

export interface BadgeProps extends React.HTMLAttributes<HTMLDivElement>, VariantProps<typeof badgeVariants> {}

function Badge({ className, variant, ...props }: BadgeProps) {
  return <div className={cn(badgeVariants({ variant }), className)} {...props} />;
}

export { Badge, badgeVariants };
