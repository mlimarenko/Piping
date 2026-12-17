import { useId, useRef, useState, type FormEvent } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { AlertCircle, BookmarkCheck, Trash2 } from "lucide-react";
import { usePermissions } from "@/shared/auth/permissionsContext";
import { Button } from "@/shared/ui-primitives/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "@/shared/ui-primitives/dialog";
import { Input } from "@/shared/ui-primitives/input";
import CatalogRetry from "@/features/inventory/CatalogRetry";
import FormField from "@/shared/ui-shared/FormField";
import FormSelect from "@/shared/ui-shared/FormSelect";
import SubmissionAlert from "@/shared/ui-shared/SubmissionAlert";
import type { InventoryListUrlState } from "@/features/inventory/inventoryListUrlState";
import {
  createSavedFilter,
  deleteSavedFilter,
  listSavedFilters,
  listUrlStateToQueryAst,
  queryAstToListUrlState,
  type SavedFilter,
  type SavedFilterQueryAst,
} from "@/features/inventory/savedFilters";

interface SavedFiltersBarProps {
  /** Canonical content type token (e.g. `dcim.device`, `inventory.dataflow`). */
  objectType: string;
  /** Current URL-owned list query state (for standard inventory list tables). */
  urlState?: InventoryListUrlState;
  /** Allowed filter field keys for this entity so deleted fields are flagged. */
  allowedFilterFields?: ReadonlySet<string>;
  /** Apply a validated AST patch to the URL-owned query state (resets selection). */
  onApplyUrlState?: (patch: Partial<InventoryListUrlState>) => void;
  /** Optional custom AST builder for non-table surfaces sharing this owner (e.g. Dataflow). */
  buildQueryAst?: () => SavedFilterQueryAst;
  /** Optional custom applier for non-table surfaces; returns an optional warning string. */
  onApplyFilter?: (filter: SavedFilter) => string | null | void;
}

export default function SavedFiltersBar({
  objectType,
  urlState,
  allowedFilterFields,
  onApplyUrlState,
  buildQueryAst,
  onApplyFilter,
}: SavedFiltersBarProps) {
  const { t } = useTranslation();
  const { can, userId } = usePermissions();
  const queryClient = useQueryClient();
  const saveButtonId = useId();
  const nameId = useId();
  const deleteTrigger = useRef<HTMLButtonElement>(null);
  const [selectedId, setSelectedId] = useState<string>("");
  const [creating, setCreating] = useState(false);
  const [draftName, setDraftName] = useState("");
  const [draftVisibility, setDraftVisibility] = useState<"private" | "shared">("private");
  const [validationWarning, setValidationWarning] = useState<string | null>(null);

  const canRead = can("READ", "INVENTORY");
  const canShare = can("UPDATE", "INVENTORY");

  const filtersQuery = useQuery({
    queryKey: ["inventory", "saved-filters", objectType],
    queryFn: ({ signal }) => listSavedFilters({ object_type: objectType }, signal),
    enabled: canRead && Boolean(objectType),
  });

  const items = filtersQuery.isSuccess ? filtersQuery.data.items : [];
  const selectedFilter = items.find(item => item.id === selectedId) ?? null;

  const closeForm = () => {
    setCreating(false);
    setDraftName("");
    setDraftVisibility("private");
    createMutation.reset();
  };

  const createMutation = useMutation({
    mutationFn: async () =>
      createSavedFilter({
        name: draftName.trim(),
        object_types: [objectType],
        visibility: canShare ? draftVisibility : "private",
        query_ast: buildQueryAst
          ? buildQueryAst()
          : listUrlStateToQueryAst(
              urlState ?? { search: "", page: 0, sort: null, columnFilters: {} },
            ),
      }),
    onSuccess: async (created) => {
      closeForm();
      setSelectedId(created.id);
      await queryClient.invalidateQueries({ queryKey: ["inventory", "saved-filters", objectType] });
    },
  });

  const deleteMutation = useMutation({
    mutationFn: (id: string) => deleteSavedFilter(id),
    onSuccess: async () => {
      setSelectedId("");
      setValidationWarning(null);
      await queryClient.invalidateQueries({ queryKey: ["inventory", "saved-filters", objectType] });
    },
  });

  if (!canRead || !objectType) return null;

  const canDeleteSelected =
    selectedFilter !== null &&
    (selectedFilter.owner_user_id === userId ||
      (selectedFilter.visibility === "shared" && canShare));

  const handleSelect = (id: string) => {
    setSelectedId(id);
    deleteMutation.reset();
    setValidationWarning(null);
    if (!id) return;
    const chosen: SavedFilter | undefined = items.find((item) => item.id === id);
    if (!chosen) return;

    const serverIssues = chosen.validation_issues ?? [];
    if (onApplyFilter) {
      if (serverIssues.length > 0) {
        setValidationWarning(
          t("inventory.savedFilters.invalidAstWarning", {
            details: serverIssues.map((issue) => `${issue.field}: ${issue.message}`).join("; "),
          }),
        );
        return;
      }
      const warning = onApplyFilter(chosen);
      if (warning) setValidationWarning(warning);
      return;
    }

    const converted = queryAstToListUrlState(chosen.query_ast, allowedFilterFields);
    if (!converted.valid || serverIssues.length > 0) {
      const messages = [
        ...serverIssues.map((issue) => `${issue.field}: ${issue.message}`),
        ...converted.invalidIssues,
      ];
      setValidationWarning(
        t("inventory.savedFilters.invalidAstWarning", {
          details: messages.join("; "),
        }),
      );
      return;
    }

    if (converted.missingFields.length > 0) {
      setValidationWarning(
        t("inventory.savedFilters.missingFieldsWarning", {
          fields: converted.missingFields.join(", "),
        }),
      );
    }

    onApplyUrlState?.(converted.patch);
  };

  const handleCreateSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!draftName.trim() || createMutation.isPending) return;
    createMutation.mutate();
  };

  const readFeedback = <>
    {filtersQuery.isError && <p role="alert" className="text-sm text-status-negative">{t("inventory.savedFilters.loadError")}</p>}
    <CatalogRetry catalogue={filtersQuery} controlId={creating ? nameId : saveButtonId} label={t("inventory.savedFilters.selectLabel")} />
  </>;

  return (
    <div
      className="flex min-w-0 max-w-full flex-wrap items-center gap-2 text-xs"
      data-testid="inventory-saved-filters"
    >
      {!creating && readFeedback}
      {(filtersQuery.isPending || items.length > 0) && <div className="inline-flex min-w-0 max-w-full items-center gap-1.5">
        <BookmarkCheck aria-hidden="true" className="h-3.5 w-3.5 shrink-0 text-muted-foreground" />
        <FormSelect
          aria-label={t("inventory.savedFilters.selectLabel")}
          placeholder={t("inventory.savedFilters.placeholder")}
          disabled={items.length === 0 || deleteMutation.isPending}
          value={selectedFilter?.id ?? ""}
          onValueChange={handleSelect}
          options={[
            ...(selectedFilter ? [{
              value: "",
              label: t("inventory.savedFilters.clearSelection"),
            }] : []),
            ...items.map((item) => ({
              value: item.id,
              label: `${item.name} (${item.visibility === "shared"
                ? t("inventory.savedFilters.visibilityShared")
                : t("inventory.savedFilters.visibilityPrivate")})`,
            })),
          ]}
          className="min-w-0"
          triggerClassName="px-2 text-xs"
        />
      </div>}

      {canDeleteSelected && selectedFilter && (
        <Button
          ref={deleteTrigger}
          type="button"
          size="sm"
          variant="outline"
          aria-label={t("inventory.savedFilters.deleteLabel", { name: selectedFilter.name })}
          disabled={deleteMutation.isPending}
          onClick={() => deleteMutation.mutate(selectedFilter.id)}
        >
          <Trash2 className="h-3.5 w-3.5" />
        </Button>
      )}

      <Dialog open={creating} onOpenChange={open => {
        if (createMutation.isPending) return;
        if (!open) return closeForm();
        setCreating(true);
      }}>
        <DialogTrigger asChild>
          <Button id={saveButtonId} type="button" variant="outline" disabled={deleteMutation.isPending}>{t("inventory.savedFilters.saveCurrent")}</Button>
        </DialogTrigger>
        <DialogContent className="gap-[16px] sm:max-w-md" closeDisabled={createMutation.isPending}>
          <DialogHeader><DialogTitle>{t("inventory.savedFilters.saveCurrent")}</DialogTitle></DialogHeader>
          <form onSubmit={handleCreateSubmit} aria-label={t("inventory.savedFilters.saveCurrent")} className="grid min-w-0 gap-[16px]">
            <FormField htmlFor={nameId} label={t("inventory.savedFilters.nameLabel")}>
              <Input id={nameId} disabled={createMutation.isPending} value={draftName}
                onChange={event => setDraftName(event.target.value)} maxLength={120} required />
            </FormField>
            {canShare && (
              <FormSelect<"private" | "shared">
                label={t("inventory.savedFilters.visibilityLabel")}
                value={draftVisibility}
                onValueChange={setDraftVisibility}
                disabled={createMutation.isPending}
                options={[
                  { value: "private", label: t("inventory.savedFilters.visibilityPrivate") },
                  { value: "shared", label: t("inventory.savedFilters.visibilityShared") },
                ]}
              />
            )}
            {readFeedback}
            {createMutation.isError && <SubmissionAlert>{t("inventory.savedFilters.saveError")}</SubmissionAlert>}
            <DialogFooter className="max-sm:gap-[8px] max-sm:[&>button]:flex-auto">
              <Button type="button" variant="outline" disabled={createMutation.isPending} onClick={closeForm}>{t("cancel")}</Button>
              <Button type="submit" loading={createMutation.isPending} disabled={!draftName.trim()}>{t("save")}</Button>
            </DialogFooter>
          </form>
        </DialogContent>
      </Dialog>

      {validationWarning && (
        <span
          role="alert"
          className="inline-flex items-center gap-1 rounded border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-amber-900 dark:text-amber-200"
        >
          <AlertCircle className="h-3.5 w-3.5 shrink-0" />
          <span>{validationWarning}</span>
        </span>
      )}

      {deleteMutation.isError && deleteMutation.variables === selectedFilter?.id && (
        <SubmissionAlert trigger={deleteTrigger}>{t("inventory.savedFilters.deleteError")}</SubmissionAlert>
      )}
    </div>
  );
}
