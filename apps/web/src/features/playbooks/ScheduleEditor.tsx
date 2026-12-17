import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import { Button } from "@/shared/ui-primitives/button";
import { Input } from "@/shared/ui-primitives/input";
import FormSelect from "@/shared/ui-shared/FormSelect";
import SearchableSelect from "@/shared/ui-shared/SearchableSelect";
import type { JobTemplate, JobTemplateVarsSchema, PlaybookTargetSetListItem } from "./api";
import { SiteRunnerField } from "@/shared/site-runners";
import FormField, { FormFieldControl } from "@/shared/ui-shared/FormField";
import FormGrid from "@/shared/ui-shared/FormGrid";
import { SwitchRow } from "@/shared/ui-primitives/switch";
import { EditorNotice, type FailedReference } from "./PlaybookFormFields";
import { concurrencyPolicies, type ScheduleForm } from "./playbookFormModels";
import { TargetSetPicker, type TargetSetPreviewState } from "./TargetSetPicker";
import { fixedSnapshotTargets, scheduleDraftErrorDefaults, validateScheduleDraft } from "./scheduleModel";
import { describeScheduleCron } from "./playbookPageFormat";
import TargetSetSelectorBuilder from "./TargetSetSelectorBuilder";
import { emptySelectorModel, modelToSelector, selectorToModel } from "./selectorModel";
import ParametersEditor from "./ParametersEditor";
import { jobVarsSchema, parseParameterValues, parseVarsSchema, type Extravars } from "./varsSchema";
import type { LaunchResource } from "./launchReadiness";

export function ScheduleEditor({ form, jobTemplates, targetSets, varsSchema, onFormChange: changeDraft, onBack, submitting, resolvingTargets = false, dirty = false, referenceError, failedReference, editing = false, jobLocked = editing, executionSummary, onSave, onSelectTargetSet, onRefreshSnapshot, snapshotPending = false, targetSetPreview, focusTargetSet, onCreateTargetSet, onBrowseTargetSets, readiness, enableDisabled = false, enableDescription }: Readonly<{
  form: ScheduleForm;
  jobTemplates: JobTemplate[];
  varsSchema?: LaunchResource<JobTemplateVarsSchema>;
  targetSets: PlaybookTargetSetListItem[];
  onFormChange: React.Dispatch<React.SetStateAction<ScheduleForm>>;
  onBack: () => void;
  submitting: boolean;
  resolvingTargets?: boolean;
  dirty?: boolean;
  referenceError?: string;
  failedReference?: FailedReference;
  editing?: boolean;
  jobLocked?: boolean;
  executionSummary?: React.ReactNode;
  onSave?: () => void;
  onSelectTargetSet?: (id: string) => void;
  /** Opens the snapshot diff for a fixed schedule copied from a target set. */
  onRefreshSnapshot?: () => void;
  snapshotPending?: boolean;
  targetSetPreview?: TargetSetPreviewState;
  focusTargetSet?: boolean;
  /** Opens the target-set create flow; the owner passes it only with the create permission. */
  onCreateTargetSet?: () => void;
  /** Opens the target-set list; the owner passes it only with the read permission. */
  onBrowseTargetSets?: () => void;
  readiness?: React.ReactNode;
  enableDisabled?: boolean;
  enableDescription?: string;
}>) {
  const { t, i18n } = useTranslation();
  const [parametersValid, setParametersValid] = useState(true);
  const [incomplete, setIncomplete] = useState(false);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const selectedJob = jobTemplates.find((job) => job.id === form.jobTemplateId);
  const schema = jobVarsSchema(selectedJob?.vars_schema, varsSchema?.status === "ready" ? varsSchema.data : undefined);
  const hasParameters = parseVarsSchema(schema).length > 0;
  const schemaReady = selectedJob?.vars_schema?.kind !== "project_file" || varsSchema?.status === "ready";
  const incompleteParameters = schemaReady && hasParameters && incomplete;
  let jobValues: Extravars = {};
  let savedParametersValid = true;
  try { jobValues = parseParameterValues(JSON.stringify(selectedJob?.options.extra_vars ?? {})); } catch { savedParametersValid = false; }
  const onFormChange: typeof changeDraft = (next) => { if (!submitting) changeDraft(next); };
  const fieldId = useId();
  const targets = targetSets.filter((target) => target.mode === form.selectionMode);
  const errors = dirty ? validateScheduleDraft(form) : [];
  const cronMeaning = describeScheduleCron(t, form.cronExpression, i18n.resolvedLanguage);
  const nameError = (dirty || submitAttempted) && !form.name.trim();
  const save = onSave ? () => { setSubmitAttempted(true); if (!form.name.trim()) return; onSave(); } : undefined;
  const snapshotTargets = fixedSnapshotTargets(form);
  let selectorModel;
  try {
    const selector: unknown = JSON.parse(form.targetsJson);
    if (selector && typeof selector === "object" && !Array.isArray(selector)) selectorModel = selectorToModel(selector);
  } catch { /* An invalid draft remains editable and is rejected on save. */ }
  return <EntityEditorPage scope="routed" title={t(editing ? "playbooks.page.dialogs.schedule.editTitle" : "playbooks.page.dialogs.schedule.title")} description={t("playbooks.scheduleDraft.description", { defaultValue: "Schedule a saved job template with a target selection." })}
    bodyClassName="space-y-4" onBack={() => { if (!submitting) onBack(); }} backLabel={t("back")}
    saving={submitting} onSave={save} saveDisabled={resolvingTargets || !!failedReference || (hasParameters && !parametersValid) || !savedParametersValid || !schemaReady} saveLabel={t("save")} onCancel={onBack} cancelLabel={t("cancel")} dirty={dirty || incompleteParameters} dirtyMessage={t("editor.unsavedChanges", { defaultValue: "You have unsaved changes" })}>
    <EditorNotice message={referenceError} failed={failedReference} focusId={`${fieldId}-name`} />
    {resolvingTargets && !failedReference && <p role="status" className="text-sm text-muted-foreground">{t("playbooks.launchDialog.loadingPreview")}</p>}
    <fieldset disabled={submitting || resolvingTargets} inert={submitting || resolvingTargets} className="min-w-0">
      <FormGrid className="min-w-0 gap-4 md:grid-cols-2">
      {!savedParametersValid && <p role="alert" className="text-sm text-destructive md:col-span-2">{t("playbooks.parameters.savedInvalid", { defaultValue: "The saved parameters are invalid. Edit the job before launching." })}</p>}
      <FormField label={t("name")} htmlFor={`${fieldId}-name`} error={nameError ? t("playbooks.scheduleDraft.errors.name") : undefined}><FormFieldControl><Input id={`${fieldId}-name`} value={form.name} onChange={(event) => onFormChange((prev) => ({ ...prev, name: event.target.value }))} /></FormFieldControl></FormField>
      {!schemaReady && <p role="status" className="text-sm text-status-warning md:col-span-2">{t(varsSchema?.status === "failed" ? "playbooks.parameters.schemaFailed" : "playbooks.parameters.schemaLoading")}</p>}
      <FormField label={t("playbooks.scheduleDraft.job")} htmlFor={`${fieldId}-job`}>{jobLocked ? <Input id={`${fieldId}-job`} readOnly value={selectedJob?.name ?? t("playbooks.catalog.status.unavailable")} /> : <SearchableSelect id={`${fieldId}-job`} value={form.jobTemplateId} disabled={incompleteParameters} onValueChange={(jobTemplateId) => onFormChange((prev) => ({ ...prev, jobTemplateId }))} items={jobTemplates.map((job) => ({ id: job.id, label: job.name }))} placeholder={t("playbooks.scheduleDraft.chooseJob")} searchPlaceholder={t("search")} />}</FormField>
      <FormField label={t("playbooks.page.schedules.cron")} htmlFor={`${fieldId}-cron`} help={cronMeaning}>
        <FormFieldControl>
          <Input id={`${fieldId}-cron`} value={form.cronExpression}
            onChange={(event) => onFormChange((prev) => ({ ...prev, cronExpression: event.target.value }))} placeholder="0 3 * * *" />
        </FormFieldControl>
      </FormField>
      <FormField label={t("playbooks.page.schedules.timezone")} htmlFor={`${fieldId}-timezone`}><Input id={`${fieldId}-timezone`} value={form.timezone} onChange={(event) => onFormChange((prev) => ({ ...prev, timezone: event.target.value }))} placeholder="UTC" /></FormField>
      <FormSelect value={form.selectionMode} onValueChange={(selectionMode: "static" | "dynamic") => onFormChange((prev) => ({ ...prev, selectionMode, targetSetId: "", targetsJson: selectionMode === "dynamic" ? JSON.stringify(modelToSelector(emptySelectorModel()), null, 2) : "" }))} label={t("playbooks.scheduleDraft.targets", { defaultValue: "Target selection" })} options={[
        { value: "static", label: t("playbooks.scheduleDraft.fixedSnapshot", { defaultValue: "Fixed snapshot" }) },
        { value: "dynamic", label: t("playbooks.scheduleDraft.dynamicSelector", { defaultValue: "Dynamic selector" }) },
      ]} />
      <p className="text-sm text-muted-foreground md:col-span-2">{t(form.selectionMode === "static" ? "playbooks.scheduleDraft.snapshotHint" : "playbooks.scheduleDraft.dynamicHint", { defaultValue: form.selectionMode === "static" ? "The host list is frozen when you save. Editing the target set does not change this schedule; update the snapshot from the set to apply a new composition." : "The composition is recomputed from the saved selector on every firing. Editing the target set does not rewrite the saved selector; select the set again to copy its current rules." })}</p>
      <FormField label={form.selectionMode === "static" ? t("playbooks.scheduleDraft.fixedSnapshotSet") : t("playbooks.scheduleDraft.dynamicSet")} htmlFor={`${fieldId}-target-set`}>
        <TargetSetPicker id={`${fieldId}-target-set`} targetSets={targets} value={form.targetSetId}
          onValueChange={(targetSetId) => onSelectTargetSet?.(targetSetId)}
          preview={targetSetPreview} focusOnReturn={focusTargetSet} incompleteParameters={incompleteParameters} disabled={submitting || resolvingTargets}
          placeholder={t("playbooks.page.placeholders.targetSet")} onCreate={onCreateTargetSet} onBrowse={onBrowseTargetSets} />
      </FormField>
      {form.selectionMode === "static" && <div className="flex min-w-0 flex-wrap items-center gap-2">
        {snapshotTargets && <p className="text-sm text-muted-foreground">{t("playbooks.scheduleDraft.snapshotCount", { count: snapshotTargets.length, defaultValue: "Hosts in snapshot: {{count}}" })}</p>}
        {onRefreshSnapshot && form.targetSetId && <Button type="button" variant="outline" size="sm" disabled={snapshotPending} onClick={onRefreshSnapshot}>{t("playbooks.scheduleDraft.updateSnapshot", { defaultValue: "Update snapshot from set" })}</Button>}
      </div>}
      {form.selectionMode === "dynamic" && selectorModel && <div className="md:col-span-2"><TargetSetSelectorBuilder model={selectorModel} onChange={(next) => onFormChange((prev) => ({ ...prev, targetsJson: JSON.stringify(modelToSelector(next), null, 2), targetSetId: "" }))} /></div>}
      {form.targetsJson && (form.selectionMode === "static" ? !snapshotTargets : !selectorModel) && (
        <p role="alert" className="text-sm text-status-warning md:col-span-2">{t("playbooks.scheduleDraft.chooseTargetsAgain")}</p>
      )}
      {(selectedJob?.inventory.kind === "managed" || form.outboundRunner != null) && <div className="md:col-span-2">
        <SiteRunnerField
          id={`${fieldId}-outbound-runner`}
          value={form.outboundRunner}
          onChange={(runner) => onFormChange((prev) => ({
            ...prev,
            outboundRunner: runner
              ? { runner_id: runner.runner_id, generation: runner.generation }
              : null,
          }))}
          disabled={submitting}
        />
      </div>}
      <details className="min-w-0 md:col-span-2">
        <summary className="min-h-11 cursor-pointer py-3 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">{t("playbooks.page.schedules.options")}</summary>
        <div className="mt-3 space-y-4">
          <FormSelect value={form.concurrencyPolicy} onValueChange={(concurrencyPolicy) => onFormChange((prev) => ({ ...prev, concurrencyPolicy }))} label={t("playbooks.page.schedules.concurrency")} options={concurrencyPolicies.map((policy) => ({ value: policy, label: t(`playbooks.page.schedules.concurrencyPolicy.${policy}`) }))} />
          <FormField label={t("playbooks.page.schedules.misfire")} htmlFor={`${fieldId}-misfire`}><Input id={`${fieldId}-misfire`} value={t(`playbooks.page.schedules.misfirePolicy.${form.misfirePolicy}`, { defaultValue: form.misfirePolicy })} readOnly /></FormField>
          {selectedJob && schemaReady && hasParameters && <ParametersEditor key={selectedJob.id} schema={schema} inherited={jobValues} value={form.extraVars} onChange={(extraVars) => onFormChange((prev) => ({ ...prev, extraVars }))} onValidityChange={setParametersValid} onIncompleteChange={setIncomplete} disabled={submitting} />}
        </div>
      </details>
      {readiness && <div className="min-w-0 md:col-span-2">{readiness}</div>}
      <SwitchRow label={t("enabled")} checked={form.enabled} disabled={enableDisabled} description={enableDescription} onCheckedChange={(enabled) => onFormChange((prev) => ({ ...prev, enabled }))} />
      {errors.filter((error) => error !== "name").length > 0 && <ul className="list-disc pl-4 text-sm text-status-warning md:col-span-2">{errors.filter((error) => error !== "name").map((error) => <li key={error}>{t(`playbooks.scheduleDraft.errors.${error}`, { defaultValue: scheduleDraftErrorDefaults[error] })}</li>)}</ul>}
      <div className="min-w-0 space-y-1 border-t border-border pt-3 text-sm text-muted-foreground md:col-span-2">
        <p>{t("playbooks.scheduleDraft.ownerRequired", { defaultValue: "The schedule runs with its owner's current permissions." })}</p>
        {executionSummary}
      </div>
      </FormGrid>
    </fieldset>
  </EntityEditorPage>;
}
