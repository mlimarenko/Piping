import type { ComponentProps, ReactNode } from "react";
import { cn } from "@/shared/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/shared/ui-primitives/dialog";

interface ScrollableDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  footer: ReactNode;
  children: ReactNode;
  className?: string;
}

export function ScrollableDialogContent({ className, ...props }: ComponentProps<typeof DialogContent>) {
  return <DialogContent className={cn("@container/dialog flex flex-col gap-0 p-0 sm:p-0", className)} {...props} />;
}

export function ScrollableDialogHeader({ className, ...props }: ComponentProps<typeof DialogHeader>) {
  return <DialogHeader className={cn("min-h-[56px] shrink-0 border-b border-border py-[12px] pl-[16px] pr-[56px] max-md:pr-[60px] pointer-coarse:pr-[60px] sm:pl-6", className)} {...props} />;
}

export function ScrollableDialogBody({ className, ...props }: ComponentProps<"div">) {
  // Keep absolutely positioned labels in the body scrollport, not in the frame.
  return <div data-slot="scrollable-dialog-body"
    className={cn("relative min-h-0 min-w-0 flex-1 overflow-y-auto scroll-py-3 px-[16px] py-[12px] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring sm:px-6 @max-[16rem]/dialog:flex-none @max-[16rem]/dialog:overflow-visible", className)}
    {...props} />;
}

export function ScrollableDialogFooter({ className, ...props }: ComponentProps<typeof DialogFooter>) {
  return <DialogFooter className={cn(
    "shrink-0 border-t border-border px-[16px] py-[12px] sm:px-6",
    "max-sm:[&>:is(button,a)]:min-h-11 max-sm:[&>:is(button,a)]:flex-auto max-sm:[&>:is(button,a)]:px-[8px]",
    className,
  )} {...props} />;
}

const ScrollableDialog = ({
  open,
  onOpenChange,
  title,
  description,
  footer,
  children,
  className,
}: ScrollableDialogProps) => (
  <Dialog open={open} onOpenChange={onOpenChange}>
    <ScrollableDialogContent className={className}>
      <ScrollableDialogHeader>
        <DialogTitle>{title}</DialogTitle>
        {description ? <DialogDescription>{description}</DialogDescription> : null}
      </ScrollableDialogHeader>

      <ScrollableDialogBody>{children}</ScrollableDialogBody>

      <ScrollableDialogFooter>{footer}</ScrollableDialogFooter>
    </ScrollableDialogContent>
  </Dialog>
);

export default ScrollableDialog;
