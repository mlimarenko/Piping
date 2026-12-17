import { fireEvent, screen, waitFor } from "@testing-library/react";
import { render } from "@/test/pageChrome";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { AllPermissions } from "@/test/permissions";
import "@/shared/i18n";
import JobTemplateEditorPage from "./JobTemplateEditorPage";

const api = vi.hoisted(() => ({ projects: vi.fn().mockResolvedValue({ items: [] }), builtin: vi.fn().mockResolvedValue({ available: false, template_id: null, slug: "system-auto-update-inventory" }), list: vi.fn(), get: vi.fn(), update: vi.fn(), create: vi.fn(), revision: vi.fn().mockResolvedValue({ entries: [] }) }));
vi.mock("./api", () => ({ listProjects: api.projects, listPlaybookTargetSets: api.list, listExecutionEnvironments: api.list, getJobTemplate: api.get, updateJobTemplate: api.update, createJobTemplate: api.create, getProjectRevision: api.revision,
  getBuiltinInventoryJob: api.builtin,
  previewPlaybookTargetSet: vi.fn().mockResolvedValue({ items: [], total: 1, limit: 50, truncated: false, connection_readiness: { checked_hosts: 1, ready_hosts: 1, unprepared_hosts: 0, denied_hosts: 0, failed_hosts: 0, complete: true } }),
}));
vi.mock("@/features/automation-secrets/api", () => ({ AUTOMATION_SECRETS_QUERY_KEY: ["automation-secrets"], listAutomationSecrets: vi.fn().mockResolvedValue([]) }));
vi.mock("@/features/connections/connection-config/api", () => ({ listRecords: vi.fn().mockResolvedValue([]) }));
const secretId = ["11111111","1111","4111","8111","111111111111"].join("-");
const job = { id: "job", enabled: true, name: "Saved job", project_id: "project", workdir: ".", playbook_paths: ["site.yml"], revision: { kind: "current" }, inventory: { kind: "managed", target_set_id: "targets" }, execution_environment_id: "environment", options: { argv: [], extra_vars: {}, env: {}, secret_refs: { DB_PASSWORD: secretId }, timeout_seconds: 60 } };

function mount(path = "/playbooks/jobs/job/edit") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(<QueryClientProvider client={client}><AllPermissions><MemoryRouter initialEntries={[path]}><Routes><Route path="/playbooks/jobs/:jobId/edit" element={<JobTemplateEditorPage />} /><Route path="*" element={<p>Returned</p>} /></Routes></MemoryRouter></AllPermissions></QueryClientProvider>);
}

describe("job editor persistence", () => {
  it("guards an incomplete parameter field before browsing target sets or closing the job", async () => {
    api.list.mockResolvedValue({ items: [] });
    api.get.mockResolvedValue({ ...job, vars_schema: { kind: "inline", schema: {
      type: "object", properties: { settings: { type: "object", title: "Settings" } },
    } } });
    mount();
    const input = await screen.findByRole("textbox", { name: "Settings" });
    fireEvent.change(input, { target: { value: '{"limit":' } });
    expect(screen.getByRole("button", { name: "Target sets" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "New target set" })).toBeDisabled();
    expect(screen.getByText(/fix the parameters first/i)).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(await screen.findByRole("alertdialog")).toBeVisible();
    expect(input).toHaveValue('{"limit":');
  });
  it("keeps the draft and secret references after a failed update", async () => {
    api.list.mockResolvedValue({ items: [] }); api.get.mockResolvedValue(job); api.update.mockRejectedValue(new Error("Save denied"));
    mount();
    const name = await screen.findByRole("textbox", { name: /^name$/i });
    fireEvent.change(name, { target: { value: "Edited job" } });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not save the job/i);
    expect(screen.queryByText("Save denied")).not.toBeInTheDocument();
    expect(name).toHaveValue("Edited job");
    expect(api.update).toHaveBeenCalledWith("job", expect.objectContaining({ name: "Edited job", options: expect.objectContaining({ secret_refs: { DB_PASSWORD: secretId } }) }));
  });
  it("navigates only after the update returns a job", async () => {
    api.list.mockResolvedValue({ items: [] }); api.get.mockResolvedValue(job); api.update.mockReset().mockResolvedValue(job);
    mount();
    await screen.findByRole("textbox", { name: /^name$/i });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    expect(await screen.findByText("Returned")).toBeInTheDocument();
    expect(api.update).toHaveBeenCalledOnce();
  });
  it("keeps an existing fixed pin stable and selects the current revision by name", async () => {
    api.projects.mockResolvedValue({ items: [{ id: "project", name: "Editable project", source: { kind: "editable" }, current_revision_id: "current-rev", created_at: "", updated_at: "" }] });
    api.list.mockResolvedValue({ items: [] });
    api.get.mockResolvedValue({ ...job, revision: { kind: "fixed", revision_id: "pinned-rev" } });
    api.revision.mockResolvedValue({ project_id: "project", revision_id: "pinned-rev", source_commit_oid: null, entries: [] });
    api.update.mockReset().mockResolvedValue({ ...job, revision: { kind: "fixed", revision_id: "current-rev" } });
    mount();
    const revision = await screen.findByRole("combobox", { name: /^revision$/i });
    await waitFor(() => expect(revision).toHaveTextContent(/pinned revision/i));
    expect(revision).not.toHaveTextContent("pinned-rev");
    await waitFor(() => expect(api.revision).toHaveBeenCalledWith("project", "pinned-rev"));
    fireEvent.click(revision);
    fireEvent.click(await screen.findByRole("option", { name: /current revision/i }));
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith("job", expect.objectContaining({ revision: { kind: "fixed", revision_id: "current-rev" } })));
  });
  it("shows an unavailable pinned revision instead of its raw id", async () => {
    api.projects.mockResolvedValue({ items: [{ id: "project", name: "Editable project", source: { kind: "editable" }, current_revision_id: "current-rev", created_at: "", updated_at: "" }] });
    api.list.mockResolvedValue({ items: [] });
    api.get.mockResolvedValue({ ...job, revision: { kind: "fixed", revision_id: "missing-rev" } });
    api.revision.mockRejectedValue(new Error("Revision not found"));
    mount();
    const revision = await screen.findByRole("combobox", { name: /^revision$/i });
    await waitFor(() => expect(revision).toHaveTextContent(/revision unavailable/i));
    expect(revision).not.toHaveTextContent("missing-rev");
    expect(await screen.findByText(/could not verify the selected revision/i)).toBeVisible();
  });
  it("selects a named SSH record for native inventory and persists its exact id", async () => {
    const { listRecords } = await import("@/features/connections/connection-config/api");
    const recordId = "11111111-1111-4111-8111-111111111111";
    vi.mocked(listRecords).mockResolvedValue([{ id: recordId, name: "Bastion", protocol: "ssh" }] as never);
    api.projects.mockResolvedValue({ items: [{ id: "project", name: "Editable project", source: { kind: "editable" }, current_revision_id: "current-rev", created_at: "", updated_at: "" }] });
    api.list.mockResolvedValue({ items: [] });
    api.get.mockResolvedValue({ ...job, revision: { kind: "current" }, inventory: { kind: "native", sources: ["inventory.ini"], ssh_record_id: "22222222-2222-4222-8222-222222222222" } });
    api.revision.mockResolvedValue({ project_id: "project", revision_id: "current-rev", source_commit_oid: null, entries: [{ path: "inventory.ini", content: { kind: "file", bytes: [45], executable: false } }] });
    api.update.mockReset().mockResolvedValue(job);
    mount();
    expect(await screen.findByRole("combobox", { name: /inventory files/i })).toBeInTheDocument();
    expect(screen.queryByLabelText(/inventory sources \(json array\)/i)).not.toBeInTheDocument();
    expect(screen.getByText("inventory.ini")).toBeInTheDocument();
    const ssh = await screen.findByRole("combobox", { name: /^ssh record/i });
    await waitFor(() => expect(ssh).toBeEnabled());
    expect(ssh).toHaveTextContent(/ssh record unavailable/i);
    expect(ssh).not.toHaveTextContent("22222222-2222-4222-8222-222222222222");
    fireEvent.click(ssh);
    fireEvent.click(await screen.findByRole("option", { name: /^bastion$/i }));
    expect(ssh).toHaveTextContent("Bastion");
    expect(ssh).not.toHaveTextContent("11111111-1111-4111-8111-111111111111");
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith("job", expect.objectContaining({ inventory: { kind: "native", sources: ["inventory.ini"], ssh_record_id: recordId } })));
  });
  it("selects native inventory files from the verified revision and persists their order", async () => {
    api.projects.mockResolvedValue({ items: [{ id: "project", name: "Editable project", source: { kind: "editable" }, current_revision_id: "current-rev", created_at: "", updated_at: "" }] });
    api.list.mockResolvedValue({ items: [] });
    api.get.mockResolvedValue({ ...job, revision: { kind: "current" }, inventory: { kind: "native", sources: [], ssh_record_id: null } });
    api.revision.mockResolvedValue({ project_id: "project", revision_id: "current-rev", source_commit_oid: null, entries: [
      { path: "hosts.ini", content: { kind: "file", bytes: [45], executable: false } },
      { path: "group_vars/all.yml", content: { kind: "file", bytes: [45], executable: false } },
    ] });
    api.update.mockReset().mockResolvedValue(job);
    mount();
    await screen.findByRole("textbox", { name: /^name$/i });
    await waitFor(() => expect(api.revision).toHaveBeenCalled());
    const inventory = screen.getByRole("combobox", { name: /inventory files/i });
    await waitFor(() => expect(inventory).toBeEnabled());
    fireEvent.click(inventory);
    fireEvent.click(await screen.findByRole("option", { name: "hosts.ini" }));
    expect(screen.getByText("hosts.ini")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith("job", expect.objectContaining({ inventory: { kind: "native", sources: ["hosts.ini"], ssh_record_id: null } })));
  });
  it("names a saved inventory file that is missing from the verified revision and refuses to save it silently", async () => {
    api.projects.mockResolvedValue({ items: [{ id: "project", name: "Editable project", source: { kind: "editable" }, current_revision_id: "current-rev", created_at: "", updated_at: "" }] });
    api.list.mockResolvedValue({ items: [] });
    api.get.mockResolvedValue({ ...job, revision: { kind: "current" }, inventory: { kind: "native", sources: ["removed.ini"], ssh_record_id: null } });
    api.revision.mockResolvedValue({ project_id: "project", revision_id: "current-rev", source_commit_oid: null, entries: [
      { path: "site.yml", content: { kind: "file", bytes: [45], executable: false } },
    ] });
    mount();
    await screen.findByRole("textbox", { name: /^name$/i });
    expect(await screen.findByText(/Some selected inventory files are missing from this revision/i)).toBeInTheDocument();
    expect(screen.getByText("removed.ini")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^save$/i })).toBeDisabled();
    expect(api.update).not.toHaveBeenCalled();
  });
  it("enables an ordinary job without an unrelated builtin catalog read", async () => {
    api.projects.mockResolvedValue({ items: [{ id: "project", name: "Editable project", source: { kind: "editable" }, created_at: "", updated_at: "" }] });
    api.list.mockResolvedValue({ items: [] });
    api.get.mockResolvedValue({ ...job, enabled: false });
    api.update.mockReset().mockResolvedValue({ ...job, enabled: true });
    api.builtin.mockReset().mockRejectedValue(new Error("Unrelated catalog read denied"));
    mount();
    const enabled = await screen.findByRole("switch", { name: "Enabled" });
    expect(enabled).toBeEnabled();
    expect(enabled).not.toBeChecked();
    fireEvent.click(enabled);
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith("job", expect.objectContaining({ enabled: true })));
    expect(api.builtin).not.toHaveBeenCalled();
  });
});
