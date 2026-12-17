import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { render } from "@/test/pageChrome";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/shared/i18n";
import { AllPermissions } from "@/test/permissions";
import { PermissionsContext } from "@/shared/auth/permissionsContext";
import { ApiError } from "@/shared/api/client";
import type * as ApiClientModule from "@/shared/api/client";
import ProjectFilesPage from "./ProjectFilesPage";

const api = vi.hoisted(() => ({ getProject: vi.fn(), getProjectRevision: vi.fn(), getProjectSourceAuthority: vi.fn(), changeProjectRevision: vi.fn(), listExecutionEnvironments: vi.fn(), getDefaultExecutionEnvironment: vi.fn(), syncProject: vi.fn(), forkProject: vi.fn(), updateProject: vi.fn() }));
const demo = vi.hoisted(() => ({ active: false }));
const getSiteRunnerChoices = vi.hoisted(() => vi.fn());
vi.mock("@/demo/env", () => ({ get IS_DEMO() { return demo.active; } }));
vi.mock("./api", () => api);
vi.mock("@/shared/api/client", async (importOriginal) => {
  const original = await importOriginal<typeof ApiClientModule>();
  return { ...original, apiClient: { ...original.apiClient, GET: getSiteRunnerChoices } };
});
vi.mock("@/features/automation-secrets/api", () => ({ AUTOMATION_SECRETS_QUERY_KEY: ["automation-secrets"], listAutomationSecrets: vi.fn().mockResolvedValue([]) }));
vi.mock("@/features/connections/connection-config/api", () => ({ listRecords: vi.fn().mockResolvedValue([]) }));
vi.mock("@/shared/ui-shared/CodeEditor", () => ({ default: ({ value, onChange, readOnly, documentId }: { value: string; onChange: (value: string) => void; readOnly: boolean; documentId: string }) => <textarea aria-label="Content" data-document-id={documentId} value={value} readOnly={readOnly} onChange={(e) => onChange(e.target.value)} /> }));
vi.mock("@/shared/ui-shared/FormSelect", () => ({ default: ({ label, value, onValueChange, options }: { label: string; value: string; onValueChange: (value: string) => void; options: { value: string; label: string }[] }) => <label>{label}<select value={value} onChange={(e) => onValueChange(e.target.value)}><option value="">Choose</option>{options.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}</select></label> }));
const project = { id: "p", name: "Ops", source: { kind: "editable" as const }, current_revision_id: "r1", created_at: "", updated_at: "" };
const oldCommit = "a".repeat(40);
const newCommit = "b".repeat(40);
const shortOldCommit = oldCommit.slice(0, 8);
const shortNewCommit = newCommit.slice(0, 8);
const revision = { project_id: "p", revision_id: "r1", source_commit_oid: oldCommit, created_at: "2026-12-10T12:00:00Z", tree_sha256: "hash", entries: [{ path: "site.yml", content: { kind: "file" as const, bytes: [65], executable: true } }] };
const fetched = { ...revision, revision_id: "r2", source_commit_oid: newCommit, created_at: "2026-12-11T12:00:00Z" };

function renderPage(path = "files", deny: string[] = []) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const content = <MemoryRouter initialEntries={[`/playbooks/projects/p/${path}`]}><Routes><Route path="/playbooks/projects/:projectId/*" element={<ProjectFilesPage />} /></Routes></MemoryRouter>;
  render(<QueryClientProvider client={client}>{deny.length ? <PermissionsContext.Provider value={{ roles: [], userId: null, scopeKey: "test-fixture", isAdmin: false, can: (action, resource) => !deny.includes(`${action}:${resource}`), canAny: () => false, hasRole: () => false }}>{content}</PermissionsContext.Provider> : <AllPermissions>{content}</AllPermissions>}</QueryClientProvider>);
  return client;
}

/** Opens one tree row's action menu the way the keyboard does. */
async function openFileActions(path: string) {
  const trigger = screen.getByRole("button", { name: `Actions for ${path}` });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  await screen.findByRole("menu");
}

describe("persisted project revisions", () => {
  beforeEach(() => { vi.restoreAllMocks(); vi.resetAllMocks(); demo.active = false; api.getProject.mockResolvedValue(project); api.getProjectRevision.mockResolvedValue(revision); api.getProjectSourceAuthority.mockResolvedValue({ credential_provisioned: false }); api.listExecutionEnvironments.mockResolvedValue({ items: [] }); api.getDefaultExecutionEnvironment.mockResolvedValue({ id: "env", name: "Runner", enabled: true }); getSiteRunnerChoices.mockResolvedValue({ data: { items: [] } }); });
  it("retains a later document change while a revision save is in flight", async () => {
    let finish!: (value: unknown) => void;
    api.changeProjectRevision.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderPage();
    const editor = await screen.findByRole("textbox", { name: "Content" });
    const identity = editor.getAttribute("data-document-id");
    fireEvent.change(editor, { target: { value: "B" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.changeProjectRevision).toHaveBeenCalledTimes(1));
    fireEvent.change(editor, { target: { value: "C" } });
    act(() => { finish({ ...revision, revision_id: "r2", entries: [{ path: "site.yml", content: { kind: "file", bytes: [66], executable: true } }] }); });
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("C");
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveAttribute("data-document-id", identity);
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
  });
  it("saves against the captured revision and adopts the returned baseline", async () => {
    api.changeProjectRevision.mockResolvedValue({ ...revision, revision_id: "r2", entries: [{ path: "site.yml", content: { kind: "file", bytes: [66], executable: true } }] });
    renderPage();
    fireEvent.change(await screen.findByRole("textbox", { name: "Content" }), { target: { value: "B" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.changeProjectRevision).toHaveBeenCalledWith("p", { base_revision_id: "r1", changes: [{ operation: "delete", path: "site.yml" }, { operation: "put", entry: { path: "site.yml", content: { kind: "file", bytes: [66], executable: true } } }] }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeDisabled());
    fireEvent.change(screen.getByRole("textbox", { name: "Content" }), { target: { value: "C" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.changeProjectRevision.mock.calls[1]?.[1].base_revision_id).toBe("r2"));
  });
  it("retains a conflicting draft until explicit discard and reload", async () => {
    api.changeProjectRevision.mockRejectedValue(new ApiError({ status: 409, message: "conflict" }));
    renderPage();
    fireEvent.change(await screen.findByRole("textbox", { name: "Content" }), { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("draft");
    api.getProject.mockResolvedValue({ ...project, current_revision_id: "r2" });
    api.getProjectRevision.mockResolvedValue({ ...revision, revision_id: "r2" });
    fireEvent.click(screen.getByRole("button", { name: "Discard and reload" }));
    fireEvent.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: "Discard and reload" }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("A"));
  });
  it("retains a draft after an ordinary save failure", async () => {
    api.changeProjectRevision.mockRejectedValue(new Error("offline"));
    renderPage();
    fireEvent.change(await screen.findByRole("textbox", { name: "Content" }), { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByText(/Could not save/)).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("draft");
  });
  it("browses a Git revision read-only and forks that exact revision", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "anonymous" } } });
    api.forkProject.mockResolvedValue({ ...project, id: "fork" });
    renderPage("source");
    fireEvent.click(await screen.findByRole("button", { name: "Create editable copy" }));
    const dialog = await screen.findByRole("dialog");
    const name = within(dialog).getByRole("textbox", { name: /Copy name/ });
    expect(name).toHaveFocus();
    expect(name).toHaveValue("");
    fireEvent.change(name, { target: { value: "Forked" } });
    fireEvent.submit(name.closest("form")!);
    await waitFor(() => expect(api.forkProject).toHaveBeenCalledWith("p", { revision_id: "r1", name: "Forked" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });
  it("cancels a fork with Escape without forking", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "anonymous" } } });
    renderPage("source");
    fireEvent.click(await screen.findByRole("button", { name: "Create editable copy" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Copy name/ }), { target: { value: "Draft name" } });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(api.forkProject).not.toHaveBeenCalled();
  });
  it("показывает у корня имя, а у вложенного файла различимый путь", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "editable" } });
    api.getProjectRevision.mockResolvedValue({ ...revision, entries: [
      revision.entries[0],
      { path: "config/site.yml", content: { kind: "file" as const, bytes: [65], executable: true } },
      { path: "other/site.yml", content: { kind: "file" as const, bytes: [65], executable: true } },
    ] });
    renderPage();
    await screen.findByRole("textbox", { name: "Content" });
    expect(screen.getByRole("button", { name: "config/site.yml" })).toHaveTextContent("site.yml");
    expect(screen.getByRole("button", { name: "other/site.yml" })).toHaveTextContent("site.yml");
    fireEvent.change(screen.getByRole("textbox", { name: "Content" }), { target: { value: "draft" } });
    fireEvent.click(screen.getByRole("button", { name: "config/site.yml" }));
    fireEvent.click(screen.getByRole("button", { name: "other/site.yml" }));
    const tabs = screen.getByRole("tablist", { name: "Open files" });
    expect(within(tabs).getByText("site.yml")).toBeInTheDocument();
    expect(within(tabs).getByText("config/site.yml")).toBeInTheDocument();
    expect(within(tabs).getByText("other/site.yml")).toBeInTheDocument();
    expect(within(tabs).getByRole("tab", { name: "other/site.yml" })).toHaveAttribute("aria-selected", "true");
    fireEvent.click(within(tabs).getByRole("button", { name: "Close other/site.yml" }));
    expect(within(tabs).getByRole("tab", { name: "config/site.yml" })).toHaveFocus();
    fireEvent.click(within(tabs).getByRole("button", { name: "Close config/site.yml" }));
    expect(within(tabs).getByRole("tab", { name: "site.yml" })).toHaveFocus();
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("draft");
    fireEvent.click(within(tabs).getByRole("button", { name: "Close site.yml" }));
    expect(screen.getByText("Select a file to open")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "site.yml" }));
    expect(screen.getByRole("textbox", { name: "Content" })).toHaveValue("draft");
  });
  it("submits a fork once while it is in flight", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "anonymous" } } });
    let finish!: (value: unknown) => void;
    api.forkProject.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    renderPage("source");
    fireEvent.click(await screen.findByRole("button", { name: "Create editable copy" }));
    const dialog = await screen.findByRole("dialog");
    const name = within(dialog).getByRole("textbox", { name: /Copy name/ });
    fireEvent.change(name, { target: { value: "Forked" } });
    fireEvent.submit(name.closest("form")!);
    await waitFor(() => expect(api.forkProject).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    const trigger = screen.getByRole("button", { name: "Create editable copy" });
    expect(trigger).toBeDisabled();
    fireEvent.click(trigger);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(api.forkProject).toHaveBeenCalledTimes(1);
    await act(async () => { finish({ ...project, id: "fork" }); await Promise.resolve(); });
  });
  it("renames the selected file through the dialog with its current path selected", async () => {
    renderPage();
    await screen.findByRole("textbox", { name: "Content" });
    await openFileActions("site.yml");
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog");
    const path = within(dialog).getByRole("textbox", { name: /New relative path/ });
    expect(path).toHaveValue("site.yml");
    expect(path).toHaveFocus();
    expect(path).toHaveProperty("selectionStart", 0);
    expect(path).toHaveProperty("selectionEnd", "site.yml".length);
    fireEvent.change(path, { target: { value: "main.yml" } });
    fireEvent.submit(path.closest("form")!);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByText("site.yml")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.changeProjectRevision).toHaveBeenCalledWith("p", {
      base_revision_id: "r1",
      changes: [
        { operation: "delete", path: "site.yml" },
        { operation: "put", entry: { path: "main.yml", content: { kind: "file", bytes: [65], executable: true } } },
      ],
    }));
  });
  it("keeps an invalid rename open with its error and draft, then cancels with Escape", async () => {
    renderPage();
    await screen.findByRole("textbox", { name: "Content" });
    await openFileActions("site.yml");
    fireEvent.click(screen.getByRole("menuitem", { name: "Rename" }));
    const dialog = await screen.findByRole("dialog");
    const path = within(dialog).getByRole("textbox", { name: /New relative path/ });
    fireEvent.change(path, { target: { value: "../escape.yml" } });
    fireEvent.submit(path.closest("form")!);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("That path is invalid or already exists.");
    expect(path).toHaveValue("../escape.yml");
    expect(path).toHaveAttribute("aria-invalid", "true");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getAllByText("site.yml").length).toBeGreaterThan(0);
    expect(api.changeProjectRevision).not.toHaveBeenCalled();
  });
  it("adds a folder through the dialog and refuses an invalid path without losing it", async () => {
    renderPage();
    await screen.findByRole("textbox", { name: "Content" });
    fireEvent.click(screen.getByRole("button", { name: "Add folder" }));
    const dialog = await screen.findByRole("dialog");
    const path = within(dialog).getByRole("textbox", { name: /Folder relative path/ });
    expect(path).toHaveValue("");
    expect(path).toHaveFocus();
    fireEvent.change(path, { target: { value: "config//nested" } });
    fireEvent.submit(path.closest("form")!);
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("That path is invalid or already exists.");
    expect(path).toHaveValue("config//nested");
    fireEvent.change(path, { target: { value: "config" } });
    fireEvent.submit(path.closest("form")!);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.getByRole("button", { name: "config" })).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
  it("cancels a folder entry with Escape without adding it", async () => {
    renderPage();
    await screen.findByRole("textbox", { name: "Content" });
    fireEvent.click(screen.getByRole("button", { name: "Add folder" }));
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByRole("textbox", { name: /Folder relative path/ }), { target: { value: "drafts" } });
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: "drafts" })).not.toBeInTheDocument();
  });
  it("syncs the installation default against the captured base and displays the returned revision", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "anonymous" } } });
    api.listExecutionEnvironments.mockResolvedValue({ items: [{ id: "env", name: "Runner", enabled: true }] });
    api.syncProject.mockResolvedValue(fetched);
    api.getProjectRevision.mockImplementation((_id, requested) => Promise.resolve(requested === fetched.revision_id ? fetched : revision));
    renderPage("source");
    expect(await screen.findByText("Runner")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Fetch revision" }));
    await waitFor(() => expect(api.syncProject).toHaveBeenCalledWith("p", { base_revision_id: "r1", execution_environment_id: "env" }));
    expect(await screen.findByText(shortNewCommit)).toBeInTheDocument();
    expect(screen.getByText(shortNewCommit)).toHaveAttribute("title", newCommit);
    expect(screen.getByRole("button", { name: "Copy full commit" })).toHaveAttribute("title", newCommit);
    expect(screen.queryByText(newCommit)).not.toBeInTheDocument();
    expect(screen.getByText("Last successful sync").parentElement?.querySelector("time")).toHaveAttribute("datetime", fetched.created_at);
    expect(screen.queryByText("r2")).not.toBeInTheDocument();
  });
  it("keeps a rotated site runner unavailable until the author chooses the current generation", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "anonymous" } } });
    api.syncProject.mockResolvedValue(fetched);
    const runner = { runner_id: "runner", name: "Build room", site_name: "East", generation: 1 };
    getSiteRunnerChoices.mockResolvedValue({ data: { items: [runner] } });
    const client = renderPage("source");
    const picker = await screen.findByRole("combobox", { name: "Site runner" });
    fireEvent.change(picker, { target: { value: "runner:runner:1" } });
    expect(api.syncProject).not.toHaveBeenCalled();

    getSiteRunnerChoices.mockResolvedValue({ data: { items: [{ ...runner, generation: 2 }] } });
    await act(async () => { await client.invalidateQueries({ queryKey: ["site-runners", "selectable"] }); });
    await waitFor(() => expect(picker).toHaveValue("saved:runner:1"));
    const fetch = screen.getByRole("button", { name: "Fetch revision" });
    expect(fetch).toBeDisabled();
    expect(api.syncProject).not.toHaveBeenCalled();
    expect(screen.getByText(shortOldCommit)).toBeInTheDocument();

    fireEvent.change(picker, { target: { value: "runner:runner:2" } });
    fireEvent.click(fetch);
    await waitFor(() => expect(api.syncProject).toHaveBeenCalledWith("p", {
      base_revision_id: "r1",
      execution_environment_id: "env",
      outbound_runner: { runner_id: "runner", generation: 2 },
    }));
  });
  it("keeps a deliberate environment override for Git acquisition", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "anonymous" } } });
    api.listExecutionEnvironments.mockResolvedValue({ items: [{ id: "env", name: "Runner", enabled: true }, { id: "other", name: "Other runner", enabled: true }] });
    api.syncProject.mockResolvedValue({ ...revision, revision_id: "r2" });
    renderPage("source");
    expect(await screen.findByText("Runner")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Choose another environment" }));
    fireEvent.change(await screen.findByRole("combobox"), { target: { value: "other" } });
    fireEvent.click(screen.getByRole("button", { name: "Fetch revision" }));
    await waitFor(() => expect(api.syncProject).toHaveBeenCalledWith("p", { base_revision_id: "r1", execution_environment_id: "other" }));
  });
  it("explains a Git revision without a playbook instead of offering a dead entrypoint choice", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "anonymous" } } });
    renderPage("source");
    expect(await screen.findByText(/This revision has no runnable playbook/)).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Choose playbook" })).not.toBeInTheDocument();
    expect(screen.getByText(shortOldCommit)).toBeInTheDocument();
  });
  it("shows absence instead of guessing a default environment", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "anonymous" } } });
    api.getDefaultExecutionEnvironment.mockRejectedValue(new ApiError({ status: 404, message: "not found" }));
    api.listExecutionEnvironments.mockResolvedValue({ items: [{ id: "env", name: "Runner", enabled: true }] });
    api.syncProject.mockResolvedValue({ ...revision, revision_id: "r2" });
    renderPage("source");
    expect(await screen.findByText(/No default execution environment/)).toBeInTheDocument();
    expect(api.syncProject).not.toHaveBeenCalled();
    fireEvent.change(await screen.findByRole("combobox"), { target: { value: "env" } });
    fireEvent.click(screen.getByRole("button", { name: "Fetch revision" }));
    await waitFor(() => expect(api.syncProject).toHaveBeenCalledWith("p", { base_revision_id: "r1", execution_environment_id: "env" }));
  });
  it("retains the revision and source after sync failure", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "anonymous" } } });
    api.listExecutionEnvironments.mockResolvedValue({ items: [{ id: "env", name: "Runner", enabled: true }] });
    api.syncProject.mockRejectedValue(new Error("offline"));
    renderPage("source");
    expect(await screen.findByText("Runner")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Fetch revision" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByText(shortOldCommit)).toBeInTheDocument();
  });
  it("syncs an SSH record through the selected environment and shows the demo notice", async () => {
    demo.active = true;
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "ssh://git.example/x", reference: "main", auth: { kind: "ssh_record", ssh_record_id: "s" } } });
    api.listExecutionEnvironments.mockResolvedValue({ items: [{ id: "env", name: "Runner", enabled: true }] });
    api.syncProject.mockResolvedValue(fetched);
    api.getProjectRevision.mockImplementation((_id, requested) => Promise.resolve(requested === fetched.revision_id ? fetched : revision));
    renderPage("source", ["EXECUTE:SECRET_VARIABLE", "DELEGATE_CREDENTIALS:SECRET_VARIABLE"]);
    expect(await screen.findByText("Runner")).toBeInTheDocument();
    expect(screen.getByText(/Demo only: sync and fork use synthetic content/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Fetch revision" }));
    await waitFor(() => expect(api.syncProject).toHaveBeenCalledWith("p", { base_revision_id: "r1", execution_environment_id: "env" }));
    expect(await screen.findByText(shortNewCommit)).toBeInTheDocument();
  });
  it("surfaces a refused SSH sync without adopting a revision", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "ssh://git.example/x", reference: "main", auth: { kind: "ssh_record", ssh_record_id: "s" } } });
    api.listExecutionEnvironments.mockResolvedValue({ items: [{ id: "env", name: "Runner", enabled: true }] });
    api.syncProject.mockRejectedValue(new ApiError({ status: 403, message: "denied" }));
    renderPage("source");
    expect(await screen.findByText("Runner")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Fetch revision" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/permission to fetch/i);
    expect(screen.getByText(shortOldCommit)).toBeInTheDocument();
  });
  it.each([
    ["authentication_failed", 502, /credentials/i],
    ["host_key_rejected", 502, /host key/i],
    ["reference_not_found", 502, /branch, tag or commit/i],
    ["transport_unavailable", 502, /could not reach/i],
    ["unsupported_repository_tree", 502, /submodules or Git LFS/i],
    ["snapshot_limit_exceeded", 502, /snapshot limits/i],
    ["endpoint_runner_unavailable", 502, /runner did not respond/i],
    ["endpoint_runner_disabled", 400, /runner is disabled/i],
    ["acquisition_image_unavailable", 502, /image is unavailable/i],
    ["acquisition_revision_rejected", 409, /incompatible with a linked job/i],
  ])("names the %s cause of a failed sync and keeps the current revision", async (code, status, cause) => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "ssh://git.example/x", reference: "main", auth: { kind: "ssh_record", ssh_record_id: "s" } } });
    api.listExecutionEnvironments.mockResolvedValue({ items: [{ id: "env", name: "Runner", enabled: true }] });
    api.syncProject.mockRejectedValue(new ApiError({ status, message: "secret-value https://user:password@example.test", reasonCode: code }));
    renderPage("source");
    expect(await screen.findByText("Runner")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Fetch revision" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(cause);
    expect(screen.getByRole("alert")).not.toHaveTextContent(/secret-value|password/);
    expect(screen.getByText(shortOldCommit)).toBeInTheDocument();
    expect(screen.queryByText(shortNewCommit)).not.toBeInTheDocument();
  });
  it.each(["git_failed", "unexpected_failure"])("keeps the generic sync failure for the %s code", async (code) => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "ssh://git.example/x", reference: "main", auth: { kind: "ssh_record", ssh_record_id: "s" } } });
    api.listExecutionEnvironments.mockResolvedValue({ items: [{ id: "env", name: "Runner", enabled: true }] });
    api.syncProject.mockRejectedValue(new ApiError({ status: 502, message: "Project acquisition failed", reasonCode: code }));
    renderPage("source");
    expect(await screen.findByText("Runner")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Fetch revision" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/sync failed/i);
    expect(screen.getByText(shortOldCommit)).toBeInTheDocument();
  });
  it("syncs from no base revision after a source change cleared the current revision", async () => {
    const gitProject = { ...project, source: { kind: "git" as const, url: "https://git.example/x", reference: "main", auth: { kind: "anonymous" as const } }, current_revision_id: "r1" };
    api.getProject.mockResolvedValue(gitProject);
    api.listExecutionEnvironments.mockResolvedValue({ items: [{ id: "env", name: "Runner", enabled: true }] });
    api.updateProject.mockResolvedValue({ ...gitProject, source: { ...gitProject.source, reference: "release" }, current_revision_id: null });
    api.syncProject.mockResolvedValue({ ...revision, revision_id: "r2" });
    renderPage("settings");
    fireEvent.change(await screen.findByDisplayValue("main"), { target: { value: "release" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.updateProject).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("link", { name: "Source" }));
    expect(await screen.findByText("Runner")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Fetch revision" }));
    await waitFor(() => expect(api.syncProject).toHaveBeenCalledWith("p", { base_revision_id: null, execution_environment_id: "env" }));
  });
  it("keeps the stored HTTPS credential on a rename", async () => {
    const credential = "22222222-2222-4222-8222-222222222222";
    const gitProject = { ...project, source: { kind: "git" as const, url: "https://git.example/x", reference: "main", auth: { kind: "https_bearer" as const, secret_id: credential } }, current_revision_id: "r1" };
    api.getProject.mockResolvedValue(gitProject);
    api.updateProject.mockResolvedValue({ ...gitProject, name: "Renamed" });
    renderPage("settings");
    const name = await screen.findByRole("textbox", { name: "Name" });
    expect(screen.getByLabelText("Access token")).toHaveValue("");
    expect(screen.queryByRole("combobox", { name: "Secret" })).not.toBeInTheDocument();
    fireEvent.change(name, { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.updateProject).toHaveBeenCalledWith("p", {
      name: "Renamed",
      description: null,
      source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "https_bearer", secret_id: credential } },
    }));
  });
  it("requires a write-only token for a destination change", async () => {
    const credential = "22222222-2222-4222-8222-222222222222";
    const gitProject = { ...project, source: { kind: "git" as const, url: "https://git.example/x", reference: "main", auth: { kind: "https_bearer" as const, secret_id: credential } }, current_revision_id: "r1" };
    api.getProject.mockResolvedValue(gitProject);
    api.updateProject.mockResolvedValue({ ...gitProject, source: { ...gitProject.source, url: "https://git.example/y", auth: { kind: "https_bearer" as const, secret_id: "new-secret" } } });
    renderPage("settings");
    fireEvent.change(await screen.findByDisplayValue("https://git.example/x"), { target: { value: "https://git.example/y" } });
    expect(await screen.findByText("A host or repository change requires a new access token.")).toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).toBeDisabled();
    fireEvent.change(screen.getByLabelText("Access token"), { target: { value: "rotated-token" } });
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    await waitFor(() => expect(api.updateProject).toHaveBeenCalledWith("p", {
      name: "Ops",
      description: null,
      source: { kind: "git", url: "https://git.example/y", reference: "main", auth: { kind: "anonymous" } },
      new_credential: { value: "rotated-token" },
    }));
  });

  it("allows an anonymous destination change without a token", async () => {
    const gitProject = { ...project, source: { kind: "git" as const, url: "https://git.example/x", reference: "main", auth: { kind: "anonymous" as const } }, current_revision_id: "r1" };
    api.getProject.mockResolvedValue(gitProject);
    api.updateProject.mockResolvedValue({ ...gitProject, source: { ...gitProject.source, url: "https://git.example/y" } });
    renderPage("settings");
    fireEvent.change(await screen.findByDisplayValue("https://git.example/x"), { target: { value: "https://git.example/y" } });
    expect(screen.queryByText("A host or repository change requires a new access token.")).not.toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    await waitFor(() => expect(api.updateProject).toHaveBeenCalledWith("p", {
      name: "Ops",
      description: null,
      source: { kind: "git", url: "https://git.example/y", reference: "main", auth: { kind: "anonymous" } },
    }));
  });
  it("allows an authorized SSH destination change without an HTTPS token", async () => {
    const sshProject = { ...project, source: { kind: "git" as const, url: "ssh://git.example/x", reference: "main", auth: { kind: "ssh_record" as const, ssh_record_id: "11111111-1111-4111-8111-111111111111" } }, current_revision_id: "r1" };
    api.getProject.mockResolvedValue(sshProject);
    api.updateProject.mockResolvedValue({ ...sshProject, source: { ...sshProject.source, url: "ssh://git.example/y" } });
    renderPage("settings");
    fireEvent.change(await screen.findByDisplayValue("ssh://git.example/x"), { target: { value: "ssh://git.example/y" } });
    expect(screen.queryByText("A host or repository change requires a new access token.")).not.toBeInTheDocument();
    const save = screen.getByRole("button", { name: "Save" });
    expect(save).not.toBeDisabled();
    fireEvent.click(save);
    await waitFor(() => expect(api.updateProject).toHaveBeenCalledWith("p", {
      name: "Ops",
      description: null,
      source: { kind: "git", url: "ssh://git.example/y", reference: "main", auth: { kind: "ssh_record", ssh_record_id: "11111111-1111-4111-8111-111111111111" } },
    }));
  });
  it("clears the write-only token after a failed update", async () => {
    const credential = "22222222-2222-4222-8222-222222222222";
    const gitProject = { ...project, source: { kind: "git" as const, url: "https://git.example/x", reference: "main", auth: { kind: "https_bearer" as const, secret_id: credential } }, current_revision_id: "r1" };
    api.getProject.mockResolvedValue(gitProject);
    api.updateProject.mockRejectedValue(new Error("offline"));
    renderPage("settings");
    const url = await screen.findByDisplayValue("https://git.example/x");
    fireEvent.change(url, { target: { value: "https://git.example/y" } });
    expect(await screen.findByText("A host or repository change requires a new access token.")).toBeInTheDocument();
    const token = screen.getByLabelText("Access token");
    fireEvent.change(token, { target: { value: "ghp_should_clear" } });
    expect(screen.getByRole("button", { name: "Save" })).not.toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(api.updateProject).toHaveBeenCalledTimes(1));
    expect(await screen.findByText("Could not update project settings.")).toBeInTheDocument();
    expect(token).toHaveValue("");
    expect(url).toHaveValue("https://git.example/y");
  });
  it("saves settings from the returned project and keeps a failed draft", async () => {
    api.updateProject.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce({ ...project, name: "Draft" });
    renderPage("settings");
    const name = await screen.findByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "Draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(name).toHaveValue("Draft");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(name).toHaveValue("Draft");
    expect(api.updateProject).toHaveBeenLastCalledWith("p", { name: "Draft", description: null, source: { kind: "editable" } });
  });
  it("retains a cleared description if the server returns the old value", async () => {
    const original = { ...project, description: "Previous" };
    api.getProject.mockResolvedValue(original);
    api.updateProject.mockResolvedValue(original);
    renderPage("settings");
    const description = await screen.findByRole("textbox", { name: "Description" });
    fireEvent.change(description, { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Some project settings were not applied. Your changes are preserved.");
    expect(description).toHaveValue("");
    expect(api.updateProject).toHaveBeenCalledWith("p", { name: "Ops", description: null, source: { kind: "editable" } });
  });
  it.each(["UPDATE:PLAYBOOK_PROJECT", "CREATE:PLAYBOOK_PROJECT_REVISION"])("does not save revisions without %s", async (permission) => {
    renderPage("files", [permission]);
    expect(await screen.findByRole("textbox", { name: "Content" })).toHaveAttribute("readonly");
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(api.changeProjectRevision).not.toHaveBeenCalled();
  });
  it("denies settings mutations without project update", async () => {
    renderPage("settings", ["UPDATE:PLAYBOOK_PROJECT"]);
    expect(await screen.findByRole("textbox", { name: "Name" })).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    expect(api.updateProject).not.toHaveBeenCalled();
  });
  it.each(["UPDATE:PLAYBOOK_PROJECT", "EXECUTE_NATIVE:PLAYBOOK_PROJECT", "READ:PLAYBOOK_EXECUTION_ENVIRONMENT"])("denies sync without %s", async (permission) => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "anonymous" } } });
    renderPage("source", [permission]);
    await screen.findByText(shortOldCommit);
    expect(screen.queryByRole("button", { name: "Fetch revision" })).not.toBeInTheDocument();
    expect(api.syncProject).not.toHaveBeenCalled();
  });
  it("denies fork without project create", async () => {
    renderPage("source", ["CREATE:PLAYBOOK_PROJECT"]);
    await screen.findByRole("link", { name: "Source" });
    expect(screen.queryByRole("button", { name: "Create editable copy" })).not.toBeInTheDocument();
    expect(api.forkProject).not.toHaveBeenCalled();
  });
  it("does not request a project when project read is denied", async () => {
    renderPage("files", ["READ:PLAYBOOK_PROJECT"]);
    await screen.findByText(/not found/i);
    expect(api.getProject).not.toHaveBeenCalled();
    expect(api.getProjectRevision).not.toHaveBeenCalled();
  });
  it("does not request a revision or expose fork when revision read is denied", async () => {
    renderPage("source", ["READ:PLAYBOOK_PROJECT_REVISION"]);
    await waitFor(() => expect(api.getProject).toHaveBeenCalled());
    await screen.findByText(/not found/i);
    expect(api.getProjectRevision).not.toHaveBeenCalled();
    expect(api.forkProject).not.toHaveBeenCalled();
  });
  it("shows sync for a project-owned credential without secret rights", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "https_bearer", secret_id: "secret" } } });
    api.getProjectSourceAuthority.mockResolvedValue({ credential_provisioned: true });
    renderPage("source", ["EXECUTE:SECRET_VARIABLE", "DELEGATE_CREDENTIALS:SECRET_VARIABLE"]);
    await screen.findByText(shortOldCommit);
    expect(await screen.findByRole("button", { name: "Fetch revision" })).toBeInTheDocument();
  });
  it("retries a failed project Git authority read without treating it as a denial", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "https_bearer", secret_id: "secret" } } });
    api.getProjectSourceAuthority
      .mockRejectedValueOnce(new ApiError({ status: 503, message: "private diagnostic" }))
      .mockResolvedValueOnce({ credential_provisioned: true });
    renderPage("source", ["DELEGATE_CREDENTIALS:SECRET_VARIABLE"]);

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not check the project's Git access.");
    expect(alert).not.toHaveTextContent("private diagnostic");
    expect(screen.queryByRole("button", { name: "Fetch revision" })).not.toBeInTheDocument();

    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Fetch revision" })).toBeEnabled());
    expect(api.syncProject).not.toHaveBeenCalled();
  });
  it.each(["EXECUTE:SECRET_VARIABLE", "DELEGATE_CREDENTIALS:SECRET_VARIABLE"])("denies authenticated sync without %s", async (permission) => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "https://git.example/x", reference: "main", auth: { kind: "https_bearer", secret_id: "secret" } } });
    renderPage("source", [permission]);
    await screen.findByText(shortOldCommit);
    expect(screen.queryByRole("button", { name: "Fetch revision" })).not.toBeInTheDocument();
    expect(api.syncProject).not.toHaveBeenCalled();
  });
  it("denies Git sync when the SSH record cannot be delegated", async () => {
    api.getProject.mockResolvedValue({ ...project, source: { kind: "git", url: "ssh://git.example/x", reference: "main", auth: { kind: "ssh_record", ssh_record_id: "s" } } });
    renderPage("source", ["DELEGATE_CREDENTIALS:CONFIG_CONTEXT"]);
    await screen.findByText(shortOldCommit);
    expect(screen.queryByRole("button", { name: "Fetch revision" })).not.toBeInTheDocument();
    expect(api.syncProject).not.toHaveBeenCalled();
  });
});
