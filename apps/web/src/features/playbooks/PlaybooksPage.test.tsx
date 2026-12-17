import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { render } from "@/test/pageChrome";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/shared/i18n";
import { AllPermissions } from "@/test/permissions";
import { PermissionsContext, type PermissionsValue } from "@/shared/auth/permissionsContext";
import { ApiError } from "@/shared/api/client";
import PlaybooksPage from "./PlaybooksPage";
import { PLAYBOOK_TABS, PLAYBOOK_TAB_ROUTES, type PlaybooksTab } from "./playbookNavigation";
import { consumeTargetSetReturnFlow, startTargetSetReturnFlow, TARGET_SET_RETURN_LABELS } from "./targetSetReturnFlow";
import type * as Api from "./api";
import type * as SecretsApi from "@/features/automation-secrets/api";

const mock = vi.hoisted(() => ({
  projects: vi.fn(), jobs: vi.fn(), environments: vi.fn(), targets: vi.fn(), schedules: vi.fn(), runs: vi.fn(), launch: vi.fn(), preview: vi.fn(), assignments: vi.fn(),
  catalog: vi.fn(), getJob: vi.fn(), getProject: vi.fn(), getSchema: vi.fn(), getEnvironment: vi.fn(),
}));
vi.mock("./api", async original => ({
  ...await original<typeof Api>(), listProjects: mock.projects, listJobTemplates: mock.jobs,
  listExecutionEnvironments: mock.environments, listPlaybookTargetSets: mock.targets,
  listPlaybookSchedules: mock.schedules, listPlaybookAssignments: mock.assignments,
  listPlaybookRunGroups: mock.runs, launchJobTemplate: mock.launch, previewPlaybookTargetSet: mock.preview,
  listPlaybookCatalog: mock.catalog, getJobTemplate: mock.getJob, getProject: mock.getProject,
  getJobTemplateVarsSchema: mock.getSchema, getExecutionEnvironment: mock.getEnvironment,
}));
vi.mock("@/features/automation-secrets/api", async original => ({
  ...await original<typeof SecretsApi>(), listAutomationSecrets: () => Promise.resolve([]),
}));
vi.mock("./RunDetailPanel", () => ({ RunDetailPanel: ({ target, onClose }: { target: { groupId?: string }; onClose: () => void }) => <div>Run detail {target.groupId}<button onClick={onClose}>Close detail</button></div> }));
const list = (items: unknown[] = []) => ({ items, total: items.length, limit: 100, offset: 0 });
const project = { id: "project-1", name: "Ops project", source: { kind: "editable" }, current_revision_id: "revision-1", created_at: "2026-01-01", updated_at: "2026-01-01" };
const job = { id: "job-1", enabled: true, name: "Deploy job", project_id: "project-1", playbook_paths: ["deploy.yml"], workdir: ".", revision: { kind: "current" }, inventory: { kind: "managed", target_set_id: "set-1" }, execution_environment_id: "environment-1", options: { argv: [], env: {}, extra_vars: {}, secret_refs: {}, timeout_seconds: 60 } };
const launchPreview = { items: [{ name: "edge-1", address: "10.0.0.1", address_bound: true, source_id: "source-1", source_kind: "device", target_id: "target-1", target_kind: "connection_target" }], total: 1, limit: 500, truncated: false, target_set: { id: "set-1", name: "Edge set", mode: "dynamic", entity_kind: "connection_target", selector: {}, created_at: "", updated_at: "" } };
function HistoryProbe() {
  const location = useLocation();
  const navigate = useNavigate();
  return <><output data-testid="route-location">{location.pathname}{location.search}</output><output data-testid="route-state">{JSON.stringify(location.state ?? null)}</output><button onClick={() => { void navigate(-1); }}>History back</button><button onClick={() => { void navigate(1); }}>History forward</button></>;
}
function show(path: string, permissions?: PermissionsValue, state?: unknown) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const entries = state === undefined ? [path] : [{ pathname: path, state }];
  const page = <QueryClientProvider client={client}><MemoryRouter initialEntries={entries}><PlaybooksPage /><HistoryProbe /></MemoryRouter></QueryClientProvider>;
  return render(permissions ? <PermissionsContext.Provider value={permissions}>{page}</PermissionsContext.Provider> : <AllPermissions>{page}</AllPermissions>);
}
/**
 * Entry-scoped READ grants: the fixed-surface contract every playbook tab and
 * panel gates on. A bare `can("READ", resource)` with the default `any` scope is
 * NOT satisfied by this fixture, so a page that forgets the scope fails here.
 */
function readable(resources: string[]): PermissionsValue {
  const can = (action: string, resource: string, scope: string = "entry") => action === "READ" && resources.includes(resource) && scope === "entry";
  return { roles: [], userId: null, scopeKey: "test-fixture", isAdmin: false, can, canAny: (resource, actions, scope: string = "entry") => actions.some(action => can(action, resource, scope)), hasRole: () => false };
}
beforeEach(() => {
  vi.resetAllMocks();
  mock.projects.mockResolvedValue(list([project])); mock.jobs.mockResolvedValue(list([job]));
  mock.environments.mockResolvedValue(list()); mock.targets.mockResolvedValue(list());
  mock.schedules.mockResolvedValue(list()); mock.runs.mockResolvedValue(list());
  mock.assignments.mockResolvedValue(list());
  mock.catalog.mockResolvedValue(list());
  mock.getJob.mockResolvedValue(job);
  mock.getProject.mockResolvedValue(project);
  mock.getSchema.mockResolvedValue({ source: { kind: "none" }, project_revision_id: "revision-1" });
  mock.getEnvironment.mockResolvedValue({ id: "environment-1", name: "Packaged Ansible", enabled: true, image: "runner:1" });
  mock.preview.mockResolvedValue(launchPreview);
});
describe("automation workspace", () => {
  it("exposes catalog, schedules, history and settings as primary tabs", async () => {
    show("/playbooks/projects");
    expect(await screen.findByText("Ops project")).toBeInTheDocument();
    const nav = screen.getByRole("navigation", { name: i18n.t("playbooks.page.sectionsLabel") });
    expect(within(nav).getAllByRole("link").map(link => link.getAttribute("href"))).toEqual([
      PLAYBOOK_TAB_ROUTES.catalog,
      PLAYBOOK_TAB_ROUTES.schedules,
      PLAYBOOK_TAB_ROUTES.runs,
      PLAYBOOK_TAB_ROUTES.settings,
    ]);
    expect(within(nav).getByRole("link", { name: tabLabel("settings") })).toHaveAttribute("aria-current", "page");
    expect(within(nav).getByRole("link", { name: i18n.t("playbooks.page.runs.tab") })).toHaveAttribute("href", PLAYBOOK_TAB_ROUTES.runs);
    expect(within(nav).queryByRole("link", { name: tabLabel("projects") })).toBeNull();
    expect(within(nav).queryByRole("link", { name: tabLabel("job-templates") })).toBeNull();
    expect(within(nav).queryByRole("link", { name: /service principals/i })).toBeNull();
    const settings = screen.getByRole("navigation", { name: i18n.t("navItems.automationSetup") });
    expect(within(settings).getByRole("link", { name: tabLabel("projects") })).toHaveAttribute("aria-current", "page");
    expect(within(settings).getByRole("link", { name: tabLabel("job-templates") })).toHaveAttribute("href", PLAYBOOK_TAB_ROUTES["job-templates"]);
  });
  it("keeps the jobs route and highlights it in settings", async () => {
    show("/playbooks/jobs");
    const settings = await screen.findByRole("navigation", { name: i18n.t("navItems.automationSetup") });
    expect(within(settings).getByRole("link", { name: tabLabel("job-templates") })).toHaveAttribute("aria-current", "page");
    expect(within(settings).getByRole("link", { name: tabLabel("projects") })).not.toHaveAttribute("aria-current");
    expect(within(screen.getByRole("navigation", { name: i18n.t("playbooks.page.sectionsLabel") })).getByRole("link", { name: tabLabel("settings") })).toHaveAttribute("aria-current", "page");
  });
  it("renders no principal list for the retired service-principal deep link", async () => {
    show("/playbooks/settings/service-principals");
    const nav = await screen.findByRole("navigation", { name: i18n.t("playbooks.page.sectionsLabel") });
    expect(within(nav).getByRole("link", { name: tabLabel("catalog") })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("region", { name: /service principals|сервисные принципалы/i })).toBeNull();
    expect(screen.queryByRole("textbox", { name: /search service principals/i })).toBeNull();
  });
  it("opens a job confirmation and launches the persisted job", async () => {
    mock.launch.mockResolvedValue({ run_group: { id: "group-1" }, runs: [] });
    show("/playbooks/jobs");
    expect(await screen.findByText("Deploy job")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Prepare launch: Deploy job" }));
    expect(mock.launch).not.toHaveBeenCalled();
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Ops project")).toBeInTheDocument();
    expect(await within(dialog).findByText("Edge set")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: "Launch" }));
    await waitFor(() => expect(mock.launch).toHaveBeenCalledWith("job-1", {}));
    await waitFor(() => expect(screen.getByTestId("route-location")).toHaveTextContent("/playbooks/runs?group=group-1"));
    expect(screen.getByTestId("route-location")).not.toHaveTextContent("name=");
  });
  it("does not expose a project id when the launch cannot resolve its project", async () => {
    mock.projects.mockResolvedValue(list());
    show("/playbooks/jobs");
    expect(await screen.findByText("Deploy job")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Prepare launch: Deploy job" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("Unavailable")).toBeInTheDocument();
    expect(within(dialog).queryByText("project-1")).not.toBeInTheDocument();
    expect(within(dialog).queryByText("job-1")).not.toBeInTheDocument();
  });
  it("states the bundled executor on the saved native job confirmation", async () => {
    mock.jobs.mockResolvedValue(list([{ ...job, inventory: { kind: "native", sources: ["inventory.ini"] } }]));
    show("/playbooks/jobs");
    expect(await screen.findByText("Deploy job")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Prepare launch: Deploy job" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(i18n.t("playbooks.launchDraft.runner"))).toBeVisible();
    expect(within(dialog).getByText(i18n.t("siteRunnerField.bundled"))).toBeVisible();
  });
  it("hides launch and unrelated sections without their capabilities", async () => {
    show("/playbooks/jobs", readable(["PLAYBOOK_JOB_TEMPLATE", "PLAYBOOK_PROJECT"]));
    expect(await screen.findByText("Deploy job")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Prepare launch:/ })).toBeNull();
    const settings = screen.getByRole("navigation", { name: i18n.t("navItems.automationSetup") });
    expect(within(settings).getAllByRole("link").map(link => link.getAttribute("href"))).toEqual([
      PLAYBOOK_TAB_ROUTES.projects, PLAYBOOK_TAB_ROUTES["job-templates"],
    ]);
  });
  it("blocks launch and offers retry when projects cannot be loaded", async () => {
    mock.projects.mockRejectedValue(new Error("unavailable"));
    show("/playbooks/jobs");
    expect(await screen.findByText("Deploy job")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Prepare launch: Deploy job" }));
    const dialog = await screen.findByRole("dialog");
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("Projects could not be loaded.");
    expect(within(dialog).getByRole("button", { name: "Launch" })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: /retry/i })).toBeEnabled();
  });
  it("opens and closes a linked run group", async () => {
    show("/playbooks/runs?group=group-1");
    expect(await screen.findByText("Run detail group-1")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close detail" }));
    expect(screen.queryByText("Run detail group-1")).toBeNull();
  });
  it("opens a run selected from history", async () => {
    mock.runs.mockResolvedValue(list([{ id: "run-1234", status: "succeeded", created_at: "2026-01-01T00:00:00Z", total_runs: 1 }]));
    show("/playbooks/runs?status=succeeded");
    const row = (await screen.findByText("Succeeded")).closest("tr");
    expect(row).not.toBeNull();
    fireEvent.click(row!);
    expect(await screen.findByText("Run detail run-1234")).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.getByTestId("route-location")).toHaveTextContent("status=succeeded&group=run-1234");
    fireEvent.click(screen.getByRole("button", { name: "History back" }));
    await waitFor(() => expect(screen.queryByText("Run detail run-1234")).not.toBeInTheDocument());
    fireEvent.click(screen.getByRole("button", { name: "History forward" }));
    expect(await screen.findByText("Run detail run-1234")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Close detail" }));
    expect(row).toHaveFocus();
    expect(screen.getByTestId("route-location")).toHaveTextContent("/playbooks/runs?status=succeeded");
    expect(screen.getByTestId("route-location")).not.toHaveTextContent("group=");
  });
  it("renders a native completed run without a short id, repeated time, or zero targets", async () => {
    mock.runs.mockResolvedValue(list([{
      id: "00000000-0000-4000-8000-000000000198",
      status: "succeeded",
      created_at: "2026-12-11T03:03:19.318Z",
      started_at: "2026-12-11T03:03:19.864Z",
      finished_at: "2026-12-11T03:03:22.864Z",
      total_runs: 0, succeeded_runs: 0, failed_runs: 0, canceled_runs: 0,
      timeout_runs: 0, unreported_runs: 0, dispatch_attempt: 1,
      dispatch_id: "00000000-0000-4000-8000-000000000199",
      launch_spec: { inventory: { kind: "native", sources: ["inventory.ini"] }, playbook_paths: ["hello.yml"] },
      metadata: {},
    }]));
    show("/playbooks/runs");
    const row = (await screen.findByText("Succeeded")).closest("tr");
    expect(row).not.toBeNull();
    expect(within(row!).getByText("hello.yml")).toBeInTheDocument();
    expect(within(row!).queryByText("01a26269")).not.toBeInTheDocument();
    expect(within(row!).queryByText(/Queued/)).not.toBeInTheDocument();
    expect(within(row!).queryByText("Project inventory")).not.toBeInTheDocument();
    expect(within(row!).queryByText("0 targets")).not.toBeInTheDocument();
  });
  it("uses the authorized job name instead of a label from the URL", async () => {
    mock.runs.mockResolvedValue(list([{ id: "run-1234", template_name: "Deploy", status: "succeeded", created_at: "2026-01-01T00:00:00Z", total_runs: 1 }]));
    show("/playbooks/runs?name=Untrusted");
    const row = (await screen.findByText("Deploy")).closest("tr");
    expect(row).not.toBeNull();
    expect(within(row!).queryByText("run-1234")).not.toBeInTheDocument();
    expect(screen.queryByText("Untrusted", { exact: true })).not.toBeInTheDocument();
  });
  it("offers the catalog from an empty run history instead of an absent launch action", async () => {
    mock.runs.mockResolvedValue(list());
    show("/playbooks/runs");
    expect(await screen.findByText(i18n.t("playbooks.page.empty.runs"))).toBeInTheDocument();
    expect(screen.getByText(i18n.t("playbooks.page.emptyHints.runs"))).toBeInTheDocument();
    expect(screen.getByRole("link", { name: i18n.t("playbooks.page.emptyHints.runsAction") })).toHaveAttribute("href", PLAYBOOK_TAB_ROUTES.catalog);
  });
  it("opens projects, jobs and execution settings from the same overview", async () => {
    show("/playbooks/settings");
    const overview = await screen.findByRole("region", { name: "Settings" });
    expect(within(overview).getByRole("link", { name: "Projects" })).toHaveAttribute("href", "/playbooks/projects");
    expect(within(overview).getByRole("link", { name: "Jobs" })).toHaveAttribute("href", "/playbooks/jobs");
    expect(within(overview).getByRole("heading", { name: "Execution environments" })).toBeInTheDocument();
    expect(within(overview).getByRole("heading", { name: "Target sets" })).toBeInTheDocument();
    expect(within(overview).getByRole("heading", { name: "Assignments" })).toBeInTheDocument();
    expect(within(overview).queryByRole("heading", { name: "Service principals" })).toBeNull();
    expect(within(overview).getByRole("link", { name: "Execution environments" })).toHaveAttribute("href", "/playbooks/settings/execution-environments");
    expect(within(overview).getByRole("link", { name: "Target sets" })).toHaveAttribute("href", "/playbooks/settings/target-sets");
    expect(within(overview).getByRole("link", { name: "Assignments" })).toHaveAttribute("href", "/playbooks/settings/assignments");
    expect(within(overview).queryByRole("link", { name: "Open Service principals" })).toBeNull();
    expect(screen.queryByRole("button", { name: i18n.t("refresh") })).not.toBeInTheDocument();
    expect(within(overview).getAllByRole("link")).toHaveLength(5);
    const nav = screen.getByRole("navigation", { name: "Playbook sections" });
    expect(within(nav).getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  });
  it("offers only the settings surfaces the user can read", async () => {
    show("/playbooks/settings", readable(["PLAYBOOK_TARGET_SET"]));
    const overview = await screen.findByRole("region", { name: "Settings" });
    expect(within(overview).getByRole("link", { name: "Target sets" })).toBeInTheDocument();
    expect(within(overview).queryByRole("link", { name: "Execution environments" })).toBeNull();
    // A surface the caller cannot open renders no card at all, not a placeholder.
    expect(within(overview).getAllByRole("link")).toHaveLength(1);
  });
  it("returns to the editor through its live return flow", async () => {
    window.sessionStorage.clear();
    const state = startTargetSetReturnFlow("/playbooks/jobs/job-1/edit", { form: { name: "Draft" } }, { labelKey: TARGET_SET_RETURN_LABELS.job });
    show("/playbooks/settings/target-sets", undefined, state);
    expect(await screen.findByRole("link", { name: "Back to the job" })).toHaveAttribute("href", "/playbooks/jobs/job-1/edit");
    expect(JSON.parse(screen.getByTestId("route-state").textContent ?? "null")).toEqual(state);
  });
  it("carries the live return flow from the list into target-set create", async () => {
    window.sessionStorage.clear();
    const state = startTargetSetReturnFlow("/playbooks/jobs/job-1/edit", { form: { name: "Draft" } }, { labelKey: TARGET_SET_RETURN_LABELS.job });
    show("/playbooks/settings/target-sets", undefined, state);
    fireEvent.click((await screen.findAllByRole("button", { name: "Create" }))[0]!);
    await waitFor(() => expect(screen.getByTestId("route-location")).toHaveTextContent("/playbooks/settings/target-sets/new"));
    expect(JSON.parse(screen.getByTestId("route-state").textContent ?? "null")).toEqual(state);
  });
  it("ignores a foreign return destination behind a reference", async () => {
    window.sessionStorage.clear();
    const state = startTargetSetReturnFlow("/playbooks/jobs/job-1/edit", {}, { labelKey: TARGET_SET_RETURN_LABELS.job });
    const flowId = state.targetSetReturnFlow.flowId;
    window.sessionStorage.setItem(`piping.target-set-return-flow:${flowId}`, JSON.stringify({ returnHref: "https://foreign.example/playbooks/jobs", labelKey: TARGET_SET_RETURN_LABELS.job, targetSetId: "", draft: {} }));
    show("/playbooks/settings/target-sets", undefined, state);
    expect(await screen.findByRole("navigation", { name: "Settings sections" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Back to the job" })).toBeNull();
  });
  it("does not offer a return or forward a consumed flow", async () => {
    window.sessionStorage.clear();
    const state = startTargetSetReturnFlow("/playbooks/jobs/job-1/edit", {}, { labelKey: TARGET_SET_RETURN_LABELS.job });
    consumeTargetSetReturnFlow(state);
    show("/playbooks/settings/target-sets", undefined, state);
    expect(await screen.findByRole("navigation", { name: "Settings sections" })).toBeInTheDocument();
    expect(screen.queryByRole("link", { name: "Back to the job" })).toBeNull();
    fireEvent.click((await screen.findAllByRole("button", { name: "Create" }))[0]!);
    await waitFor(() => expect(screen.getByTestId("route-location")).toHaveTextContent("/playbooks/settings/target-sets/new"));
    expect(JSON.parse(screen.getByTestId("route-state").textContent ?? "null")).toBeNull();
  });
  it("highlights the routed settings surface, not the first readable one", async () => {
    show("/playbooks/settings/target-sets", readable(["PLAYBOOK_TARGET_SET", "PLAYBOOK_EXECUTION_ENVIRONMENT"]));
    const setup = await screen.findByRole("navigation", { name: "Settings sections" });
    expect(within(setup).getByRole("link", { name: "Target Sets" })).toHaveAttribute("aria-current", "page");
    expect(within(setup).getByRole("link", { name: "Execution Environments" })).not.toHaveAttribute("aria-current");
    expect(within(screen.getByRole("navigation", { name: "Playbook sections" })).getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
  });
  it("keeps the Settings tab and the routed surface highlighted across history", async () => {
    show("/playbooks/settings/target-sets", readable(["PLAYBOOK_TARGET_SET"]));
    expect(within(await screen.findByRole("navigation", { name: "Settings sections" })).getByRole("link", { name: "Target Sets" })).toHaveAttribute("aria-current", "page");
    expect(within(screen.getByRole("navigation", { name: "Playbook sections" })).getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    expect(screen.queryByRole("link", { name: "Execution Environments" })).toBeNull();
    fireEvent.click(within(screen.getByRole("navigation", { name: "Playbook sections" })).getByRole("link", { name: "Settings" }));
    await waitFor(() => expect(screen.getByTestId("route-location")).toHaveTextContent("/playbooks/settings"));
    expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull();
    expect(within(screen.getByRole("navigation", { name: "Playbook sections" })).getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("button", { name: "History back" }));
    await waitFor(() => expect(within(screen.getByRole("navigation", { name: "Settings sections" })).getByRole("link", { name: "Target Sets" })).toHaveAttribute("aria-current", "page"));
    expect(within(screen.getByRole("navigation", { name: "Playbook sections" })).getByRole("link", { name: "Settings" })).toHaveAttribute("aria-current", "page");
    fireEvent.click(screen.getByRole("button", { name: "History forward" }));
    await waitFor(() => expect(screen.queryByRole("navigation", { name: "Settings sections" })).toBeNull());
  });
  it("shows a failed jobs request with a retry action", async () => {
    mock.jobs.mockRejectedValue(new Error("unavailable"));
    show("/playbooks/jobs");
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /retry/i })).toBeInTheDocument();
  });
  it("offers empty-state templates and one create action with CREATE permission", async () => {
    show("/playbooks/settings/target-sets");
    expect(await screen.findByText("No target sets yet.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Active hosts with an address" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "All hosts" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Pick hosts manually" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create" })).toBeVisible();
  });
  it("hides empty-state templates and create without CREATE permission", async () => {
    show("/playbooks/settings/target-sets", readable(["PLAYBOOK_TARGET_SET"]));
    expect(await screen.findByText("No target sets yet.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Active hosts with an address" })).toBeNull();
    expect(screen.queryByRole("button", { name: /^Create$/ })).toBeNull();
  });
  it("opens section help with purpose, related sections and documentation", async () => {
    show("/playbooks/projects");
    expect(await screen.findByText("Ops project")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Section help" }));
    expect(await screen.findByText(i18n.t("playbooks.page.projects.description"))).toBeInTheDocument();
    expect(screen.getByText("Related sections: Jobs.")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: /Documentation/ })).toHaveAttribute("href", "https://piping.space/en/docs/repositories");
  });
  it("keeps the section help trigger keyboard focusable", async () => {
    show("/playbooks/schedules");
    const trigger = await screen.findByRole("button", { name: "Section help" });
    trigger.focus();
    expect(trigger).toHaveFocus();
    expect(trigger).toBeEnabled();
  });
  it("explains an empty section and offers one create action", async () => {
    mock.jobs.mockResolvedValue(list());
    show("/playbooks/jobs");
    expect(await screen.findByText("No job templates yet.")).toBeInTheDocument();
    expect(screen.getByText(/A job combines a project, an entrypoint/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create" })).toBeVisible();
  });
  it.each([
    ["PLAYBOOK_PROJECT", "projects"],
    ["PLAYBOOK_JOB_TEMPLATE", "job-templates"],
    ["PLAYBOOK_TARGET_SET", "target-sets"],
  ] as const)("keeps only the accessible destination in Settings for %s", async (resource, tab) => {
    show("/playbooks/settings", readable([resource]));
    const nav = await screen.findByRole("navigation", { name: "Playbook sections" });
    expect(within(nav).getByRole("link", { name: "Settings" })).toHaveAttribute("href", "/playbooks/settings");
    const overview = await screen.findByRole("region", { name: "Settings" });
    expect(within(overview).getByRole("link")).toHaveAttribute("href", PLAYBOOK_TAB_ROUTES[tab]);
  });
  it("seeds the job template filter from the canonical URL search parameter", async () => {
    show("/playbooks/jobs?search=Deploy");
    expect(await screen.findByText("Deploy job")).toBeInTheDocument();
    await waitFor(() => expect(mock.jobs).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: "Deploy", offset: 0 }),
    ));
    expect(screen.getByRole("textbox", { name: "Search job templates by name" })).toHaveValue("Deploy");
  });
  it("sends no search filter when the jobs URL carries none", async () => {
    show("/playbooks/jobs");
    await waitFor(() => expect(mock.jobs).toHaveBeenCalled());
    expect(mock.jobs.mock.lastCall?.[0]).toEqual(expect.objectContaining({ limit: 100, offset: 0 }));
    expect(mock.jobs.mock.lastCall?.[0].search).toBeUndefined();
  });
  it("seeds the execution environment filter from the canonical URL search parameter", async () => {
    show("/playbooks/settings/execution-environments?search=Podman");
    await waitFor(() => expect(mock.environments).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: "Podman", offset: 0 }),
    ));
    expect(screen.getByRole("textbox", { name: "Search execution environments by name" })).toHaveValue("Podman");
  });
  it("seeds the schedule list and shows the term in its toolbar", async () => {
    show("/playbooks/schedules?search=Nightly");
    await waitFor(() => expect(mock.schedules).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: "Nightly", offset: 0 }),
    ));
    expect(screen.getByRole("textbox", { name: "Search schedules by name" })).toHaveValue("Nightly");
  });
  it("seeds the target set list and shows the term in its toolbar", async () => {
    show("/playbooks/settings/target-sets?search=Edge");
    await waitFor(() => expect(mock.targets).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: "Edge", offset: 0 }),
    ));
    expect(screen.getByRole("textbox", { name: "Search target sets by name" })).toHaveValue("Edge");
  });
  it("seeds the assignment list and shows the term in its toolbar", async () => {
    show("/playbooks/settings/assignments?search=Nightly");
    await waitFor(() => expect(mock.assignments).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: "Nightly", offset: 0 }),
    ));
    expect(screen.getByRole("textbox", { name: "Search assignments by name" })).toHaveValue("Nightly");
  });
});

/**
 * The tab strip reads `PLAYBOOK_TABS` with each tab's fixed-surface entry gate.
 * The two personas differ only in capability scope, so this fails if the page
 * goes back to a bare `can("READ", resource)` with the default `any` scope:
 * an any-scope-only reader would then be offered tabs the routed page refuses.
 */
function playbookGrants(scope: "any" | "entry"): PermissionsValue {
  const resources = PLAYBOOK_TABS.map((definition) => definition.tab);
  const resourceNames = [
    "PLAYBOOK_PROJECT",
    "PLAYBOOK_JOB_TEMPLATE",
    "PLAYBOOK_EXECUTION_ENVIRONMENT",
    "PLAYBOOK_RUN_GROUP",
    "PLAYBOOK_TARGET_SET",
    "PLAYBOOK_ASSIGNMENT",
    "PLAYBOOK_SCHEDULE",
  ];
  const can = (action: string, resource: string, requested?: string) =>
    action === "READ" &&
    resourceNames.includes(resource) &&
    (requested ?? "any") === scope;
  return {
    roles: [],
    userId: null,
    scopeKey: `test:playbooks:${scope}:${resources.length}`,
    isAdmin: false,
    can,
    canAny: (resource: string, actions: readonly string[], requested?: string) =>
      actions.some((action) => can(action, resource, requested)),
    hasRole: () => false,
  };
}

describe("operator catalog", () => {
  const entry = {
    id: job.id, project_id: project.id, template_id: job.id, name: job.name,
    source: "editable", configuration: { status: "configured" }, revision: { id: "revision-1" },
  };

  it("launches a configured native catalogue job from one confirmation without auto-start", async () => {
    const nativeJob = { ...job, inventory: { kind: "native" as const, sources: ["inventory.ini"] } };
    const nativeEntry = { ...entry, template_id: job.id, revision: { id: "revision-1" } };
    mock.catalog.mockResolvedValue(list([nativeEntry]));
    mock.getJob.mockResolvedValue(nativeJob);
    mock.launch.mockResolvedValue({ run_group: { id: "group-native" }, runs: [] });
    show(`/playbooks/catalog?source=own&item=${job.id}&prepare=revision-1`);
    const dialog = await screen.findByRole("dialog");
    const launch = await within(dialog).findByRole("button", { name: i18n.t("playbooks.launchDraft.launch") });
    expect(launch).toBeEnabled();
    expect(within(dialog).getByText(i18n.t("playbooks.launchDraft.currentRevision"))).toBeVisible();
    expect(await within(dialog).findByText("Packaged Ansible")).toBeVisible();
    expect(mock.launch).not.toHaveBeenCalled();
    fireEvent.click(launch);
    await waitFor(() => expect(mock.launch).toHaveBeenCalledWith(job.id, {}));
    await waitFor(() => expect(screen.getByTestId("route-location")).toHaveTextContent("group=group-native"));
  });

  it("keeps custom jobs reachable after the addressed built-in request is denied", async () => {
    mock.catalog.mockImplementation(({ source }) => source === "builtin"
      ? Promise.reject(new ApiError({ status: 403, message: "private backend detail" }))
      : Promise.resolve(list([entry])));
    show("/playbooks/catalog", playbookGrants("any"));
    expect(await screen.findByText(i18n.t("playbooks.catalog.denied"))).toBeVisible();
    expect(screen.queryByText("private backend detail")).not.toBeInTheDocument();
    const own = screen.getByRole("tab", { name: i18n.t("playbooks.catalog.own") });
    fireEvent.keyDown(own, { key: "Enter" });
    await waitFor(() => expect(own).toHaveAttribute("aria-selected", "true"));
    fireEvent.click(await screen.findByRole("button", { name: /Deploy job/ }));
    const card = await screen.findByRole("region", { name: job.name });
    expect(within(card).getByText(i18n.t("playbooks.catalog.noExecute"))).toBeVisible();
    expect(within(card).queryByRole("button", { name: i18n.t("playbooks.catalog.prepare") })).not.toBeInTheDocument();
    expect(within(card).queryByRole("link", { name: i18n.t("playbooks.catalog.editJob") })).not.toBeInTheDocument();
    expect(mock.getJob).not.toHaveBeenCalled();
  });

  it("retries a failed list and refuses to substitute a newer revision in preparation", async () => {
    mock.catalog.mockRejectedValueOnce(new ApiError({ status: 503, message: "private backend detail" }));
    mock.catalog.mockResolvedValue(list([entry]));
    mock.getProject.mockResolvedValue({ ...project, current_revision_id: "revision-2" });
    show("/playbooks/catalog?source=own");
    expect(await screen.findByText(i18n.t("playbooks.catalog.loadFailed"))).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("retry") }));
    fireEvent.click(await screen.findByRole("button", { name: /Deploy job/ }));
    fireEvent.click(within(await screen.findByRole("region", { name: job.name })).getByRole("button", { name: i18n.t("playbooks.catalog.prepare") }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("playbooks.catalog.revisionChanged"));
    const form = screen.getByRole("dialog");
    expect(within(form).queryByText("revision-2")).not.toBeInTheDocument();
    expect(within(form).queryByRole("button", { name: i18n.t("playbooks.launchDraft.launch") })).not.toBeInTheDocument();
    expect(mock.getJob).toHaveBeenCalledWith(job.id, expect.any(AbortSignal));
    expect(mock.getProject).toHaveBeenCalledWith(project.id, expect.any(AbortSignal));
    expect(mock.getSchema).not.toHaveBeenCalled();
    expect(mock.preview).not.toHaveBeenCalled();
    expect(mock.launch).not.toHaveBeenCalled();
  });

  it("does not show inline parameters if addressed revision Read was revoked", async () => {
    mock.catalog.mockResolvedValue(list([entry]));
    mock.getJob.mockResolvedValue({ ...job, vars_schema: { kind: "inline", schema: {
      type: "object", properties: { confidential: { type: "string", title: "Hidden parameter" } },
    } } });
    mock.getSchema.mockRejectedValue(new ApiError({ status: 403, message: "private backend detail" }));
    show(`/playbooks/catalog?source=own&item=${job.id}&prepare=revision-1`);
    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t("playbooks.catalog.noLongerVisible"));
    expect(mock.getSchema).toHaveBeenCalledWith(job.id, { expectedRevisionId: "revision-1", signal: expect.any(AbortSignal) });
    expect(screen.queryByText("private backend detail")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /Hidden parameter/ })).not.toBeInTheDocument();
    expect(mock.preview).not.toHaveBeenCalled();
  });

  it.each([409, 200])("keeps the selected revision when the schema response disagrees (%s)", async (status) => {
    const varsSource = { kind: "project_file", path: "vars.json" };
    mock.catalog.mockResolvedValue(list([entry]));
    mock.getJob.mockResolvedValue({ ...job, vars_schema: varsSource });
    if (status === 409) mock.getSchema.mockRejectedValue(new ApiError({ status, message: "private backend detail" }));
    else mock.getSchema.mockResolvedValue({ source: varsSource, project_revision_id: "revision-2", schema: {
      type: "object", properties: { new_field: { type: "string", title: "New revision field" } },
    } });
    show(`/playbooks/catalog?source=own&item=${job.id}&prepare=revision-1`);
    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t("playbooks.catalog.revisionChanged"));
    expect(mock.getSchema).toHaveBeenCalledWith(job.id, { expectedRevisionId: "revision-1", signal: expect.any(AbortSignal) });
    expect(screen.queryByRole("textbox", { name: /New revision field/ })).not.toBeInTheDocument();
    expect(mock.preview).not.toHaveBeenCalled();
    expect(mock.launch).not.toHaveBeenCalled();
  });

  it("requires another Prepare click to use a revision different from the return context", async () => {
    mock.catalog.mockResolvedValue(list([{ ...entry, revision: { id: "revision-2" } }]));
    mock.getProject.mockResolvedValue({ ...project, current_revision_id: "revision-2" });
    mock.getSchema.mockResolvedValue({ source: { kind: "none" }, project_revision_id: "revision-2" });
    show(`/playbooks/catalog?source=own&item=${job.id}&prepare=revision-1`);
    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t("playbooks.catalog.prepareAgain"));
    expect(mock.getSchema).not.toHaveBeenCalled();
    fireEvent.click(within(screen.getByRole("region", { name: job.name })).getByRole("button", { name: i18n.t("playbooks.catalog.prepare") }));
    expect(await within(screen.getByRole("dialog")).findByText("Current revision")).toBeVisible();
    expect(within(screen.getByRole("dialog")).queryByText("revision-2")).not.toBeInTheDocument();
    expect(mock.getSchema).toHaveBeenCalledExactlyOnceWith(job.id, { expectedRevisionId: "revision-2", signal: expect.any(AbortSignal) });
    expect(screen.getByTestId("route-location")).toHaveTextContent("prepare=revision-2");
    expect(mock.launch).not.toHaveBeenCalled();
  });

  it("passes only the selected job to history and refuses a malformed filter", async () => {
    const templateId = "00000000-0000-4000-8000-000000000218";
    const view = show(`/playbooks/runs?template=${templateId}`);
    await waitFor(() => expect(mock.runs).toHaveBeenCalledWith(expect.objectContaining({ template_id: templateId })));
    expect(screen.getByText(i18n.t("playbooks.catalog.historyFiltered"))).toBeVisible();
    view.unmount();
    mock.runs.mockClear();

    show("/playbooks/runs?template=not-a-job");
    expect(screen.getByText(i18n.t("playbooks.catalog.historyInvalidFilter"))).toBeVisible();
    expect(mock.runs).not.toHaveBeenCalled();
  });
});

/** Accessible name of a tab: the label key its owner declares. */
function tabLabel(tab: PlaybooksTab): string {
  const definition = PLAYBOOK_TABS.find((candidate) => candidate.tab === tab);
  if (!definition) throw new Error(`No playbook tab definition for ${tab}`);
  return i18n.t(definition.labelKey);
}

describe("automation tab strip gates", () => {
  it("offers no entry-gated tab to an any-scope-only reader", async () => {
    show("/playbooks/projects", playbookGrants("any"));
    const strip = await screen.findByRole("navigation", {
      name: i18n.t("playbooks.page.sectionsLabel"),
    });

    expect(within(strip).getAllByRole("link").map(link => link.getAttribute("href"))).toEqual([PLAYBOOK_TAB_ROUTES.catalog]);
    expect(screen.queryByRole("link", { name: tabLabel("projects") })).toBeNull();
    expect(screen.queryByRole("link", { name: tabLabel("settings") })).toBeNull();
    expect(screen.queryByRole("link", { name: tabLabel("execution-environments") })).toBeNull();
  });

  it("renders the permitted tabs and their routes for entry-scoped readers", async () => {
    show("/playbooks/settings/assignments", playbookGrants("entry"));
    const strip = await screen.findByRole("navigation", {
      name: i18n.t("playbooks.page.sectionsLabel"),
    });

    // Catalog keeps its any-scope gate, so an entry-scoped reader sees only the
    // entry-gated tabs and the settings section.
    expect(within(strip).getAllByRole("link").map(link => link.getAttribute("href"))).toEqual([
      PLAYBOOK_TAB_ROUTES.schedules,
      PLAYBOOK_TAB_ROUTES.runs,
      PLAYBOOK_TAB_ROUTES.settings,
    ]);

    const settingsStrip = screen.getByRole("navigation", {
      name: i18n.t("navItems.automationSetup"),
    });
    for (const tab of [
      "projects",
      "job-templates",
      "execution-environments",
      "target-sets",
      "assignments",
    ] as const) {
      expect(within(settingsStrip).getByRole("link", { name: tabLabel(tab) })).toHaveAttribute(
        "href",
        PLAYBOOK_TAB_ROUTES[tab],
      );
    }
    expect(within(settingsStrip).queryByRole("link", { name: /service principals/i })).toBeNull();
  });

  it("renders no settings overview for an any-scope-only reader", async () => {
    show("/playbooks/settings", playbookGrants("any"));
    await screen.findByRole("navigation", { name: i18n.t("playbooks.page.sectionsLabel") });

    expect(screen.queryAllByRole("region", { name: i18n.t("playbooks.page.settings") })).toHaveLength(0);
  });

  it("renders one settings overview card per granted surface for entry-scoped readers", async () => {
    show("/playbooks/settings", playbookGrants("entry"));
    const overview = await screen.findByRole("region", { name: i18n.t("playbooks.page.settings") });

    expect(within(overview).getAllByRole("link")).toHaveLength(5);
    const link = within(overview).getByRole("link", { name: i18n.t("playbooks.page.executionEnvironments.title") });
    expect(link).toHaveAttribute("href", PLAYBOOK_TAB_ROUTES["execution-environments"]);
    expect(within(link).getByRole("heading")).toBeInTheDocument();
  });
});
