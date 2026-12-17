import { useId } from "react";
import { useTranslation } from "react-i18next";
import EntityEditorPage from "@/shared/ui-shared/EntityEditorPage";
import { Input } from "@/shared/ui-primitives/input";
import FormSelect from "@/shared/ui-shared/FormSelect";
import FormField, { FormFieldControl } from "@/shared/ui-shared/FormField";
import FormGrid from "@/shared/ui-shared/FormGrid";
import CodeEditor from "@/shared/ui-shared/CodeEditor";
import { ProjectAuthFields } from "./ProjectAuthFields";
import type { ProjectAuthOptions } from "./useProjectAuthOptions";
import { validProjectCreateForm, type ProjectForm } from "./projectFormModel";

export function ProjectEditor({ form, onFormChange: changeDraft, onBack, onSubmit, submitting, dirty = false, canCreate = true, authOptions, sourceMode, firstFile, saveError }: Readonly<{
  form: ProjectForm;
  onFormChange: React.Dispatch<React.SetStateAction<ProjectForm>>;
  onBack: () => void;
  onSubmit: () => void;
  submitting: boolean;
  dirty?: boolean;
  canCreate?: boolean;
  authOptions: ProjectAuthOptions;
  sourceMode?: "git" | "editable";
  firstFile?: Readonly<{
    path: string;
    text: string;
    error: "path" | "text" | null;
    onPathChange: (path: string) => void;
    onTextChange: (text: string) => void;
  }>;
  saveError?: string;
}>) {
  const { t } = useTranslation();
  const fieldId = useId();
  const onFormChange: typeof changeDraft = (next) => { if (!submitting) changeDraft(next); };
  const back = () => { if (!submitting) onBack(); };
  const title = firstFile ? "playbooks.author.title"
    : sourceMode === "git" ? "playbooks.gitSource.connect" : "playbooks.page.dialogs.project.title";
  const description = firstFile ? "playbooks.author.hint"
    : sourceMode === "git" ? "playbooks.gitSource.connectHint" : "playbooks.page.dialogs.project.description";
  return <EntityEditorPage scope="routed"
    title={t(title)} description={t(description)}
    onBack={back} backLabel={t("back")} onSave={onSubmit} saveLabel={t(firstFile ? "save" : sourceMode === "git" ? "playbooks.gitSource.saveAndContinue" : "create")}
     saving={submitting} saveDisabled={!canCreate || !validProjectCreateForm(form)} onCancel={back} cancelLabel={t("cancel")} dirty={dirty}
     className={firstFile ? undefined : "max-w-3xl"}>
    {saveError && <p role="alert" className="text-sm text-destructive">{saveError}</p>}
    <fieldset disabled={submitting || Boolean(firstFile && !canCreate)} inert={submitting || Boolean(firstFile && !canCreate)} className="min-w-0">
      <FormGrid className="min-w-0 gap-4 md:grid-cols-2">
      <FormField label={t("name")} htmlFor={`${fieldId}-name`}><Input id={`${fieldId}-name`} value={form.name} onChange={(e) => onFormChange((p) => ({ ...p, name: e.target.value }))} /></FormField>
      {!sourceMode && <FormSelect value={form.sourceKind} onValueChange={(value) => onFormChange((p) => ({ ...p, sourceKind: value }))} label={t("playbooks.page.projects.scmTypeLabel")} options={[{ value: "editable", label: t("playbooks.page.projects.scmType.manual") }, { value: "git", label: "Git" }]} />}
      {firstFile && <>
        <FormField label={t("playbooks.author.entrypoint")} htmlFor={`${fieldId}-entrypoint`}
          error={firstFile.error === "path" ? t("playbooks.author.pathInvalid") : undefined}>
          <FormFieldControl><Input id={`${fieldId}-entrypoint`} value={firstFile.path} onChange={event => firstFile.onPathChange(event.target.value)} /></FormFieldControl>
        </FormField>
        <FormField group label={t("playbooks.author.text")} className="md:col-span-2"
          error={firstFile.error === "text" ? t("playbooks.author.textInvalid") : undefined}>
          <FormFieldControl><CodeEditor documentId={fieldId} language="yaml" value={firstFile.text} onChange={firstFile.onTextChange}
            readOnly={submitting || !canCreate} aria-label={t("playbooks.author.text")} /></FormFieldControl>
        </FormField>
      </>}
       {form.sourceKind === "git" && <>
        <FormField label={t("playbooks.page.projects.scmUrl")} className="md:col-span-2" htmlFor={`${fieldId}-scm-url`}><Input id={`${fieldId}-scm-url`} value={form.url} onChange={(e) => onFormChange((p) => ({ ...p, url: e.target.value }))} /></FormField>
        <FormField label={t("playbooks.page.projects.ref")} htmlFor={`${fieldId}-ref`}><Input id={`${fieldId}-ref`} value={form.reference} onChange={(e) => onFormChange((p) => ({ ...p, reference: e.target.value }))} /></FormField>
         <ProjectAuthFields form={form} onChange={onFormChange} options={authOptions} disabled={submitting} credentialMode="create" />
       </>}
       <details className="min-w-0 md:col-span-2">
         <summary className="min-h-11 cursor-pointer py-3 text-sm text-muted-foreground focus-visible:outline-2 focus-visible:outline-ring">{t("playbooks.author.optionalDescription")}</summary>
         <FormField label={t("playbooks.page.fields.description")} htmlFor={`${fieldId}-description`}>
           <Input id={`${fieldId}-description`} value={form.description} onChange={event => onFormChange(draft => ({ ...draft, description: event.target.value }))} />
         </FormField>
       </details>
      </FormGrid>
    </fieldset>
  </EntityEditorPage>;
}
