import { useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useApiMutation } from "@/shared/api/hooks";
import { notify } from "@/shared/lib/notifications";
import { Button } from "@/shared/ui-primitives/button";
import { Dialog, DialogContent, DialogHeader, DialogTitle, DialogDescription, DialogFooter } from "@/shared/ui-primitives/dialog";
import {
  createAssignment,
  updateAssignment,
  type ConnConfAssignment,
  type ConnConfScopeType,
} from "./api";
import AssignmentFields from "./AssignmentFields";

/**
 * Add/edit an assignment in a focused modal so it never competes with the
 * record editor. On create the scope/target/weight are captured; on edit the
 * backend PUT accepts a scope retarget alongside weight/enabled, so every
 * control is editable and prefilled from `assignment`. All create/edit
 * mutations, scope validation and cache invalidation live here.
 */
const AssignmentDialog = ({
  open,
  onOpenChange,
  onCloseAutoFocus,
  recordId,
  assignment,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  recordId: string;
  /** Present in edit mode; null/undefined for create. */
  assignment?: ConnConfAssignment | null;
}) => {
  const { t } = useTranslation();
  const qc = useQueryClient();
  const isEditing = !!assignment;

  const [scopeType, setScopeType] = useState<ConnConfScopeType>("region");
  const [scopeId, setScopeId] = useState("");
  const [weight, setWeight] = useState(0);
  const [enabled, setEnabled] = useState(true);

  // Reset the form to a clean draft (create) or the assignment (edit) each
  // time the dialog opens or its target changes, so a previous session never
  // bleeds through. Done during render via a sentinel (React's recommended
  // pattern) rather than in an effect, so the form never flashes stale values.
  const sentinel = open ? (assignment?.id ?? "__create__") : "__closed__";
  const [prevSentinel, setPrevSentinel] = useState(sentinel);
  if (prevSentinel !== sentinel) {
    setPrevSentinel(sentinel);
    if (assignment) {
      setScopeType(assignment.scope_type as ConnConfScopeType);
      setScopeId(assignment.scope_id ?? "");
      setWeight(assignment.weight);
      setEnabled(assignment.enabled);
    } else {
      setScopeType("region");
      setScopeId("");
      setWeight(0);
      setEnabled(true);
    }
  }

  const invalidate = () =>
    qc.invalidateQueries({ queryKey: ["connection-config", "assignments", recordId] });

  const createMutation = useApiMutation({
    mutationFn: () =>
      createAssignment({
        record_id: recordId,
        scope_type: scopeType,
        scope_id: scopeType === "global" ? null : scopeId,
        weight,
      }),
    onSuccess: () => {
      void invalidate();
      onOpenChange(false);
      notify("success", t("connectionConfig.assignments.added"));
    },
    onError: () =>
      notify("error", t("connectionConfig.assignments.addFailed")),
  });

  const editMutation = useApiMutation({
    mutationFn: (id: string) =>
      updateAssignment(id, {
        scope_type: scopeType,
        scope_id: scopeType === "global" ? null : scopeId,
        weight,
        enabled,
      }),
    onSuccess: () => {
      void invalidate();
      onOpenChange(false);
      notify("success", t("connectionConfig.assignments.updated"));
    },
    onError: () =>
      notify("error", t("connectionConfig.assignments.updateFailed")),
  });

  const canSave = scopeType === "global" || !!scopeId;
  const saving = createMutation.isPending || editMutation.isPending;

  const submit = () => {
    if (!canSave || saving) return;
    if (isEditing && assignment) editMutation.mutate(assignment.id);
    else createMutation.mutate();
  };

  return (
    <Dialog open={open} onOpenChange={next => { if (!saving) onOpenChange(next); }}>
      <DialogContent onCloseAutoFocus={onCloseAutoFocus} className="max-h-[90dvh] overflow-y-auto sm:max-w-[640px]">
        <DialogHeader>
          <DialogTitle className="text-xl">
            {isEditing
              ? t("connectionConfig.assignments.editHeading")
              : t("connectionConfig.assignments.addHeading")}
          </DialogTitle>
          <DialogDescription className="text-xs">
            {t("connectionConfig.assignments.whatIsHint")}
          </DialogDescription>
        </DialogHeader>

        <fieldset disabled={saving} inert={saving} className="flex min-w-0 flex-col gap-4" aria-busy={saving}>
          <AssignmentFields
            scopeType={scopeType}
            scopeId={scopeId}
            weight={weight}
            onScopeChange={(value) => {
              setScopeType(value);
              setScopeId("");
            }}
            onTargetChange={setScopeId}
            onWeightChange={value => setWeight(Number(value) || 0)}
            status={isEditing ? { enabled, onChange: setEnabled } : undefined}
          />
        </fieldset>

        <DialogFooter>
          <Button variant="outline" size="sm" disabled={saving} onClick={() => onOpenChange(false)}>
            {t("cancel")}
          </Button>
          <Button
            size="sm"
            disabled={!canSave || saving}
            onClick={submit}
          >
            {isEditing
              ? t("saveChanges")
              : t("connectionConfig.assignments.confirmAdd")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
};

export default AssignmentDialog;
