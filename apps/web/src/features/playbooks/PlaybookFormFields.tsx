import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/shared/ui-primitives/button";
import type { UseQueryResult } from "@tanstack/react-query";
import { cn } from "@/shared/lib/utils";

export type FailedReference = Pick<UseQueryResult, "isFetching" | "refetch">;

export function EditorNotice({ message, failed, focusId }: Readonly<{
  message?: string;
  failed?: FailedReference;
  focusId: string;
}>) {
  const { t } = useTranslation();
  const retried = useRef(false);
  const retry = useRef<HTMLButtonElement>(null);
  const unavailable = !!failed;
  useLayoutEffect(() => {
    if (unavailable) {
      // Disabling a focused picker can leave focus on the document below the notice.
      if (retry.current && (document.activeElement === document.body || document.activeElement?.matches(":disabled"))) {
        retry.current.focus({ preventScroll: true });
        retry.current.parentElement?.scrollIntoView?.({ block: "center" });
      }
      return;
    }
    if (!retried.current) return;
    retried.current = false;
    if (document.activeElement === document.body) document.getElementById(focusId)?.focus();
  }, [unavailable, focusId]);
  if (!message && !failed) return null;
  return <div role="alert" className="flex flex-wrap items-center gap-2 text-sm text-status-warning md:col-span-2">
    {failed ? t("playbooks.editorRefreshFailed") : message}
    {failed && <Button ref={retry} variant="outline" type="button" aria-disabled={failed.isFetching} onClick={() => {
      if (failed.isFetching) return;
      retried.current = true;
      void failed.refetch();
    }}>{failed.isFetching ? t("loading") : t("retry")}</Button>}
  </div>;
}

/** Read-only label/value pair for a detail sheet. */
export function DetailField({
  label,
  children,
  className,
  mono = false,
}: Readonly<{
  label: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  mono?: boolean;
}>) {
  return (
    <div className={cn("flex min-w-0 flex-col gap-1", className)}>
      <p className="text-xs text-muted-foreground">
        {label}
      </p>
      <div
        className={cn(
          "min-w-0 break-words text-sm text-foreground",
          mono && "font-mono text-[11px]",
        )}
      >
        {children}
      </div>
    </div>
  );
}
