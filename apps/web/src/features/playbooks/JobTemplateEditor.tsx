import { useId, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";

import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import { Input } from "@/shared/ui-primitives/input";
import { Textarea } from "@/shared/ui-primitives/textarea";
import FormSelect from "@/shared/ui-shared/FormSelect";
import SearchableSelect from "@/shared/ui-shared/SearchableSelect";
import type {
  PlaybookExecutionEnvironment,
  PlaybookTargetSetListItem,
  Project,
  ProjectEntry,
  ProjectRevisionIdentity,
} from "@/features/playbooks/api";
import type { AutomationSecret } from "@/features/automation-secrets/api";

import FormField from "@/shared/ui-shared/FormField";
import FormGrid from "@/shared/ui-shared/FormGrid";
import { SwitchRow } from "@/shared/ui-primitives/switch";
import { EditorNotice, type FailedReference } from "./PlaybookFormFields";
import { TargetSetPicker, type TargetSetPreviewState } from "./TargetSetPicker";
import type { JobTemplateForm } from "./playbookFormModels";
import { jobDraftErrorDefaults, jobDraftFieldErrors } from "./jobTemplateModel";
import { EntrypointsField, EnvironmentField, InventoryFilesField, JobFieldError, SecretReferencesField } from "./JobDraftFields";
import { SshRecordField } from "./ProjectAuthFields";
import type { ProjectAuthOptions } from "./useProjectAuthOptions";
import { AnsibleOptionsFields } from "./AnsibleOptionsFields";
import ParametersEditor from "./ParametersEditor";
import { NO_PARAMETERS_SCHEMA, isObject, parseVarsSchema, projectFileVarsSchema } from "./varsSchema";
import { projectFilePaths } from "./projectFilesModel";

export function JobTemplateEditor({
  form,
  projects,
  targetSets,
  executionEnvironments,
  entrypointFiles = [],
  projectEntries = [],
  entrypointFilesLoading = false,
  entrypointFilesError,
  entrypointHint,
  projectRevisionMissing = false,
  inventoryMissing = false,
  secrets = [],
  secretsLoading = false,
  secretsError,
  authOptions,
  revisionIdentity,
  revisionLoading = false,
  revisionUnavailable = false,
  onFormChange: changeDraft,
  onBack,
  submitting,
  referenceError,
  failedReference,
  dirty = false,
  onSave,
  saveBlocked = false,
  editing = false,
  targetSetPreview,
  focusTargetSet,
  onCreateTargetSet,
  onBrowseTargetSets,
  readiness,
  enableDisabled = false,
  enableDescription,
}: Readonly<{
  form: JobTemplateForm;
  projects: Project[];
  targetSets: PlaybookTargetSetListItem[];
  executionEnvironments: PlaybookExecutionEnvironment[];
  entrypointFiles?: string[];
  projectEntries?: ProjectEntry[];
  entrypointFilesLoading?: boolean;
  entrypointFilesError?: string;
  entrypointHint?: string;
  projectRevisionMissing?: boolean;
  inventoryMissing?: boolean;
  secrets?: AutomationSecret[];
  secretsLoading?: boolean;
  secretsError?: string;
  authOptions: ProjectAuthOptions;
  revisionIdentity?: ProjectRevisionIdentity | null;
  revisionLoading?: boolean;
  revisionUnavailable?: boolean;
  onFormChange: React.Dispatch<React.SetStateAction<JobTemplateForm>>;
  onBack: () => void;
  submitting: boolean;
  referenceError?: string;
  failedReference?: FailedReference;
  dirty?: boolean;
  onSave?: () => void;
  saveBlocked?: boolean;
  editing?: boolean;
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
  const { t } = useTranslation();
  const fieldId = useId();
  const [parametersValid, setParametersValid] = useState(true);
  const [incomplete, setIncomplete] = useState(false);
  let schema: unknown = NO_PARAMETERS_SCHEMA;
  let schemaValid = true;
  try {
    if (form.varsSchemaKind === "inline") schema = JSON.parse(form.varsSchema);
    if (form.varsSchemaKind === "project_file") {
      schema = projectFileVarsSchema(projectEntries, form.varsSchemaPath);
    }
  } catch { schemaValid = false; }
  const declaredParameters = parseVarsSchema(schema);
  const hasExtraVars = (() => {
    try {
      const value: unknown = JSON.parse(form.extraVars);
      return isObject(value) && Object.keys(value).length > 0;
    } catch { return false; }
  })();
  const showParameters = form.varsSchemaKind !== "none" && (declaredParameters.length > 0 || hasExtraVars);
  const incompleteParameters = schemaValid && showParameters && incomplete;
  const lockRevision = incompleteParameters && form.varsSchemaKind === "project_file";
  const projectFiles = useMemo(() => projectFilePaths(projectEntries), [projectEntries]);
  const onFormChange: typeof changeDraft = (next) => { if (!submitting) changeDraft(next); };
  const errors = jobDraftFieldErrors(form);
  const project = projects.find((item) => item.id === form.projectId);
  const gitSource = project?.source.kind === "git";
  const fieldError = (field: keyof typeof errors) => (dirty ? errors[field] : undefined);
  const set = <K extends keyof JobTemplateForm>(key: K, value: JobTemplateForm[K]) => onFormChange((prev) => ({ ...prev, [key]: value }));
  const currentRevisionId = project?.current_revision_id ?? "";
  const currentCommit = revisionIdentity?.id === currentRevisionId ? revisionIdentity.source_commit_oid : null;
  const pinnedKnown = revisionIdentity?.id === form.revision;
  const pinnedCommit = pinnedKnown ? revisionIdentity.source_commit_oid : null;
  const revisionItems: Array<{ id: string; label: string; disabled?: boolean }> = [];
  if (currentRevisionId) {
    revisionItems.push({ id: currentRevisionId, label: currentCommit ? `${t("playbooks.jobDraft.currentRevision", { defaultValue: "Current revision" })} · ${currentCommit.slice(0, 12)}` : t("playbooks.jobDraft.currentRevision", { defaultValue: "Current revision" }) });
  }
  if (form.revision && form.revision !== currentRevisionId) {
    revisionItems.push({
      id: form.revision,
      label: pinnedKnown ? (pinnedCommit ? `${t("playbooks.jobDraft.pinnedRevision", { defaultValue: "Pinned revision" })} · ${pinnedCommit.slice(0, 12)}` : t("playbooks.jobDraft.pinnedRevision", { defaultValue: "Pinned revision" })) : revisionLoading ? t("loading") : t("playbooks.jobDraft.revisionUnavailable", { defaultValue: "Revision unavailable" }),
      disabled: !pinnedKnown && !revisionLoading,
    });
  }
  const sshRecordError = fieldError("sshRecord");

  return (
    <EntityEditorPage scope="routed"
      title={t(editing ? "playbooks.page.dialogs.jobTemplate.editTitle" : "playbooks.page.dialogs.jobTemplate.title")}
      description={t("playbooks.page.dialogs.jobTemplate.description")}
      onBack={() => { if (!submitting) onBack(); }}
      backLabel={t("back")}
      saving={submitting}
      onSave={onSave}
      saveDisabled={saveBlocked || (showParameters && !parametersValid) || !schemaValid}
      saveLabel={t("save")}
      onCancel={onBack}
      cancelLabel={t("cancel")}
      dirty={dirty || incompleteParameters}
      dirtyMessage={t("editor.unsavedChanges", { defaultValue: "You have unsaved changes" })}
    >
      <fieldset disabled={submitting} inert={submitting} className="min-w-0">
        <FormGrid className="min-w-0 gap-4 md:grid-cols-2">
        <EditorNotice message={referenceError} failed={failedReference} focusId={`${fieldId}-name`} />
        <div className="min-w-0 md:col-span-2">
          <SwitchRow label={t("enabled")} checked={form.enabled} disabled={enableDisabled} description={enableDescription} onCheckedChange={(enabled) => set("enabled", enabled)} />
          {readiness}
        </div>
        <FormField label={t("name")} htmlFor={`${fieldId}-name`}>
          <Input
            id={`${fieldId}-name`}
            className="h-9 text-sm"
            aria-invalid={fieldError("name") ? true : undefined}
            value={form.name}
            onChange={(event) => set("name", event.target.value)}
          />
          <JobFieldError code={fieldError("name")} />
        </FormField>
        <FormField label={t("playbooks.page.projects.title")} htmlFor={`${fieldId}-project`}>
          <SearchableSelect
            id={`${fieldId}-project`}
            value={form.projectId}
            onValueChange={(projectId) => onFormChange((prev) => prev.projectId === projectId ? prev : { ...prev, projectId, playbookPath: "[]", revisionPolicy: "current", revision: "" })}
            disabled={submitting || lockRevision || projects.length === 0}
            items={projects.map((project) => ({
              id: project.id,
              label: project.name,
            }))}
            placeholder={t("playbooks.page.placeholders.project")}
            searchPlaceholder={t("search")}
          />
          <JobFieldError code={fieldError("project")} />
        </FormField>
        <EntrypointsField
          value={form.playbookPath}
          onChange={(playbookPath) => set("playbookPath", playbookPath)}
          files={entrypointFiles}
          filesLoading={entrypointFilesLoading}
          filesError={entrypointFilesError}
          hint={entrypointHint}
          projectSelected={Boolean(form.projectId)}
          projectRevisionMissing={projectRevisionMissing}
          error={fieldError("entrypoints")}
          disabled={submitting}
        />
        <FormSelect value={form.revisionPolicy} disabled={lockRevision} onValueChange={(revisionPolicy) => onFormChange((prev) => ({ ...prev, revisionPolicy, revision: revisionPolicy === "fixed" ? prev.revision || project?.current_revision_id || "" : prev.revision }))} label={t("playbooks.jobDraft.revisionPolicy", { defaultValue: "Revision policy" })} options={[
          { value: "current", label: t(gitSource ? "playbooks.gitSource.follow" : "playbooks.jobDraft.projectDefault") },
          { value: "fixed", label: t(gitSource ? "playbooks.gitSource.pin" : "playbooks.jobDraft.pinned") },
        ]} />
        {form.revisionPolicy === "fixed" && <FormField label={t("playbooks.jobDraft.revision", { defaultValue: "Revision" })} htmlFor={`${fieldId}-revision`}>
          <SearchableSelect
            id={`${fieldId}-revision`}
            value={form.revision}
            onValueChange={(revision) => set("revision", revision)}
            items={revisionItems}
            disabled={submitting || lockRevision || revisionItems.length === 0}
            placeholder={t("playbooks.jobDraft.revisionUnavailable", { defaultValue: "Revision unavailable" })}
            searchPlaceholder={t("search")}
            emptyText={t("playbooks.jobDraft.revisionUnavailable", { defaultValue: "Revision unavailable" })}
          />
          {revisionUnavailable && <p role="alert" className="text-xs text-status-warning">{t("playbooks.jobDraft.selectedUnavailable")}</p>}
          <JobFieldError code={fieldError("revision")} />
        </FormField>}
        <FormField label={t("playbooks.jobDraft.workdir", { defaultValue: "Working directory" })} htmlFor={`${fieldId}-workdir`}><Input id={`${fieldId}-workdir`} value={form.workingDirectory} onChange={(event) => set("workingDirectory", event.target.value)} /><JobFieldError code={fieldError("workdir")} /></FormField>
        <FormSelect value={form.inventoryMode} onValueChange={(inventoryMode: "managed" | "native") => onFormChange((prev) => ({ ...prev, inventoryMode }))} label={t("playbooks.jobDraft.inventoryMode", { defaultValue: "Inventory source" })} options={[
          { value: "managed", label: t("playbooks.jobDraft.managedInventory", { defaultValue: "Managed inventory" }) },
          { value: "native", label: t("playbooks.jobDraft.nativeInventory", { defaultValue: "Project inventory" }) },
        ]} />
        {form.inventoryMode === "native" && <>
          <InventoryFilesField
            value={form.inventory}
            onChange={(inventory) => set("inventory", inventory)}
            files={projectFiles}
            filesLoading={entrypointFilesLoading}
            filesError={entrypointFilesError}
            hint={inventoryMissing ? t("playbooks.jobDraft.inventoryChanged", { defaultValue: "Some selected inventory files are missing from this revision. Choose them again." }) : undefined}
            projectSelected={Boolean(form.projectId)}
            projectRevisionMissing={projectRevisionMissing}
            error={fieldError("inventory")}
            disabled={submitting}
          />
          <SshRecordField
            id={`${fieldId}-ssh-record`}
            value={form.sshRecordId}
            onChange={(sshRecordId) => set("sshRecordId", sshRecordId)}
            options={authOptions}
            disabled={submitting}
            error={sshRecordError ? t(`playbooks.jobDraft.errors.${sshRecordError}`, { defaultValue: jobDraftErrorDefaults[sshRecordError] }) : undefined}
          /></>}
        <AnsibleOptionsFields value={form.argumentsText} onChange={(argumentsText) => set("argumentsText", argumentsText)} limit={form.limit} onLimitChange={(limit) => set("limit", limit)} disabled={submitting} />
        <EnvironmentField value={form.environment} onChange={(environment) => set("environment", environment)} error={fieldError("environment")} disabled={submitting} />
        <FormSelect label={t("playbooks.parameters.source", { defaultValue: "Parameter declarations" })} value={form.varsSchemaKind} disabled={incompleteParameters} onValueChange={(kind) => set("varsSchemaKind", kind)} options={[
          { value: "none", label: t("playbooks.parameters.sourceNone", { defaultValue: "No parameters" }) },
          { value: "inline", label: t("playbooks.parameters.sourceInline", { defaultValue: "Declare in this job" }) },
          { value: "project_file", label: t("playbooks.parameters.sourceFile", { defaultValue: "Use a project schema file" }) },
        ]} />
        {form.varsSchemaKind === "project_file" && <FormField label={t("playbooks.parameters.schemaFile", { defaultValue: "JSON Schema file" })} htmlFor={`${fieldId}-schema-file`}><SearchableSelect id={`${fieldId}-schema-file`} value={form.varsSchemaPath} onValueChange={(path) => set("varsSchemaPath", path)} items={projectEntries.filter(entry => entry.content.kind === "file").map(({ path }) => ({ id: path, label: path }))} disabled={entrypointFilesLoading || lockRevision} searchPlaceholder={t("search")} /></FormField>}
        {form.varsSchemaKind === "inline" && <FormField label={t("playbooks.parameters.schema", { defaultValue: "Parameter declarations (JSON Schema)" })} className="md:col-span-2" htmlFor={`${fieldId}-vars-schema`}><Textarea id={`${fieldId}-vars-schema`} className="min-h-32 font-mono text-sm" value={form.varsSchema} disabled={incompleteParameters} onChange={(event) => set("varsSchema", event.target.value)} /><JobFieldError code={fieldError("varsSchema")} /></FormField>}
        {!schemaValid && <p role="alert" className="text-sm text-destructive md:col-span-2">{t("playbooks.parameters.schemaInvalid", { defaultValue: "Select a valid JSON Schema from this revision, or fix the inline declaration." })}</p>}
        {schemaValid && showParameters && <div className="md:col-span-2"><ParametersEditor key={form.varsSchemaKind + form.varsSchemaPath} schema={schema} value={form.extraVars} onChange={(value) => set("extraVars", value)} onValidityChange={setParametersValid} onIncompleteChange={setIncomplete} requireAll={false} disabled={submitting} /></div>}
        <SecretReferencesField
          value={form.secretReferences}
          onChange={(secretReferences) => set("secretReferences", secretReferences)}
          secrets={secrets}
          secretsLoading={secretsLoading}
          secretsError={secretsError}
          error={fieldError("secretReferences")}
          disabled={submitting}
        />
        {form.inventoryMode === "managed" && <FormField label={t("playbooks.page.fields.targetSet")} htmlFor={`${fieldId}-target-set`}>
          <TargetSetPicker
            id={`${fieldId}-target-set`}
            targetSets={targetSets}
            value={form.targetSetId}
            onValueChange={(targetSetId) => onFormChange((prev) => ({ ...prev, targetSetId }))}
            preview={targetSetPreview}
            focusOnReturn={focusTargetSet}
            incompleteParameters={incompleteParameters}
            disabled={submitting}
            placeholder={t(
              targetSets.length === 0
                ? "playbooks.page.placeholders.noTargetSets"
                : "playbooks.page.placeholders.targetSet",
            )}
            onCreate={onCreateTargetSet}
            onBrowse={onBrowseTargetSets}
          />
          <JobFieldError code={fieldError("targetSet")} />
        </FormField>}
        <FormField label={t("playbooks.page.fields.executionEnvironment")} htmlFor={`${fieldId}-exec-env`}>
          <SearchableSelect
            id={`${fieldId}-exec-env`}
            value={form.executionEnvironmentId}
            onValueChange={(executionEnvironmentId) =>
              onFormChange((prev) => ({ ...prev, executionEnvironmentId }))
            }
            disabled={submitting || executionEnvironments.length === 0}
            items={executionEnvironments.map((environment) => ({
              id: environment.id,
              label: environment.name,
              searchText: environment.image,
            }))}
            placeholder={t(
              executionEnvironments.length === 0
                ? "playbooks.page.placeholders.noExecutionEnvironments"
                : "playbooks.page.placeholders.executionEnvironment",
            )}
            searchPlaceholder={t("search")}
          />
          <JobFieldError code={fieldError("executionEnvironment")} />
        </FormField>
        <details className="md:col-span-2"><summary className="cursor-pointer text-sm font-medium">{t("playbooks.jobDraft.advanced", { defaultValue: "Advanced options" })}</summary><FormGrid className="gap-4 pt-4 md:grid-cols-2">
          <FormField label={t("playbooks.jobDraft.timeout", { defaultValue: "Timeout (seconds)" })} htmlFor={`${fieldId}-timeout`}><Input id={`${fieldId}-timeout`} inputMode="numeric" value={form.timeoutSeconds} onChange={(event) => set("timeoutSeconds", event.target.value)} /><JobFieldError code={fieldError("timeout")} /></FormField>
        </FormGrid></details>
        </FormGrid>
      </fieldset>
    </EntityEditorPage>
  );
}
