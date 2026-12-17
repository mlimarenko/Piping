import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";

import { ApiError } from "@/shared/api/client";
import { useApiMutation } from "@/shared/api/hooks";
import { notify } from "@/shared/lib/notifications";
import { usePermissions } from "@/shared/auth/permissionsContext";

import {
  createProject,
  type CreateProjectRequest,
} from "@/features/playbooks/api";
import { ProjectEditor } from "@/features/playbooks/ProjectEditor";
import { emptyProjectForm, newProjectCredential, projectCreateSource, validProjectCreateForm, type ProjectForm } from "@/features/playbooks/projectFormModel";
import { useProjectAuthOptions } from "@/features/playbooks/useProjectAuthOptions";
import { PLAYBOOK_TAB_ROUTES } from "@/features/playbooks/playbookNavigation";
import { projectSectionHref } from "@/features/playbooks/projectRoutes";
import { PLAYBOOK_RETURN_PARAM, playbookReturnHref, usePlaybookReturnBack, withPlaybookReturn } from "./playbookDetailRoutes";
import { PROJECT_NEW_SOURCE_PARAM } from "./playbookEditorRoutes";
import { isPlaybookDocument, isPlaybookFilePath } from "./projectFilesModel";

const FIRST_FILE_PATH = "site.yml";

/**
 * Routed create page for a playbook project. Replaces the in-memory full-page
 * swap with a deep-linkable URL.
 */
export default function ProjectEditorPage() {
  const [params] = useSearchParams();
  const source = params.get(PROJECT_NEW_SOURCE_PARAM);
  const sourceMode = source === "git" || source === "editable" ? source : undefined;
  const returnHref = playbookReturnHref(params.get(PLAYBOOK_RETURN_PARAM), PLAYBOOK_TAB_ROUTES.projects);
  return <ProjectCreate key={sourceMode ?? "project"} sourceMode={sourceMode} returnHref={returnHref} />;
}

function ProjectCreate({ sourceMode, returnHref }: Readonly<{ sourceMode?: "git" | "editable"; returnHref: string }>) {
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { t } = useTranslation();
  const { can } = usePermissions();
  const writePlaybook = sourceMode === "editable";
  const authOptions = useProjectAuthOptions(!writePlaybook);
  const canCreate = can("CREATE", "PLAYBOOK_PROJECT") && (!writePlaybook || can("CREATE", "PLAYBOOK_PROJECT_REVISION"));

  const baseline: ProjectForm = { ...emptyProjectForm(), sourceKind: sourceMode ?? "editable" };
  const [form, setForm] = useState(baseline);
  const [path, setPath] = useState(FIRST_FILE_PATH);
  const [text, setText] = useState("");
  const [error, setError] = useState<"path" | "text" | null>(null);

  const back = usePlaybookReturnBack(returnHref);

  const clearCredentialValue = () => setForm((current) => current.newCredentialValue ? { ...current, newCredentialValue: "" } : current);

  const createMutation = useApiMutation({
    retry: false,
    mutationFn: (body: CreateProjectRequest) => createProject(body),
    onSuccess: (project) => {
      clearCredentialValue();
      void queryClient.invalidateQueries({ queryKey: ["playbooks", "projects"] });
      const href = projectSectionHref(project.id, project.source.kind === "git" ? "source" : "files");
      void navigate(returnHref === PLAYBOOK_TAB_ROUTES.projects ? href : withPlaybookReturn(href, returnHref));
    },
    onError: () => {
      clearCredentialValue();
      if (!writePlaybook) notify("error", t("playbooks.page.projects.workspace.createFailed"));
    },
  });

  const submit = () => {
    if (!canCreate || createMutation.isPending) return;
    if (!validProjectCreateForm(form)) {
      notify("error", t("playbooks.page.errors.projectRequired"));
      return;
    }
    const entryPath = path.trim();
    createMutation.reset();
    if (writePlaybook && !isPlaybookFilePath(entryPath)) { setError("path"); return; }
    if (writePlaybook && !isPlaybookDocument(text)) { setError("text"); return; }
    setError(null);
    const newCredential = newProjectCredential(form);
    createMutation.mutate({
      name: form.name.trim(),
      description: form.description.trim() || null,
      source: projectCreateSource(form),
      ...(newCredential && { new_credential: newCredential }),
      ...(writePlaybook && { initial_entries: [{ path: entryPath, content: {
        kind: "file", bytes: Array.from(new TextEncoder().encode(text)), executable: false,
      } }] }),
    });
  };

  const saveStatus = createMutation.error instanceof ApiError ? createMutation.error.status : null;
  const saveError = !writePlaybook ? undefined : !canCreate ? t("playbooks.author.createForbidden")
    : createMutation.isError ? t(saveStatus === 403 ? "playbooks.author.saveForbidden"
      : saveStatus === 409 ? "playbooks.author.nameConflict" : "playbooks.author.saveFailed") : undefined;
  return (
    <ProjectEditor
      form={form}
      onFormChange={setForm}
      onBack={back}
      onSubmit={submit}
      submitting={createMutation.isPending}
      canCreate={canCreate}
      authOptions={authOptions}
      sourceMode={sourceMode}
      firstFile={writePlaybook ? {
        path, text, error,
        onPathChange: value => { setPath(value); if (error === "path") setError(null); },
        onTextChange: value => { setText(value); if (error === "text") setError(null); },
      } : undefined}
      saveError={saveError}
      dirty={JSON.stringify(form) !== JSON.stringify(baseline) || (writePlaybook && (path !== FIRST_FILE_PATH || text !== ""))}
    />
  );
}
