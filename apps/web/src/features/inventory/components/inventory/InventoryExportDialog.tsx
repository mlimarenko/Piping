import { useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, Download } from "lucide-react";
import type { Resource } from "@/shared/api/types";
import { Button } from "@/shared/ui-primitives/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle, DialogFooter } from "@/shared/ui-primitives/dialog";
import { RadioGroup, RadioGroupItem } from "@/shared/ui-primitives/radio-group";
import SubmissionAlert from "@/shared/ui-shared/SubmissionAlert";
import {
  encodeExportJson,
  encodeSafeCsv,
  MAX_INVENTORY_EXPORT_ROWS,
  projectRowsForExport,
  safeExportFilename,
  type ExportColumnDef,
  type InventoryExportFormat,
  type InventoryExportScope,
} from "@/features/inventory/inventoryExport";

interface InventoryExportDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  entity: string;
  pageRows: ReadonlyArray<Resource>;
  selectedRows: ReadonlyArray<Resource>;
  totalMatching: number;
  columns: ReadonlyArray<ExportColumnDef>;
  /** Fetch authorized rows for `all_filtered` up to `cap`. Must fail closed on 403. */
  fetchAllFiltered: (cap: number, signal: AbortSignal) => Promise<{ rows: Resource[]; total: number }>;
  /** Optional download override for tests. */
  onDownload?: (filename: string, mimeType: string, content: string) => void;
}

function triggerBrowserDownload(filename: string, mimeType: string, content: string) {
  const blob = new Blob([content], { type: mimeType });
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

export default function InventoryExportDialog({
  open,
  onOpenChange,
  onCloseAutoFocus,
  entity,
  pageRows,
  selectedRows,
  totalMatching,
  columns,
  fetchAllFiltered,
  onDownload = triggerBrowserDownload,
}: InventoryExportDialogProps) {
  const { t } = useTranslation();
  const [scope, setScope] = useState<InventoryExportScope>(
    selectedRows.length > 0 ? "selection" : "page",
  );
  const [format, setFormat] = useState<InventoryExportFormat>("csv");
  const [pending, setPending] = useState(false);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [truncationNotice, setTruncationNotice] = useState<string | null>(null);

  const request = useRef<AbortController | null>(null);
  useLayoutEffect(() => () => request.current?.abort(), [open, entity]);
  const emptySelection = scope === "selection" && !selectedRows.length;

  const handleExport = async () => {
    if (!open || emptySelection || request.current) return;
    const controller = new AbortController();
    request.current = controller;
    setPending(true);
    setErrorMessage(null);
    setTruncationNotice(null);
    try {
      let rowsToExport: ReadonlyArray<Resource>;
      let total = totalMatching;

      if (scope === "selection") {
        rowsToExport = selectedRows;
        total = selectedRows.length;
      } else if (scope === "page") {
        rowsToExport = pageRows;
        total = pageRows.length;
      } else {
        const fetched = await fetchAllFiltered(MAX_INVENTORY_EXPORT_ROWS, controller.signal);
        if (controller.signal.aborted) return;
        rowsToExport = fetched.rows;
        total = fetched.total;
        if (total > rowsToExport.length && rowsToExport.length >= MAX_INVENTORY_EXPORT_ROWS) {
          setTruncationNotice(
            t("inventory.export.truncatedNotice", {
              exported: rowsToExport.length,
              total,
              cap: MAX_INVENTORY_EXPORT_ROWS,
            }),
          );
        }
      }

      const projected = projectRowsForExport(rowsToExport, columns);
      const filename = safeExportFilename(entity, format);
      if (format === "csv") {
        const csv = encodeSafeCsv(projected, columns);
        onDownload(filename, "text/csv;charset=utf-8", csv);
      } else {
        const json = encodeExportJson(
          entity,
          scope,
          projected,
          total,
          MAX_INVENTORY_EXPORT_ROWS,
        );
        onDownload(filename, "application/json;charset=utf-8", json);
      }

      if (!(total > rowsToExport.length && rowsToExport.length >= MAX_INVENTORY_EXPORT_ROWS)) {
        onOpenChange(false);
      }
    } catch {
      if (!controller.signal.aborted) setErrorMessage(t("inventory.export.failed"));
    } finally {
      request.current = null;
      setPending(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={next => { if (!pending) onOpenChange(next); }}>
      <DialogContent className="sm:max-w-md" closeDisabled={pending} onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{t("inventory.export.title")}</DialogTitle>
          <DialogDescription>{t("inventory.export.description")}</DialogDescription>
        </DialogHeader>

        <div className="flex min-w-0 flex-col gap-4 text-sm [&_label]:flex [&_label]:min-h-[36px] [&_label]:cursor-pointer [&_label]:items-center [&_label]:gap-2 [&_label:has(:disabled)]:cursor-not-allowed [&_label:has(:disabled)]:text-muted-foreground max-md:[&_label]:min-h-[44px] pointer-coarse:[&_label]:min-h-[44px]">
          <RadioGroup className="gap-1" disabled={pending} aria-label={t("inventory.export.scopeLabel")}
            value={scope} onValueChange={value => setScope(value as InventoryExportScope)}>
            <p className="font-medium">{t("inventory.export.scopeLabel")}</p>
            <label>
              <RadioGroupItem value="page" className="shrink-0" />
              {t("inventory.export.scopePage", { count: pageRows.length })}
            </label>
            <label>
              <RadioGroupItem value="selection" disabled={!selectedRows.length} className="shrink-0" />
              {t("inventory.export.scopeSelection", { count: selectedRows.length })}
            </label>
            <label>
              <RadioGroupItem value="all_filtered" className="shrink-0" />
              {t("inventory.export.scopeAllFiltered", { total: totalMatching })}
            </label>
          </RadioGroup>
          <RadioGroup className="gap-1" disabled={pending} aria-label={t("inventory.export.formatLabel")}
            value={format} onValueChange={value => setFormat(value as InventoryExportFormat)}>
            <p className="font-medium">{t("inventory.export.formatLabel")}</p>
            <label>
              <RadioGroupItem value="csv" className="shrink-0" />
              {t("inventory.export.formatCsv")}
            </label>
            <label>
              <RadioGroupItem value="json" className="shrink-0" />
              {t("inventory.export.formatJson")}
            </label>
          </RadioGroup>

          {scope === "all_filtered" && totalMatching > MAX_INVENTORY_EXPORT_ROWS && (
            <p
              role="status"
              className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-900 dark:text-amber-200"
            >
              {t("inventory.export.capWarning", {
                total: totalMatching,
                cap: MAX_INVENTORY_EXPORT_ROWS,
              })}
            </p>
          )}

          {truncationNotice && (
            <SubmissionAlert className="rounded border border-amber-500/40 bg-amber-500/10 px-2.5 py-1.5 text-amber-900 dark:text-amber-200">
              {truncationNotice}
            </SubmissionAlert>
          )}

          {errorMessage && (
            <SubmissionAlert className="inline-flex items-center gap-1.5">
              <AlertCircle className="h-3.5 w-3.5 shrink-0" />
              <span>{errorMessage}</span>
            </SubmissionAlert>
          )}
        </div>

        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            disabled={pending}
            onClick={() => onOpenChange(false)}
          >
            {t("cancel")}
          </Button>
          <Button type="button" disabled={emptySelection} loading={pending} onClick={() => void handleExport()}>
            {!pending && <Download className="size-4" aria-hidden />}
            <span>{t("inventory.export.download")}</span>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
