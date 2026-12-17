import { useLayoutEffect, useRef, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Plus } from "lucide-react";

import { Button } from "@/shared/ui-primitives/button";
import SearchableSelect from "@/shared/ui-shared/SearchableSelect";
import type { PlaybookTargetSetListItem } from "./api";

/** Preview of the selected set, resolved by the owning page or dialog. */
export type TargetSetPreviewState =
  | { kind: "idle" }
  | { kind: "denied" }
  | { kind: "pending" }
  | { kind: "error" }
  | { kind: "unknown" }
  | { kind: "ready"; total: number };

/**
 * One target-set selector for jobs, schedules and assignments: the list entry
 * shows name, mode and resolved host count; the owner passes the selected set's
 * preview and the actions it already authorised, never a permission check.
 */
export function TargetSetPicker({
  id,
  "aria-labelledby": ariaLabelledBy,
  targetSets,
  value,
  onValueChange,
  preview,
  focusOnReturn = false,
  incompleteParameters = false,
  disabled = false,
  placeholder,
  onCreate,
  onBrowse,
}: Readonly<{
  id?: string;
  "aria-labelledby"?: string;
  targetSets: PlaybookTargetSetListItem[];
  value: string;
  onValueChange: (id: string) => void;
  preview?: TargetSetPreviewState;
  focusOnReturn?: boolean;
  incompleteParameters?: boolean;
  disabled?: boolean;
  placeholder?: string;
  onCreate?: () => void;
  onBrowse?: () => void;
}>) {
  const { t } = useTranslation();
  const trigger = useRef<HTMLButtonElement>(null);
  const restoreFocus = useRef(focusOnReturn);
  const unavailable = disabled || targetSets.length === 0;
  useLayoutEffect(() => {
    const button = trigger.current;
    if (!restoreFocus.current || !button || unavailable) return;
    restoreFocus.current = false;
    if (button.ownerDocument.activeElement !== button.ownerDocument.body) return;
    button.focus({ preventScroll: true });
    button.scrollIntoView?.({ block: "center" });
  }, [unavailable]);
  const items = targetSets.map((targetSet) => {
    const mode = t(`playbooks.page.targetSetMode.${targetSet.mode}`);
    const total = targetSet.id === value && preview?.kind === "ready" ? preview.total : targetSet.resolved_count;
    const count = total == null
      ? t("playbooks.targetSetPicker.unknownHosts")
      : t("playbooks.targetSetPicker.hosts", { count: total });
    return {
      id: targetSet.id,
      label: targetSet.name,
      subtitle: `${mode} · ${count}`,
      searchText: targetSet.selector ? JSON.stringify(targetSet.selector) : targetSet.mode,
    };
  });
  let previewBox: ReactNode = null;
  const countShown = (preview?.kind === "ready" || preview?.kind === "unknown") && items.some(item => item.id === value);
  if (value && preview && preview.kind !== "idle" && !countShown) {
    let content: ReactNode;
    if (preview.kind === "denied") content = t("accessDenied.title");
    else if (preview.kind === "pending") content = t("playbooks.launchDialog.loadingPreview");
    else if (preview.kind === "error") content = <span className="text-status-warning">{t("playbooks.launchDialog.previewFailed")}</span>;
    else if (preview.kind === "unknown") content = t("playbooks.targetSetPicker.unknownHosts");
    else content = t("playbooks.targetSetPicker.hosts", { count: preview.total });
    previewBox = (
      <div role="status" className="text-xs text-muted-foreground">
        {content}
      </div>
    );
  }
  return (
    <div className="space-y-1.5">
      <SearchableSelect
        ref={trigger}
        id={id}
        aria-labelledby={ariaLabelledBy}
        value={value}
        selectedLabel={value ? t("playbooks.targetSetPicker.unavailable") : undefined}
        onValueChange={onValueChange}
        disabled={unavailable}
        items={items}
        placeholder={placeholder}
        searchPlaceholder={t("search")}
      />
      {previewBox}
      {incompleteParameters && (onBrowse || onCreate) && <p role="status" className="text-sm text-muted-foreground">
        {t("playbooks.parameters.finishBeforeLeaving")}
      </p>}
      {onBrowse || onCreate ? (
        <div className="flex flex-wrap items-center gap-1">
          {onBrowse ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="px-2"
              onClick={onBrowse}
              disabled={disabled || incompleteParameters}
            >
              {t("playbooks.page.targetSets.title")}
            </Button>
          ) : null}
          {onCreate ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="gap-2 px-2"
              onClick={onCreate}
              disabled={disabled || incompleteParameters}
            >
              <Plus className="h-3 w-3" />
              {t("playbooks.page.actions.newTargetSet")}
            </Button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
