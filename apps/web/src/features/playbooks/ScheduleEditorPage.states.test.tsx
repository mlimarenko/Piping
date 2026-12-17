import { act, fireEvent, screen, waitFor } from "@testing-library/react";
import { render } from "@/test/pageChrome";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AllPermissions } from "@/test/permissions";
import { PermissionsContext } from "@/shared/auth/permissionsContext";
import "@/shared/i18n";
import ScheduleEditorPage from "./ScheduleEditorPage";
import { emptyScheduleForm } from "./playbookFormModels";
import { startTargetSetReturnFlow, updateTargetSetReturnFlowTarget } from "./targetSetReturnFlow";

const api = vi.hoisted(() => ({ jobs: vi.fn(), job: vi.fn(), list: vi.fn(), get: vi.fn(), update: vi.fn(), create: vi.fn(), preview: vi.fn() }));
vi.mock("@/shared/site-runners/selectableSiteRunners", () => ({
  useSelectableSiteRunners: () => ({ data: [], isPending: false, isError: false, error: undefined, refetch: vi.fn() }),
}));
vi.mock("./api", () => ({ listJobTemplates: api.jobs, getJobTemplate: api.job, listPlaybookTargetSets: api.list, getSchedule: api.get, updatePlaybookSchedule: api.update, createPlaybookSchedule: api.create, previewPlaybookTargetSet: api.preview,
  previewTargetSelector: vi.fn().mockResolvedValue({ items: [], total: 0, limit: 50, truncated: false, connection_readiness: { checked_hosts: 0, ready_hosts: 0, unprepared_hosts: 0, denied_hosts: 0, failed_hosts: 0, complete: true } }),
}));
vi.mock("@/features/connections/api", () => ({ CONNECTION_TARGETS_QUERY_KEY: ["test", "connection-targets"], listConnectionTargets: vi.fn().mockResolvedValue({ items: [] }) }));

const saved = { id: "existing", name: "Nightly", template_id: "job", owner_user_id: "delegator", targets: { kind: "dynamic", selector: { target_kind: ["custom"], source_kind: ["device"], custom: true } }, cron_expression: "0 3 * * *", timezone: "UTC", concurrency_policy: "skip_if_running", misfire_policy: "fire_once", enabled: true, metadata: {}, created_at: "", updated_at: "" };
const nativeJob = { id: "job-native", name: "Native job", enabled: true, project_id: "project", playbook_paths: ["site.yml"], workdir: ".", inventory: { kind: "native", sources: ["inventory.ini"] }, revision: { kind: "current" }, execution_environment_id: "environment", options: { argv: [], env: {}, extra_vars: {}, secret_refs: {}, timeout_seconds: 60 } };

function mount(path: string | { pathname: string; search: string; state: unknown }, denyExecute = false) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const tree = <MemoryRouter initialEntries={[path]}><Routes><Route path="/playbooks/schedules/new" element={<ScheduleEditorPage />} /><Route path="/playbooks/schedules/:id/edit" element={<ScheduleEditorPage />} /><Route path="*" element={<p>Returned</p>} /></Routes></MemoryRouter>;
  const permissions = { roles: [], userId: null, scopeKey: "test:schedule", isAdmin: false, can: (action: string) => action !== "EXECUTE", canAny: () => false, hasRole: () => false };
  render(<QueryClientProvider client={client}>{denyExecute ? <PermissionsContext.Provider value={permissions}>{tree}</PermissionsContext.Provider> : <AllPermissions>{tree}</AllPermissions>}</QueryClientProvider>);
  return client;
}
describe("schedule draft route states", () => {
  beforeEach(() => { api.jobs.mockReset().mockResolvedValue({ items: [] }); api.job.mockReset(); api.list.mockReset().mockResolvedValue({ items: [] }); api.get.mockReset().mockResolvedValue(saved); api.update.mockReset(); api.create.mockReset(); });
  it("presents a native linked job as an intentional refusal, not a load failure", async () => {
    api.job.mockResolvedValue(nativeJob);
    mount("/playbooks/schedules/new?job_template_id=00000000-0000-4000-8000-000000000220");
    expect(await screen.findByText(/scheduling is unavailable for this job/i)).toBeVisible();
    expect(screen.getByText(/this job uses its own inventory/i)).toBeVisible();
    expect(screen.queryByText(/could not load/i)).not.toBeInTheDocument();
    expect(api.create).not.toHaveBeenCalled();
  });
  it("shows the empty-name error beside the field without a write", async () => {
    mount("/playbooks/schedules/new");
    fireEvent.click(await screen.findByRole("button", { name: /^save$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Enter a name.");
    expect(screen.getByRole("textbox", { name: /^name$/i })).toHaveAttribute("aria-invalid", "true");
    expect(api.create).not.toHaveBeenCalled();
  });
  it("does not fall back to another job when the linked job is denied", async () => {
    api.job.mockRejectedValue(new Error("Schedule template READ denied"));
    mount("/playbooks/schedules/new?job_template_id=00000000-0000-4000-8000-000000000220");
    expect(await screen.findByText(/this job is unavailable for scheduling/i)).toBeVisible();
    expect(screen.queryByRole("button", { name: /^save$/i })).not.toBeInTheDocument();
    expect(api.jobs).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
  });
  it("keeps the returned draft and new target selection through a linked job retry", async () => {
    const id = "00000000-0000-4000-8000-000000000220";
    const job = { ...nativeJob, id, inventory: { kind: "managed" } };
    const target = { id: "00000000-0000-4000-8000-000000000221", name: "New hosts", mode: "dynamic", selector: { custom: true } };
    api.job.mockResolvedValue(job);
    api.list.mockResolvedValue({ items: [target] });
    const pathname = "/playbooks/schedules/new";
    const search = `?job_template_id=${id}`;
    const baseline = { ...emptyScheduleForm(), jobTemplateId: id };
    const form = { ...baseline, selectionMode: "dynamic", name: "My draft", targetsJson: '{"previous":true}' };
    const state = startTargetSetReturnFlow(pathname + search, { form, baseline });
    updateTargetSetReturnFlowTarget(state, target.id);
    const client = mount({ pathname, search, state });
    const name = await screen.findByRole("textbox", { name: /^name$/i });
    expect(name).toHaveValue("My draft");
    const selection = screen.getByRole("combobox", { name: /dynamic target set/i });
    expect(selection).toHaveTextContent(target.name);
    api.job.mockRejectedValueOnce(new Error("Service unavailable"));
    await act(async () => { await client.refetchQueries({ queryKey: ["playbooks", "schedule-template"] }); });
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(name).toBeVisible();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(name).toHaveFocus());
    expect(name).toHaveValue("My draft");
    expect(selection).toHaveTextContent(target.name);
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(api.jobs).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
    api.create.mockResolvedValue({ name: form.name });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Returned");
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({
      name: form.name, template_id: id, targets: { kind: "dynamic", target_set_id: target.id, selector: target.selector },
    }));
  });
  it("does not leave a schedule with incomplete JSON until it is fixed or discarded", async () => {
    const vars_schema = { kind: "inline", schema: { type: "object", properties: { limit: { type: "integer" } } } };
    api.jobs.mockResolvedValue({ items: [{ ...nativeJob, id: "job", inventory: { kind: "managed" }, vars_schema }] });
    mount("/playbooks/schedules/existing/edit");
    await screen.findByRole("textbox", { name: /^name$/i });
    fireEvent.click(document.querySelector("details summary")!);
    const json = screen.getByRole("button", { name: "JSON" });
    fireEvent.click(json);
    const input = screen.getByRole("textbox", { name: "Parameters JSON" });
    fireEvent.change(input, { target: { value: '{"limit":' } });
    fireEvent.click(json);
    expect(input).toHaveValue('{"limit":');
    expect(input).toHaveAccessibleDescription(/enter a JSON object/i);
    expect(screen.getByRole("button", { name: "New target set" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Target sets" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(input, { target: { value: '{"limit":2}' } });
    expect(input).not.toBeInvalid();
    expect(screen.getByRole("button", { name: "Target sets" })).toBeEnabled();
    expect(api.update).not.toHaveBeenCalled();
  });
  it("preserves the edited draft on failure and sends no immutable identities", async () => {
    api.update.mockRejectedValue(new Error("Save denied"));
    mount("/playbooks/schedules/existing/edit");
    const name = await screen.findByRole("textbox", { name: /^name$/i });
    fireEvent.change(name, { target: { value: "Changed schedule" } });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not save the schedule/i);
    expect(screen.queryByText("Save denied")).not.toBeInTheDocument();
    expect(name).toHaveValue("Changed schedule");
    expect(api.update).toHaveBeenCalledWith("existing", expect.not.objectContaining({ template_id: expect.anything(), service_principal_id: expect.anything() }));
    expect(api.update).toHaveBeenCalledWith("existing", expect.objectContaining({ targets: saved.targets, misfire_policy: "fire_once" }));
    expect(screen.getByRole("textbox", { name: /^job$/i })).toHaveAttribute("readonly");
  });
  it("returns after the update response", async () => {
    api.update.mockResolvedValue(saved);
    mount("/playbooks/schedules/existing/edit");
    await screen.findByRole("textbox", { name: /^name$/i });
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    expect(await screen.findByText("Returned")).toBeInTheDocument();
    expect(api.update).toHaveBeenCalledOnce();
  });
  it("updates the selector through the shared builder without losing loaded semantics", async () => {
    api.update.mockResolvedValue(saved);
    mount("/playbooks/schedules/existing/edit");
    await screen.findByRole("textbox", { name: /^name$/i });
    const [selectorSwitch] = screen.getAllByRole("switch");
    if (!selectorSwitch) throw new Error("Selector switch is missing");
    fireEvent.click(selectorSwitch);
    fireEvent.click(screen.getByRole("button", { name: /^save$/i }));
    expect(await screen.findByText("Returned")).toBeInTheDocument();
    expect(api.update).toHaveBeenCalledWith("existing", expect.objectContaining({ targets: { kind: "dynamic", selector: { ...saved.targets.selector, address_bound: false } } }));
  });
  it("does not offer save without execute permission on the job template", async () => {
    mount("/playbooks/schedules/existing/edit", true);
    expect(await screen.findByRole("alert")).toHaveTextContent(/permission/i);
    expect(screen.queryByRole("button", { name: /^save$/i })).not.toBeInTheDocument();
    expect(api.update).not.toHaveBeenCalled();
  });
  it("retains a dirty draft and discard guard after reference refresh fails", async () => {
    const client = mount("/playbooks/schedules/new");
    const name = await screen.findByRole("textbox", { name: /^name$/i });
    fireEvent.change(name, { target: { value: "Unsaved schedule" } });
    api.jobs.mockRejectedValue(new Error("Reference data unavailable"));
    await act(async () => { await client.refetchQueries({ queryKey: ["playbooks", "job-templates"] }); });
    expect(name).toHaveValue("Unsaved schedule");
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not refresh the form data/i);
    expect(screen.queryByText("Reference data unavailable")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /^back$/i }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
  });
});
