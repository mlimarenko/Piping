import { useLayoutEffect, useRef, useState, type Ref } from "react";
import type { UseQueryResult } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Button } from "@/shared/ui-primitives/button";

export type Catalogue = Pick<UseQueryResult, "isSuccess" | "isPending" | "isError" | "isFetching" | "refetch">;

export default function CatalogRetry({ catalogue, controlId, label, ref }: Readonly<{
  catalogue: Catalogue;
  controlId: string;
  label?: string;
  ref?: Ref<HTMLButtonElement>;
}>) {
  const { t } = useTranslation();
  const restore = useRef(false);
  const [retrying, setRetrying] = useState(false);
  // The field can still be disabled when refetch resolves. Wait for its successful render.
  useLayoutEffect(() => {
    if (retrying || !catalogue.isSuccess || !restore.current) return;
    restore.current = false;
    if (document.activeElement === document.body) document.getElementById(controlId)?.focus();
  }, [retrying, catalogue.isSuccess, controlId]);
  if (!catalogue.isError && !retrying) return null;
  const busy = retrying || catalogue.isFetching;
  const retry = async (trigger: HTMLButtonElement) => {
    if (busy) return;
    setRetrying(true);
    const result = await catalogue.refetch();
    restore.current = result.isSuccess && document.activeElement === trigger;
    setRetrying(false);
  };
  const action = t(busy ? "loading" : "retry");
  return <Button ref={ref} type="button" size="sm" variant="outline" className="self-start" aria-controls={controlId}
    aria-label={label ? `${action}: ${label}` : undefined}
    aria-disabled={busy} aria-busy={busy} onClick={event => void retry(event.currentTarget)}>
    {action}
  </Button>;
}
