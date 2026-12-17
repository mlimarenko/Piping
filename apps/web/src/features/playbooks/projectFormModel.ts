import type { components } from "@/shared/api/schema.gen";

export type ProjectForm = {
  name: string;
  description: string;
  /** `system` is the product-owned built-in catalog project: read-only here. */
  sourceKind: "editable" | "git" | "system";
  url: string;
  reference: string;
  authKind: "anonymous" | "https_basic" | "https_bearer" | "ssh_record";
  username: string;
  secretId: string;
  sshRecordId: string;
  /** Write-only token for a create-time HTTPS credential. Never loaded from a project. */
  newCredentialValue: string;
};

export const emptyProjectForm = (): ProjectForm => ({ name: "", description: "", sourceKind: "editable", url: "", reference: "HEAD", authKind: "anonymous", username: "", secretId: "", sshRecordId: "", newCredentialValue: "" });

export function projectFormFromProject(project: components["schemas"]["Project"]): ProjectForm {
  const source = project.source;
  return { ...emptyProjectForm(), name: project.name, description: project.description ?? "", sourceKind: source.kind, ...(source.kind === "git" ? { url: source.url, reference: source.reference, authKind: source.auth.kind, username: source.auth.kind === "https_basic" ? source.auth.username : "", secretId: source.auth.kind === "https_basic" || source.auth.kind === "https_bearer" ? source.auth.secret_id : "", sshRecordId: source.auth.kind === "ssh_record" ? source.auth.ssh_record_id : "" } : {}) };
}

export function projectSource(form: ProjectForm): components["schemas"]["ProjectSource"] {
  if (form.sourceKind === "system") {
    // The built-in catalog project is read-only; producing a Git source here
    // would silently turn it into a user project.
    throw new Error("The built-in catalog project is read-only");
  }
  if (form.sourceKind === "editable") return { kind: "editable" };
  const auth: components["schemas"]["ProjectAuth"] = form.authKind === "https_basic"
    ? { kind: "https_basic", username: form.username.trim(), secret_id: form.secretId.trim() }
    : form.authKind === "https_bearer" ? { kind: "https_bearer", secret_id: form.secretId.trim() }
      : form.authKind === "ssh_record" ? { kind: "ssh_record", ssh_record_id: form.sshRecordId.trim() } : { kind: "anonymous" };
  return { kind: "git", url: form.url.trim(), reference: form.reference.trim(), auth };
}

/** Create-time Git source: HTTPS credentials are supplied separately as a
 * write-only `new_credential`, so the source carries anonymous auth. */
export function projectCreateSource(form: ProjectForm): components["schemas"]["ProjectSource"] {
  if (form.sourceKind === "git" && (form.authKind === "https_basic" || form.authKind === "https_bearer")) {
    return { kind: "git", url: form.url.trim(), reference: form.reference.trim(), auth: { kind: "anonymous" } };
  }
  return projectSource(form);
}

/** Edit-time Git source: a supplied token becomes a write-only replacement,
 * otherwise the stored credential reference is retained. */
export function projectUpdateSource(form: ProjectForm): components["schemas"]["ProjectSource"] {
  if (form.sourceKind === "git" && (form.authKind === "https_basic" || form.authKind === "https_bearer") && form.newCredentialValue.trim()) {
    return { kind: "git", url: form.url.trim(), reference: form.reference.trim(), auth: { kind: "anonymous" } };
  }
  return projectSource(form);
}

/** Write-only credential payload for a create-time HTTPS source. */
export function newProjectCredential(form: ProjectForm): components["schemas"]["CreateProjectRequest"]["new_credential"] {
  if (form.sourceKind !== "git" || !form.newCredentialValue.trim()) return undefined;
  if (form.authKind === "https_basic") return { username: form.username.trim(), value: form.newCredentialValue };
  if (form.authKind === "https_bearer") return { value: form.newCredentialValue };
  return undefined;
}

/** The bundled catalog project: its source, files and jobs are product-owned. */
export function projectIsSystemReadOnly(project: components["schemas"]["Project"]): boolean {
  return project.source.kind === "system";
}

export function projectSettingsApplied(submitted: ProjectForm, project: components["schemas"]["Project"]): boolean {
  const returned = projectFormFromProject(project);
  if (project.name !== submitted.name.trim() || (project.description ?? "").trim() !== submitted.description.trim()) return false;
  if (submitted.sourceKind !== returned.sourceKind) return false;
  if (submitted.sourceKind !== "git") return true;
  if (returned.url !== submitted.url.trim() || returned.reference !== submitted.reference.trim()) return false;
  if (submitted.newCredentialValue.trim()) {
    if (returned.authKind !== submitted.authKind) return false;
    return submitted.authKind !== "https_basic" || returned.username === submitted.username.trim();
  }
  return JSON.stringify(projectSource(returned)) === JSON.stringify(projectSource(submitted));
}

export function validProjectForm(form: ProjectForm): boolean {
  if (!form.name.trim()) return false;
  if (form.sourceKind === "editable") return true;
  if (!form.url.trim() || !form.reference.trim()) return false;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const hasNewCredential = !!form.newCredentialValue.trim();
  if (form.authKind === "https_basic") return !!form.username.trim() && (hasNewCredential || uuid.test(form.secretId.trim()));
  if (form.authKind === "https_bearer") return hasNewCredential || uuid.test(form.secretId.trim());
  if (form.authKind === "ssh_record") return uuid.test(form.sshRecordId.trim());
  return true;
}

/** Create-time validation: HTTPS methods accept a write-only token, not a secret id. */
export function validProjectCreateForm(form: ProjectForm): boolean {
  if (!form.name.trim()) return false;
  if (form.sourceKind === "editable") return true;
  if (!form.url.trim() || !form.reference.trim()) return false;
  const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  if (form.authKind === "https_basic") return !!form.username.trim() && !!form.newCredentialValue.trim();
  if (form.authKind === "https_bearer") return !!form.newCredentialValue.trim();
  if (form.authKind === "ssh_record") return uuid.test(form.sshRecordId.trim());
  return true;
}
