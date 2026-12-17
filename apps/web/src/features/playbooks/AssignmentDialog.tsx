import { useId } from "react";
import { useTranslation } from "react-i18next";
import { ChevronDown } from "lucide-react";

import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import EntityEditorHost from "@/shared/ui-shared/EntityEditorHost";
import SearchableSelect from "@/shared/ui-shared/SearchableSelect";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/shared/ui-primitives/collapsible";
import type {
  JobTemplate,
  PlaybookTargetSetListItem,
} from "@/features/playbooks/api";
import { FieldHelp } from "@/shared/ui-shared/FieldHelp";
import { automationDocUrl } from "@/shared/lib/automationDocs";
import PlaybookScopeFields from "./PlaybookScopeFields";
import FormField from "@/shared/ui-shared/FormField";
import FormGrid from "@/shared/ui-shared/FormGrid";
import { SwitchRow } from "@/shared/ui-primitives/switch";
import { EditorNotice, type FailedReference } from "./PlaybookFormFields";
import { TargetSetPicker, type TargetSetPreviewState } from "./TargetSetPicker";
import type { AssignmentForm } from "./assignmentFormModel";
import type { PlaybookScopeEntities } from "./usePlaybookScopeEntities";

export function AssignmentDialog({
  open,
  editing,
  dirty,
  restoredTrigger,
  form,
  onFormChange: changeDraft,
  playbooks,
  allTargetSets,
  referencesUnavailable,
  failedReference,
  missingSelection,
  targetSetPreview,
  onCreateTargetSet,
  scopeEntities,
  onOpenChange,
  onSubmit,
  submitting,
  error,
}: Readonly<{
  open: boolean;
  editing: boolean;
  dirty: boolean;
  restoredTrigger?: React.RefObject<HTMLButtonElement | null>;
  form: AssignmentForm;
  onFormChange: React.Dispatch<React.SetStateAction<AssignmentForm>>;
  playbooks: JobTemplate[];
  allTargetSets: PlaybookTargetSetListItem[];
  referencesUnavailable: boolean;
  failedReference?: FailedReference;
  missingSelection: boolean;
  targetSetPreview: TargetSetPreviewState;
  /** Opens the target-set create flow; the owner passes it only with the create permission. */
  onCreateTargetSet?: () => void;
  scopeEntities: PlaybookScopeEntities;
  onOpenChange: (open: boolean) => void;
  onSubmit: () => void;
  submitting: boolean;
  error?: string;
}>) {
  const { t, i18n } = useTranslation();
  const fieldId = useId();
  const onFormChange: typeof changeDraft = (next) => { if (!submitting) changeDraft(next); };
  return (
    <EntityEditorHost open={open} dirty={dirty} saving={submitting} restoredTrigger={restoredTrigger} onOpenChange={(next) => { if (!submitting) onOpenChange(next); }}
      title={t(editing ? "playbooks.page.dialogs.assignment.editTitle" : "playbooks.page.dialogs.assignment.title")}
      description={t("playbooks.page.dialogs.assignment.description")}
      footer={<>
        <Button data-editor-cancel variant="outline" disabled={submitting} onClick={() => onOpenChange(false)}>{t("cancel")}</Button>
        <Button onClick={onSubmit} disabled={submitting || referencesUnavailable || missingSelection || !form.jobTemplateId || !form.targetSetId || (form.scopeKind !== "global" && !form.scopeId)}>
          {editing ? t("save") : t("create")}
        </Button>
      </>}>
          <fieldset disabled={submitting} inert={submitting} className="flex min-w-0 flex-col gap-4 py-2">
            <EditorNotice message={error} failed={failedReference} focusId={`${fieldId}-name`} />
              <FormGrid className="gap-3 md:grid-cols-2">
                <FormField label={t("playbooks.scheduleDraft.job")} htmlFor={`${fieldId}-job`} required>
                  <SearchableSelect
                    id={`${fieldId}-job`}
                    disabled={submitting || referencesUnavailable || !playbooks.length}
                    value={form.jobTemplateId}
                    onValueChange={(value) => onFormChange((prev) => ({ ...prev, jobTemplateId: value }))}
                    items={playbooks.map((item) => ({
                      id: item.id,
                      label: item.name,
                    }))}
                    placeholder={t(playbooks.length || referencesUnavailable ? "playbooks.scheduleDraft.chooseJob" : "playbooks.page.empty.jobTemplates")}
                    searchPlaceholder={t("search")}
                  />
                </FormField>
                <FormField label={t("name")} htmlFor={`${fieldId}-name`}>
                  <Input id={`${fieldId}-name`} value={form.name} onChange={(event) => onFormChange((prev) => ({ ...prev, name: event.target.value }))} />
                </FormField>
              </FormGrid>
              <FormField
                label={t("playbooks.page.fields.targetSet")}
                required
                labelAccessory={<FieldHelp text={t("playbooks.page.help.targetSet")} href={automationDocUrl(i18n.resolvedLanguage, "targets", "assignments")} />}
                htmlFor={`${fieldId}-target-set`}
              >
                <TargetSetPicker
                  id={`${fieldId}-target-set`}
                  focusOnReturn={!!restoredTrigger}
                  targetSets={allTargetSets}
                  value={form.targetSetId}
                  onValueChange={(targetSetId) => onFormChange((prev) => ({ ...prev, targetSetId }))}
                  preview={targetSetPreview}
                  disabled={submitting || referencesUnavailable}
                  placeholder={t(allTargetSets.length || referencesUnavailable ? "playbooks.page.placeholders.targetSet" : "playbooks.page.placeholders.noTargetSets")}
                  onCreate={onCreateTargetSet}
                />
              </FormField>
              <PlaybookScopeFields
                scopeKind={form.scopeKind}
                scopeId={form.scopeId}
                onScopeKindChange={(scopeKind) => onFormChange((prev) => ({ ...prev, scopeKind }))}
                onScopeIdChange={(scopeId) => onFormChange((prev) => ({ ...prev, scopeId }))}
                entities={scopeEntities}
              />
            <Collapsible>
              <CollapsibleTrigger className="group flex min-h-8 max-w-full items-center gap-1.5 rounded-sm text-left text-sm font-medium hover:text-primary max-md:min-h-[44px] pointer-coarse:min-h-[44px]">
                <ChevronDown aria-hidden className="size-4 shrink-0 text-muted-foreground motion-safe:transition-transform group-data-[state=closed]:-rotate-90" />
                {t("playbooks.page.dialogs.assignment.sectionBehavior")}
              </CollapsibleTrigger>
              <CollapsibleContent className="space-y-3 pt-2">
                <FormField
                  label={t("playbooks.page.fields.priority")}
                  labelAccessory={<FieldHelp text={t("playbooks.page.help.priority")} href={automationDocUrl(i18n.resolvedLanguage, "targets", "assignments")} />}
                  htmlFor={`${fieldId}-priority`}
                >
                  <Input id={`${fieldId}-priority`} inputMode="numeric" value={form.priority} onChange={(event) => onFormChange((prev) => ({ ...prev, priority: event.target.value }))} />
                </FormField>
                <div className="grid grid-cols-1 gap-3 md:grid-cols-2">
                  <SwitchRow label={t("enabled")} description={t("playbooks.page.help.enabled")} checked={form.enabled} onCheckedChange={(checked) => onFormChange((prev) => ({ ...prev, enabled: checked }))} />
                  <SwitchRow label={t("playbooks.page.fields.visible")} description={t("playbooks.page.help.visible")} checked={form.visible} onCheckedChange={(checked) => onFormChange((prev) => ({ ...prev, visible: checked }))} />
                  <SwitchRow label={t("playbooks.page.fields.executable")} description={t("playbooks.page.help.executable")} checked={form.executable} onCheckedChange={(checked) => onFormChange((prev) => ({ ...prev, executable: checked }))} />
                  <SwitchRow label={t("playbooks.page.fields.quickAction")} description={t("playbooks.page.help.quickAction")} checked={form.quickActionEnabled} onCheckedChange={(checked) => onFormChange((prev) => ({ ...prev, quickActionEnabled: checked }))} />
                </div>
              </CollapsibleContent>
            </Collapsible>
          </fieldset>
    </EntityEditorHost>
  );
}
