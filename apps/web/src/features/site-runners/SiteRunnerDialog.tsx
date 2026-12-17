import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { Copy } from "lucide-react";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";

import type { ApiError } from "@/shared/api/client";
import { useApiMutation } from "@/shared/api/hooks";
import { useDebouncedValue } from "@/shared/hooks/useDebouncedValue";
import { writeBrowserClipboardText } from "@/shared/lib/clipboard";
import { notify } from "@/shared/lib/notifications";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from "@/shared/ui-primitives/dialog";
import FormField from "@/shared/ui-shared/FormField";
import SearchableSelect from "@/shared/ui-shared/SearchableSelect";
import {
  grantOutboundRunner,
  listSiteOptions,
  revokeOutboundRunner,
  rotateOutboundRunner,
  type OutboundRunnerRegistration,
} from "./runners-api";
import { buildEnrollmentInvocation, generateGrant, sha256Hex } from "./runnerGrant";

export type SiteRunnerDialogTarget =
  | { kind: "grant" }
  | { kind: "rotate"; runner: OutboundRunnerRegistration }
  | { kind: "revoke"; runner: OutboundRunnerRegistration };

interface IssuedGrant {
  grant: string;
  /** Present when the API returned the pinned enrollment command (fresh grant). */
  invocation: string | null;
}

type SubmitIntent =
  | { kind: "grant"; siteId: string; name: string }
  | { kind: "rotate"; runnerId: string; generation: number }
  | { kind: "revoke"; runnerId: string; generation: number };

type SubmitResult =
  | { kind: "issuing"; grant: string; invocation: string | null }
  | { kind: "revoked" };

function runnerSiteLabel(runner: OutboundRunnerRegistration, released: string): string {
  return runner.site_name ?? runner.site_slug ?? released;
}

function IssuedCommand({
  invocation,
  onCopy,
  label,
  copyLabel,
}: Readonly<{
  invocation: string;
  onCopy: () => void;
  label: string;
  copyLabel: string;
}>) {
  return (
    <div className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <span className="text-xs font-medium">{label}</span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="h-9 gap-2 text-sm"
          onClick={onCopy}
        >
          <Copy className="h-3 w-3" />
          {copyLabel}
        </Button>
      </div>
      <pre className="max-h-44 overflow-auto rounded-md border border-border/40 bg-background p-2 font-mono text-[11px] whitespace-pre-wrap break-all text-foreground">
        {invocation}
      </pre>
    </div>
  );
}

export function SiteRunnerDialog({
  target,
  onOpenChange,
  onCloseAutoFocus,
  onCompleted,
}: Readonly<{
  target: SiteRunnerDialogTarget;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
  onCompleted: () => void;
}>) {
  const { t } = useTranslation();
  const [siteId, setSiteId] = useState("");
  const [name, setName] = useState("");
  const [siteSearch, setSiteSearch] = useState("");
  const [issued, setIssued] = useState<IssuedGrant | null>(null);
  const debouncedSiteSearch = useDebouncedValue(siteSearch);

  const sites = useQuery({
    queryKey: ["site-runners", "sites", debouncedSiteSearch],
    queryFn: ({ signal }) => listSiteOptions(debouncedSiteSearch, signal),
    enabled: target.kind === "grant" && issued === null,
    staleTime: 60_000,
  });

  const mutation = useApiMutation<SubmitResult, SubmitIntent>({
    mutationFn: async (intent) => {
      if (intent.kind === "revoke") {
        await revokeOutboundRunner(intent.runnerId, {
          expected_generation: intent.generation,
        });
        return { kind: "revoked" };
      }
      const grant = generateGrant();
      const grant_sha256 = await sha256Hex(grant);
      if (intent.kind === "grant") {
        const identity = await grantOutboundRunner({
          runner_id: crypto.randomUUID(),
          site_id: intent.siteId,
          name: intent.name,
          grant_sha256,
        });
        return {
          kind: "issuing",
          grant,
          invocation: buildEnrollmentInvocation(identity.enroll_command, grant),
        };
      }
      // Rotation returns only the new generation. The pinned control-plane
      // origin is not part of this response, so the dialog never guesses a
      // command origin; the operator pipes the grant to the node's existing
      // enrollment invocation.
      await rotateOutboundRunner(intent.runnerId, {
        expected_generation: intent.generation,
        grant_sha256,
      });
      return { kind: "issuing", grant, invocation: null };
    },
    onSuccess: (result) => {
      onCompleted();
      if (result.kind === "revoked") {
        notify("success", t("siteRunners.revoked"));
        onOpenChange(false);
        return;
      }
      setIssued({ grant: result.grant, invocation: result.invocation });
      notify("success", t("siteRunners.grantIssued"));
    },
    onError: (error: ApiError) => notify("error", error.message || t("unknownError")),
  });

  const close = () => {
    // Drop the one-time grant material before the dialog disappears.
    setIssued(null);
    onOpenChange(false);
  };

  const copy = (value: string, successKey: string) => {
    void writeBrowserClipboardText(value).then(
      () => notify("success", t(successKey)),
      (error) =>
        notify("error", error instanceof Error ? error.message : t("unknownError")),
    );
  };

  const submit = () => {
    if (target.kind === "grant") {
      if (!siteId || !name.trim()) return;
      mutation.mutate({ kind: "grant", siteId, name: name.trim() });
      return;
    }
    mutation.mutate({
      kind: target.kind,
      runnerId: target.runner.runner_id,
      generation: target.runner.generation,
    });
  };

  const titleKey =
    target.kind === "grant"
      ? "siteRunners.dialog.grantTitle"
      : target.kind === "rotate"
        ? "siteRunners.dialog.rotateTitle"
        : "siteRunners.dialog.revokeTitle";
  const descriptionKey =
    target.kind === "grant"
      ? "siteRunners.dialog.grantDescription"
      : target.kind === "rotate"
        ? "siteRunners.dialog.rotateDescription"
        : "siteRunners.dialog.revokeDescription";
  const targetRunnerName = target.kind === "grant" ? "" : target.runner.name;
  const targetSite = target.kind === "grant"
    ? ""
    : runnerSiteLabel(target.runner, t("siteRunners.siteReleased"));

  return (
    <Dialog open onOpenChange={(open) => { if (!open) close(); }}>
      <DialogContent className="max-h-[90dvh] overflow-y-auto sm:max-w-xl" onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>
            {issued
              ? t("siteRunners.dialog.issuedTitle")
              : t(titleKey, { name: targetRunnerName, site: targetSite })}
          </DialogTitle>
          <DialogDescription>
            {issued
              ? t("siteRunners.dialog.issuedDescription")
              : t(descriptionKey, { name: targetRunnerName, site: targetSite })}
          </DialogDescription>
        </DialogHeader>

        {issued ? (
          <div className="flex min-w-0 flex-col gap-4 py-2">
            <div className="rounded-md border border-status-warning/30 bg-status-warning/10 px-3 py-2 text-xs text-status-warning">
              {t("siteRunners.dialog.oneTimeWarning")}
            </div>
            <div className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-medium">{t("siteRunners.dialog.grant")}</span>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  className="h-9 gap-2 text-sm"
                  onClick={() => copy(issued.grant, "siteRunners.dialog.grantCopied")}
                >
                  <Copy className="h-3 w-3" />
                  {t("copy")}
                </Button>
              </div>
              <div className="max-h-24 overflow-auto rounded-md border border-border/40 bg-background px-2 py-1.5 font-mono text-[11px] break-all">
                {issued.grant}
              </div>
            </div>
            {issued.invocation ? (
              <IssuedCommand
                invocation={issued.invocation}
                onCopy={() =>
                  copy(issued.invocation ?? "", "siteRunners.dialog.commandCopied")
                }
                label={t("siteRunners.dialog.enrollmentCommand")}
                copyLabel={t("copy")}
              />
            ) : (
              <p className="text-xs text-muted-foreground">
                {t("siteRunners.dialog.rotateCommandNote")}
              </p>
            )}
          </div>
        ) : target.kind === "grant" ? (
          <div className="flex min-w-0 flex-col gap-4 py-2">
            <FormField label={t("siteRunners.name")} required>
              <Input
                value={name}
                onChange={(event) => setName(event.target.value)}
                placeholder={t("siteRunners.dialog.namePlaceholder")}
                maxLength={100}
                autoFocus
              />
            </FormField>
            <FormField
              label={t("siteRunners.site")}
              required
              error={
                sites.isError
                  ? t("siteRunners.dialog.sitesUnavailable")
                  : undefined
              }
            >
              <SearchableSelect
                items={(sites.data ?? []).map((site) => ({
                  id: site.id,
                  label: site.name,
                  searchText: site.name,
                }))}
                value={siteId}
                onValueChange={setSiteId}
                placeholder={t("siteRunners.dialog.selectSite")}
                searchPlaceholder={t("siteRunners.dialog.searchSites")}
                emptyText={t("siteRunners.dialog.noSites")}
                loadingText={t("loading")}
                isLoading={sites.isPending || sites.isFetching}
                searchValue={siteSearch}
                onSearchValueChange={setSiteSearch}
                shouldFilter={false}
                panelPlacement="block"
              />
            </FormField>
            <p className="text-xs text-muted-foreground">
              {t("siteRunners.dialog.grantNote")}
            </p>
          </div>
        ) : (
          <div className="flex min-w-0 flex-col gap-3 py-2 text-sm">
            {target.kind === "rotate" ? (
              <p>{t("siteRunners.dialog.rotateWarning")}</p>
            ) : (
              <p className="rounded-md border border-status-negative/30 bg-status-negative/10 px-3 py-2 text-status-negative">
                {t("siteRunners.dialog.revokeWarning")}
              </p>
            )}
          </div>
        )}

        <DialogFooter>
          <Button type="button" variant="outline" onClick={close}>
            {issued ? t("done") : t("cancel")}
          </Button>
          {!issued && (
            <Button
              type="button"
              variant={target.kind === "revoke" ? "destructive" : "default"}
              disabled={
                mutation.isPending ||
                (target.kind === "grant" && (!siteId || !name.trim())) ||
                (target.kind === "grant" && sites.isError)
              }
              onClick={submit}
            >
              {target.kind === "grant"
                ? t("siteRunners.dialog.connect")
                : target.kind === "rotate"
                  ? t("siteRunners.dialog.replaceAccess")
                  : t("siteRunners.dialog.revoke")}
            </Button>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
