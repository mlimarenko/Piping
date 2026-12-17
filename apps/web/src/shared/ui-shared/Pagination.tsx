import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { cn } from "@/shared/lib/utils";
import { TABLE_PAGE_SIZE_OPTIONS } from "@/shared/settings/registry";
import { Button } from "@/shared/ui-primitives/button";
import { COMPACT_ICON_BOX } from "@/shared/ui-primitives/controlSize";
import FormSelect from "@/shared/ui-shared/FormSelect";

export interface TablePaginationProps {
  page: number; // 0-based
  pageSize: number;
  total: number;
  /** Narrow list surfaces use previous/next navigation and larger touch targets. */
  compact?: boolean;
  pageSizeOptions?: readonly number[];
  onPageChange: (page: number) => void;
  onPageSizeChange: (size: number) => void;
  focusResults?: () => void;
}

/**
 * Server-driven pagination footer for DataTable.
 * `page` is 0-based. Renders "X–Y of Z", Prev/Next, numbered pages with
 * ellipsis, and a page-size selector.
 */
export function TablePagination({
  page,
  pageSize,
  total,
  compact = false,
  pageSizeOptions = TABLE_PAGE_SIZE_OPTIONS,
  onPageChange,
  onPageSizeChange,
  focusResults,
}: TablePaginationProps) {
  const { t } = useTranslation();
  const sizeMenu = useRef<"closed" | "open" | "changed">("closed");
  const changePage = (next: number) => {
    if (next === page) return;
    focusResults?.();
    onPageChange(next);
  };

  const totalPages = Math.max(1, Math.ceil(total / pageSize));
  const rangeStart = total === 0 ? 0 : Math.min(page * pageSize + 1, total);
  const rangeEnd = Math.min((page + 1) * pageSize, total);
  const showPages = totalPages > 1 || page > 0;
  const showSize = total > 0 && (!compact || showPages || pageSizeOptions.some(size => size < total));

  // Build page number list with ellipsis.
  // Always show: first, last, current, ±1 of current. Ellipsis where gaps exist.
  const pageNumbers = (() => {
    if (totalPages <= 7) {
      return Array.from({ length: totalPages }, (_, i) => i);
    }
    const pages: (number | "…")[] = [];
    const around = new Set([0, totalPages - 1, page - 1, page, page + 1].filter(p => p >= 0 && p < totalPages));
    let prev: number | null = null;
    for (const p of Array.from(around).sort((a, b) => a - b)) {
      if (prev !== null && p - prev > 1) pages.push("…");
      pages.push(p);
      prev = p;
    }
    return pages;
  })();

  return (
    <div className="flex w-full flex-wrap items-center justify-between gap-2 text-xs text-muted-foreground">
      {/* Range text */}
      <span role="status" className="tabular-nums">
        {t("pagination.range", {
          start: rangeStart,
          end: rangeEnd,
          total,
          defaultValue: `{{start}}–{{end}} of {{total}}`,
        })}
      </span>

      {/* Page controls */}
      {showPages && <div className="flex min-w-0 flex-wrap items-center gap-[4px]">
        <Button
          variant="outline"
          size="sm"
          className={cn(COMPACT_ICON_BOX, compact && "size-[44px]")}
          disabled={page === 0}
          onClick={() => changePage(page - 1)}
          aria-label={t("pagination.prev", { defaultValue: "Previous page" })}
        >
          <ChevronLeft className="h-3.5 w-3.5" />
        </Button>

        {!compact && pageNumbers.map((p, i) =>
          p === "…" ? (
            <span key={`ellipsis-${i}`} className="px-1 text-muted-foreground/50 select-none">
              …
            </span>
          ) : (
            <Button
              key={p}
              variant="outline"
              size="sm"
              className={cn(
                "min-w-8 px-[6px] py-0 tabular-nums max-md:min-h-[44px] max-md:min-w-[44px] pointer-coarse:min-h-[44px] pointer-coarse:min-w-[44px]",
                p === page && "aria-disabled:cursor-default aria-disabled:border-primary/30 aria-disabled:bg-primary/10 aria-disabled:text-primary",
              )}
              onClick={() => changePage(p)}
              aria-disabled={p === page || undefined}
              aria-label={t("pagination.goToPage", { page: p + 1, defaultValue: `Go to page {{page}}` })}
              aria-current={p === page ? "page" : undefined}
            >
              {p + 1}
            </Button>
          ),
        )}

        <Button
          variant="outline"
          size="sm"
          className={cn(COMPACT_ICON_BOX, compact && "size-[44px]")}
          disabled={page >= totalPages - 1}
          onClick={() => changePage(page + 1)}
          aria-label={t("pagination.next", { defaultValue: "Next page" })}
        >
          <ChevronRight className="h-3.5 w-3.5" />
        </Button>
      </div>}

      {/* Page-size selector */}
      {showSize && <div className="flex items-center gap-1.5">
        <span>{t("pagination.perPage", { defaultValue: "Per page:" })}</span>
        <FormSelect
          value={String(pageSize)}
          onOpenChange={open => {
            if (open) sizeMenu.current = "open";
            else if (sizeMenu.current === "open") sizeMenu.current = "closed";
          }}
          onValueChange={value => {
            if (Number(value) === pageSize) return;
            // Radix typeahead can select a size without ever opening the list.
            if (sizeMenu.current === "open") sizeMenu.current = "changed";
            else focusResults?.();
            onPageSizeChange(Number(value));
          }}
          onCloseAutoFocus={event => {
            if (sizeMenu.current !== "changed") return;
            sizeMenu.current = "closed";
            if (!focusResults || event.defaultPrevented) return;
            event.preventDefault();
            focusResults();
          }}
          options={pageSizeOptions.map((size) => ({ value: String(size), label: String(size) }))}
          triggerClassName={cn("min-w-16 px-2 text-xs", compact ? "h-11" : "h-8")}
          aria-label={t("pagination.perPageLabel", { defaultValue: "Rows per page" })}
        />
      </div>}
    </div>
  );
}
