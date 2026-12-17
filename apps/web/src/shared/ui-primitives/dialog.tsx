import * as React from "react";
import * as DialogPrimitive from "@radix-ui/react-dialog";
import { X } from "lucide-react";
import { useTranslation } from "react-i18next";

import { cn } from "@/shared/lib/utils";
import { ActionGroup } from "@/shared/ui-primitives/action-group";

const Dialog = DialogPrimitive.Root;

const DialogTrigger = DialogPrimitive.Trigger;

const DialogPortal = DialogPrimitive.Portal;

const DialogClose = DialogPrimitive.Close;

export function DialogDismiss({ disabled }: { disabled?: boolean }) {
  const { t } = useTranslation();
  return <DialogClose disabled={disabled} className="absolute right-[8px] top-[8px] flex size-[clamp(32px,2rem,44px)] items-center justify-center rounded-md text-muted-foreground transition-colors hover:bg-accent hover:text-accent-foreground disabled:pointer-events-none disabled:opacity-50 max-md:size-[44px] pointer-coarse:size-[44px]">
    <X className="size-[min(1rem,24px)]" aria-hidden />
    <span className="sr-only">{t("close")}</span>
  </DialogClose>;
}

export const dialogOverlayClass =
  "fixed inset-x-0 bottom-0 top-[var(--app-overlay-top)] z-50 bg-black/40 data-[state=open]:animate-in data-[state=open]:fade-in-0";

const DialogOverlay = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Overlay>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Overlay>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Overlay
    ref={ref}
    className={cn(dialogOverlayClass, className)}
    {...props}
  />
));
DialogOverlay.displayName = DialogPrimitive.Overlay.displayName;

// Animate only entry: Radix keeps focused actions interactive until an exit animation ends.
export const dialogFrameClass =
  "surface-modal fixed left-1/2 top-[calc(var(--app-overlay-top)+var(--app-overlay-height)/2)] z-50 grid grid-cols-1 max-h-[calc(var(--app-overlay-height)-min(2rem,32px))] w-[calc(100%-min(2rem,32px))] max-w-lg -translate-x-1/2 -translate-y-1/2 transform-none gap-4 overflow-y-auto rounded-lg p-[min(1rem,16px)] hyphens-auto [overflow-wrap:anywhere] duration-150 data-[state=open]:animate-in data-[state=open]:fade-in-0 sm:p-6";

type DialogContentProps = React.ComponentPropsWithoutRef<typeof DialogPrimitive.Content> & {
  /**
   * Optional accessible description rendered as a visually-hidden
   * `DialogDescription`. Provide this for dialogs whose body does not already
   * include a `DialogDescription`, so screen readers announce a description and
   * Radix does not warn about a missing `aria-describedby`.
   */
  description?: React.ReactNode;
  closeDisabled?: boolean;
};

const DialogContent = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Content>,
  DialogContentProps
>(({ className, children, description, closeDisabled, "aria-describedby": ariaDescribedBy, ...props }, ref) => {
  const describedByProps = description ? {} : { "aria-describedby": ariaDescribedBy };
  return (
    <DialogPortal>
      <DialogOverlay />
      <DialogPrimitive.Content
        ref={ref}
        data-slot="dialog-content"
        {...describedByProps}
        className={cn(dialogFrameClass, className)}
        {...props}
      >
        {description ? (
          <DialogPrimitive.Description className="sr-only">
            {description}
          </DialogPrimitive.Description>
        ) : null}
        {children}
        <DialogDismiss disabled={closeDisabled} />
      </DialogPrimitive.Content>
    </DialogPortal>
  );
});
DialogContent.displayName = DialogPrimitive.Content.displayName;

export const dialogHeaderClass = "flex min-w-0 flex-col gap-2 text-left text-balance hyphens-manual [overflow-wrap:anywhere]";

const DialogHeader = ({ className, ...props }: React.HTMLAttributes<HTMLDivElement>) => (
  <div data-slot="dialog-header" className={cn(dialogHeaderClass, "pr-6 max-md:pr-[40px] pointer-coarse:pr-[40px]", className)} {...props} />
);
DialogHeader.displayName = "DialogHeader";

const DialogFooter = ({ className, ...props }: React.ComponentPropsWithoutRef<"div">) => (
  <ActionGroup {...props} data-slot="dialog-footer" align="end" className={className} />
);
DialogFooter.displayName = "DialogFooter";

const DialogTitle = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Title>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Title>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Title
    ref={ref}
    className={cn("text-lg font-semibold leading-snug tracking-tight", className)}
    {...props}
  />
));
DialogTitle.displayName = DialogPrimitive.Title.displayName;

const DialogDescription = React.forwardRef<
  React.ElementRef<typeof DialogPrimitive.Description>,
  React.ComponentPropsWithoutRef<typeof DialogPrimitive.Description>
>(({ className, ...props }, ref) => (
  <DialogPrimitive.Description ref={ref} className={cn("text-sm text-muted-foreground", className)} {...props} />
));
DialogDescription.displayName = DialogPrimitive.Description.displayName;

export {
  Dialog,
  DialogPortal,
  DialogOverlay,
  DialogClose,
  DialogTrigger,
  DialogContent,
  DialogHeader,
  DialogFooter,
  DialogTitle,
  DialogDescription,
};
