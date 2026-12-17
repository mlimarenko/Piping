import { describe, expect, it } from "vitest";
import { emptyProjectForm, newProjectCredential, projectCreateSource, projectSettingsApplied, projectSource, projectUpdateSource, validProjectCreateForm, validProjectForm } from "./projectFormModel";

describe("project source form", () => {
  it("builds editable and authenticated Git requests and validates references", () => {
    const form = { ...emptyProjectForm(), name: "Ops" };
    expect(projectSource(form)).toEqual({ kind: "editable" });
    const git = { ...form, sourceKind: "git" as const, url: "https://git.example/x", reference: "main", authKind: "https_basic" as const, username: "alice", secretId: "11111111-1111-1111-1111-111111111111" };
    expect(validProjectForm(git)).toBe(true);
    expect(projectSource(git)).toEqual({ kind: "git", url: git.url, reference: "main", auth: { kind: "https_basic", username: "alice", secret_id: git.secretId } });
    expect(validProjectForm({ ...git, secretId: "bad" })).toBe(false);
    expect(projectSource({ ...git, authKind: "https_bearer" })).toEqual({ kind: "git", url: git.url, reference: "main", auth: { kind: "https_bearer", secret_id: git.secretId } });
    expect(projectSource({ ...git, authKind: "ssh_record", sshRecordId: git.secretId })).toEqual({ kind: "git", url: git.url, reference: "main", auth: { kind: "ssh_record", ssh_record_id: git.secretId } });
  });

  it("builds create-time HTTPS credentials as anonymous source plus write-only payload", () => {
    const git = { ...emptyProjectForm(), name: "Ops", sourceKind: "git" as const, url: "https://git.example/x", reference: "main", authKind: "https_bearer" as const, secretId: "", newCredentialValue: "read-only-token" };
    expect(validProjectCreateForm(git)).toBe(true);
    expect(validProjectForm({ ...git, newCredentialValue: "" })).toBe(false);
    expect(projectCreateSource(git)).toEqual({ kind: "git", url: git.url, reference: "main", auth: { kind: "anonymous" } });
    expect(newProjectCredential(git)).toEqual({ value: "read-only-token" });

    const basic = { ...git, authKind: "https_basic" as const, username: "alice", newCredentialValue: "read-only-password" };
    expect(validProjectCreateForm(basic)).toBe(true);
    expect(validProjectCreateForm({ ...basic, username: "" })).toBe(false);
    expect(newProjectCredential(basic)).toEqual({ username: "alice", value: "read-only-password" });
    expect(validProjectCreateForm({ ...git, newCredentialValue: "   " })).toBe(false);
    expect(newProjectCredential({ ...git, newCredentialValue: "" })).toBeUndefined();
  });

  it("keeps a stored credential on edit and sends a replacement as anonymous", () => {
    const stored = { ...emptyProjectForm(), name: "Ops", sourceKind: "git" as const, url: "https://git.example/x", reference: "main", authKind: "https_bearer" as const, secretId: "11111111-1111-1111-1111-111111111111" };
    expect(validProjectForm(stored)).toBe(true);
    expect(projectUpdateSource(stored)).toEqual({ kind: "git", url: stored.url, reference: "main", auth: { kind: "https_bearer", secret_id: stored.secretId } });
    const rotated = { ...stored, newCredentialValue: "rotated-token" };
    expect(validProjectForm(rotated)).toBe(true);
    expect(projectUpdateSource(rotated)).toEqual({ kind: "git", url: rotated.url, reference: "main", auth: { kind: "anonymous" } });
    expect(newProjectCredential(rotated)).toEqual({ value: "rotated-token" });
    expect(projectSettingsApplied(rotated, {
      id: "p", name: "Ops", description: null, current_revision_id: null, created_by: null, created_at: "", updated_at: "",
      source: { kind: "git", url: rotated.url, reference: "main", auth: { kind: "https_bearer", secret_id: "22222222-2222-4222-8222-222222222222" } },
    } as never)).toBe(true);
  });
});
