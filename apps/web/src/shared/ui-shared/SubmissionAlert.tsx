import { useCallback, type ReactNode, type RefObject } from "react";
import { cn } from "@/shared/lib/utils";

interface SubmissionAlertProps {
  className?: string;
  children: ReactNode;
  /** Omit only when the pending submission locks the entire dialog. */
  trigger?: RefObject<HTMLElement | null>;
}

export default function SubmissionAlert({ className, children, trigger }: Readonly<SubmissionAlertProps>) {
  const focusAlert = useCallback((element: HTMLParagraphElement | null) => {
    if (!element) return;
    const active = element.ownerDocument.activeElement;
    if (trigger && active && active !== element.ownerDocument.body && active !== trigger.current
      && active !== element.closest('[role="dialog"]')) return;
    element.focus();
  }, [trigger]);
  return (
    <p ref={focusAlert} role="alert" tabIndex={-1} className={cn("scroll-my-2 text-sm text-status-negative [overflow-wrap:anywhere]", className)}>
      {children}
    </p>
  );
}
