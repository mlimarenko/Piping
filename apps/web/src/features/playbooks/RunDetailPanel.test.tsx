import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import "@/shared/i18n";

import { AllPermissions } from "@/test/permissions";
import { automationLaunchSpec } from "@/test/automationFixtures";
import { PermissionsContext, type PermissionsValue } from "@/shared/auth/permissionsContext";
import { searchAuditActors } from "@/features/audit/api";
import { RUN_GROUP_EVENTS_PAGE, RunDetailPanel } from "./RunDetailPanel";
import PlaybookTabViewer from "./PlaybookTabViewer";
import type { PlaybookTab } from "./playbookTabs";
import { OutputEndMarker } from "./components/run-detail/RunOutputView";
import { PhaseGlyph } from "./components/run-detail/RunStatusBar";
import { RunEventsPanel } from "./components/run-detail/RunEventsPanel";
import { RunRow } from "./components/run-detail/RunRow";
import { projectRevisionQueryKey } from "./projectFilesModel";
import type {
  PlaybookRun,
  PlaybookRunEvent,
  PlaybookRunGroupDetail,
  PlaybookRunStatus,
  ProjectRevision,
} from "./api";

const RUN_GROUP_DETAIL_LIMIT = 50_000;

vi.mock("@/features/audit/api", () => ({ searchAuditActors: vi.fn() }));

const playbookApiMock = vi.hoisted(() => ({
  cancelPlaybookRun: vi.fn(),
  cancelPlaybookRunGroup: vi.fn(),
  getPlaybookRun: vi.fn(),
  getPlaybookRunGroup: vi.fn(),
  getProject: vi.fn(),
  getProjectRevision: vi.fn(),
  getRunGroupConsole: vi.fn(),
  listPlaybookRunArtifacts: vi.fn(),
  listPlaybookRunEvents: vi.fn(),
  listPlaybookRunGroupEvents: vi.fn(),
}));

vi.mock("@/features/playbooks/api", () => ({
  cancelPlaybookRun: playbookApiMock.cancelPlaybookRun,
  cancelPlaybookRunGroup: playbookApiMock.cancelPlaybookRunGroup,
  getPlaybookRun: playbookApiMock.getPlaybookRun,
  getPlaybookRunGroup: playbookApiMock.getPlaybookRunGroup,
  getProject: playbookApiMock.getProject,
  getProjectRevision: playbookApiMock.getProjectRevision,
  getRunGroupConsole: playbookApiMock.getRunGroupConsole,
  listPlaybookRunArtifacts: playbookApiMock.listPlaybookRunArtifacts,
  listPlaybookRunEvents: playbookApiMock.listPlaybookRunEvents,
  listPlaybookRunGroupEvents: playbookApiMock.listPlaybookRunGroupEvents,
}));

function renderPanel(groupId = "group-1", selectedRunId: string | null = null) {
  const client = new QueryClient({
    defaultOptions: {
      queries: { retry: false },
      mutations: { retry: false },
    },
  });
  return render(
    <AllPermissions>
      <QueryClientProvider client={client}>
        <RunDetailPanel
          target={{ kind: "group", groupId }}
          selectedRunId={selectedRunId}
          playbookName="System update"
          visible
        />
      </QueryClientProvider>
    </AllPermissions>,
  );
}

async function openRunSection(name: string) {
  const button = await screen.findByRole("button", { name });
  if (button.getAttribute("aria-expanded") !== "true") fireEvent.click(button);
}

function run(index: number, overrides: Partial<PlaybookRun> = {}): PlaybookRun {
  return {
    attempt: 1,
    credential_account_kind: "none",
    credential_merge_policy: "auto",
    credential_resolution: {},
    id: `run-${index}`,
    metadata: {},
    hostname: `host-${index}`,
    queued_at: "2026-07-08T00:00:00Z",
    run_group_id: "group-1",
    source_id: `source-${index}`,
    source_kind: "device",
    status: "running",
    target_address: `10.0.0.${index}`,
    target_address_bound: true,
    target_id: `target-${index}`,
    target_kind: "connection_target",
    target_name: `Target ${index}`,
    timeout_seconds: 1800,
    ...overrides,
  };
}

function revision(projectId = "project-1", revisionId = "revision-1"): ProjectRevision {
  return {
    project_id: projectId,
    revision_id: revisionId,
    source_commit_oid: "c".repeat(40),
    tree_sha256: "0".repeat(64),
    created_at: "2026-11-09T20:55:00Z",
    entries: [],
  };
}

function groupDetail(  status: PlaybookRunStatus,
  runs: PlaybookRun[],
  overrides: Partial<PlaybookRunGroupDetail["run_group"]> = {},
): PlaybookRunGroupDetail {
  const failedRuns = runs.filter((item) => item.status === "failed").length;
  const timeoutRuns = runs.filter((item) => item.status === "timed_out").length;
  const canceledRuns = runs.filter((item) => item.status === "canceled").length;
  const succeededRuns = runs.filter((item) => item.status === "succeeded").length;
  const unreportedRuns = runs.filter((item) => item.status === "unreported").length;
  return {
    run_group: {
      canceled_runs: canceledRuns,
      created_at: "2026-07-08T00:00:00Z",
      failed_runs: failedRuns,
      id: "group-1",
      metadata: {},
      template_id: "job-1",
      launch_spec: automationLaunchSpec(),
      status,
      succeeded_runs: succeededRuns,
      timeout_runs: timeoutRuns,
      unreported_runs: unreportedRuns,
      total_runs: runs.length,
      dispatch_id: null,
      dispatch_attempt: 0,
      trigger_kind: "manual",
      updated_at: "2026-07-08T00:00:00Z",
      ...overrides,
    },
    runs,
  };
}

describe("RunDetailPanel empty grouped output", () => {
  it.each(["survives", "another-artifact", "empty", "error", "inactive"])("restores artifact preview focus within its run (%s)", async state => {
    const artifact = { id: "artifact-1", run_id: "run-1", name: "result.json", artifact_type: "result", content_type: "application/json", content_size_bytes: 2, content_json: {}, metadata: {}, created_at: "2026-07-08T00:00:00Z" };
    playbookApiMock.listPlaybookRunArtifacts.mockResolvedValue({ items: [artifact] });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const content = (active: boolean) => <AllPermissions><QueryClientProvider client={client}><RunEventsPanel run={run(1, { status: "succeeded" })} panelActive={active} pollPerRun={false} /></QueryClientProvider></AllPermissions>;
    const view = render(content(true));
    const opener = await screen.findByRole("button", { name: /result.json/ });
    fireEvent.click(opener);
    const dialog = await screen.findByRole("dialog", { name: "result.json" });
    if (state === "inactive") view.rerender(content(false));
    else if (state !== "survives") {
      if (state === "error") playbookApiMock.listPlaybookRunArtifacts.mockRejectedValue(new Error("query failed"));
      else playbookApiMock.listPlaybookRunArtifacts.mockResolvedValue({ items: state === "empty" ? [] : [{ ...artifact, id: "artifact-2", name: "other.json" }] });
      await act(async () => { await client.refetchQueries({ queryKey: ["playbooks", "run-artifacts", "run-1"] }); });
    }
    fireEvent.keyDown(dialog, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    if (state === "survives") await waitFor(() => expect(opener).toHaveFocus());
    else if (state === "inactive") expect(screen.getByRole("region", { name: "Run events" })).not.toHaveFocus();
    else await waitFor(() => expect(screen.getByRole("region", { name: "Run events" })).toHaveFocus());
    client.clear();
  });
  beforeEach(() => {
    playbookApiMock.cancelPlaybookRun.mockReset();
    playbookApiMock.cancelPlaybookRunGroup.mockReset();
    playbookApiMock.getPlaybookRun.mockReset();
    playbookApiMock.getPlaybookRunGroup.mockReset();
    playbookApiMock.getProject.mockReset();
    playbookApiMock.getProjectRevision.mockReset();
    playbookApiMock.getProjectRevision.mockResolvedValue(revision());
    playbookApiMock.getRunGroupConsole.mockReset();
    playbookApiMock.getRunGroupConsole.mockResolvedValue({ dispatch_id: null, dispatch_attempt: 0, chunks: [], next_sequence: 0, complete: false });
    playbookApiMock.listPlaybookRunArtifacts.mockReset();
    playbookApiMock.listPlaybookRunEvents.mockReset();
    playbookApiMock.listPlaybookRunGroupEvents.mockReset();

    playbookApiMock.cancelPlaybookRun.mockResolvedValue({});
    playbookApiMock.cancelPlaybookRunGroup.mockResolvedValue({});
    playbookApiMock.listPlaybookRunArtifacts.mockResolvedValue({ items: [] });
    playbookApiMock.listPlaybookRunEvents.mockResolvedValue({ items: [] });
    playbookApiMock.listPlaybookRunGroupEvents.mockResolvedValue({
      items: [],
      total: 0,
      limit: 1000,
      offset: 0,
    });
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("shows the recorded initiator and scheduled trigger without exposing diagnostic IDs in the header", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", [], {
      trigger_kind: "schedule", requested_by_user_id: "owner-id", finished_at: "2026-07-08T00:01:00Z",
    }));
    vi.mocked(searchAuditActors).mockResolvedValue([{ id: "owner-id", label: "Schedule owner" }]);
    renderPanel();
    const header = (await screen.findByText("Schedule owner")).closest("header")!;
    expect(searchAuditActors).toHaveBeenCalledWith({ search: "owner-id", limit: 1 });
    expect(within(header).getByText("Scheduled")).toBeVisible();
    expect(header).not.toHaveTextContent("owner-id");
    await openRunSection("Run details");
    expect(screen.getByText("owner-id")).toBeVisible();
    expect(screen.getByText("Finished at").parentElement?.querySelector("time")).toHaveAttribute("datetime", "2026-07-08T00:01:00Z");
  });

  it("only attributes an exact service identity and drops the name when audit access is withdrawn", async () => {
    const permissions: PermissionsValue = { roles: [], userId: "reader", scopeKey: "reader", isAdmin: false,
      can: () => true, canAny: () => false, hasRole: () => false };
    const client = new QueryClient();
    const show = (value: PermissionsValue) => <PermissionsContext.Provider value={value}>
      <QueryClientProvider client={client}><RunDetailPanel target={{ kind: "group", groupId: "group-1" }} /></QueryClientProvider>
    </PermissionsContext.Provider>;
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", [], {
      trigger_kind: "event", service_principal_id: "service-id",
    }));
    vi.mocked(searchAuditActors).mockResolvedValue([{ id: "service-id", label: "Inventory service" }]);
    const view = render(show(permissions));
    expect(await screen.findByText("Inventory service")).toBeVisible();
    expect(screen.getByText("Service account")).toBeVisible();
    view.rerender(show({ ...permissions, can: action => action === "READ" }));
    expect(screen.queryByText("Inventory service")).not.toBeInTheDocument();
    expect(screen.getByText("Name unavailable")).toBeVisible();
    expect(searchAuditActors).toHaveBeenCalledTimes(1);
  });

  it("does not mistake another search result or caller metadata for the initiator", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", [], {
      requested_by_user_id: "requester", metadata: { username: "Not the initiator" },
    }));
    vi.mocked(searchAuditActors).mockResolvedValue([{ id: "different", label: "Another account" }]);
    renderPanel();
    expect(await screen.findByText("Name unavailable")).toBeVisible();
    expect(screen.queryByText(/Another account|Not the initiator/)).not.toBeInTheDocument();
  });

  it("shows a partial failure and only the selected run's events", async () => {
    const succeeded = run(1, { status: "succeeded" });
    const failed = run(2, { status: "failed", exit_code: 3, error_message: "private diagnostic" });
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("failed", [succeeded, failed], { dispatch_attempt: 1 }));
    playbookApiMock.getPlaybookRun.mockResolvedValue(failed);
    const event = (id: string, runId: string | null, message: string, sequence: number) => ({
      id, run_id: runId, run_group_id: "group-1", event_sequence: sequence, event_kind: "stderr",
      event_type: "console_line", message, payload: {}, created_at: "2026-07-08T00:00:00Z",
    });
    playbookApiMock.listPlaybookRunEvents.mockResolvedValue({ items: [
      event("selected", failed.id, "Failed while checking the service", 1),
      event("group-only", null, "Group-only output", 2),
      event("sibling", succeeded.id, "Sibling output", 3),
    ], total: 3 });
    renderPanel("group-1", failed.id);
    expect(await screen.findByText("Partial failure")).toBeInTheDocument();
    expect(await screen.findByText("Failed while checking the service")).toBeInTheDocument();
    expect(screen.getByText("exit 3")).toBeInTheDocument();
    expect(screen.queryByText(failed.id, { exact: true })).not.toBeInTheDocument();
    await openRunSection("Run details");
    expect(screen.getByText(failed.id, { exact: true })).toBeVisible();
    expect(screen.queryByText("Group-only output")).not.toBeInTheDocument();
    expect(screen.queryByText("Sibling output")).not.toBeInTheDocument();
    expect(screen.queryByText("private diagnostic")).not.toBeInTheDocument();
    expect(playbookApiMock.getPlaybookRun).toHaveBeenCalledWith(failed.id, expect.any(AbortSignal));
    expect(playbookApiMock.listPlaybookRunGroupEvents).not.toHaveBeenCalled();
    expect(playbookApiMock.getRunGroupConsole).not.toHaveBeenCalled();
  });

  it.each(["known", "foreign"])("does not fetch an alternate journal when the requested run is unavailable (%s)", async mode => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", [run(1, { status: "succeeded" })]));
    playbookApiMock.getPlaybookRun.mockRejectedValue(new Error("addressed Read denied"));
    renderPanel("group-1", mode === "known" ? "run-1" : "another-group-run");
    expect(await screen.findByText("This target's result is unavailable.")).toBeInTheDocument();
    expect(playbookApiMock.getPlaybookRun).toHaveBeenCalledTimes(mode === "known" ? 1 : 0);
    expect(playbookApiMock.listPlaybookRunEvents).not.toHaveBeenCalled();
    expect(playbookApiMock.listPlaybookRunArtifacts).not.toHaveBeenCalled();
    expect(playbookApiMock.listPlaybookRunGroupEvents).not.toHaveBeenCalled();
    expect(playbookApiMock.getRunGroupConsole).not.toHaveBeenCalled();
  });

  it("explains the worker refusal without exposing its diagnostic or opening runner output", async () => {
    const refused = run(1, { status: "failed", error_message: "private setup diagnostic" });
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue({
      ...groupDetail("failed", [refused], { metadata: { pre_dispatch_refusal: "credentials_unavailable" } }),
      pre_dispatch_refusal: "access_denied",
    });
    renderPanel();
    expect(await screen.findByText("Not dispatched")).toBeInTheDocument();
    expect(screen.getByText("The execution owner did not have the required permissions when the run was prepared.")).toBeInTheDocument();
    expect(screen.queryByText("private setup diagnostic")).not.toBeInTheDocument();
    expect(playbookApiMock.getRunGroupConsole).not.toHaveBeenCalled();
    expect(playbookApiMock.listPlaybookRunGroupEvents).not.toHaveBeenCalled();
  });

  it("waits for compact membership and keeps the selected run when Run Read is lost", async () => {
    const child = run(1, { status: "succeeded" });
    const group = groupDetail("succeeded", [child]);
    let resolveGroup!: (value: PlaybookRunGroupDetail) => void;
    playbookApiMock.getPlaybookRunGroup.mockReturnValueOnce(new Promise<PlaybookRunGroupDetail>(resolve => { resolveGroup = resolve; })).mockResolvedValue(group);
    playbookApiMock.getPlaybookRun.mockResolvedValue(child);
    const tab: PlaybookTab = {
      id: "group-1", groupId: "group-1", target: { kind: "seed", groupId: "group-1", runs: [child] },
      playbookName: "System update", hostSummary: child.hostname, phase: "queued", startedAt: child.queued_at,
    };
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const show = (permissions: PermissionsValue) => <PermissionsContext.Provider value={permissions}>
      <QueryClientProvider client={client}><PlaybookTabViewer tab={tab} /></QueryClientProvider>
    </PermissionsContext.Provider>;
    const owner: PermissionsValue = { roles: [], userId: "operator", scopeKey: "with-run-read", isAdmin: false,
      can: action => action === "READ", canAny: () => false, hasRole: () => false };
    const view = render(show(owner));
    await waitFor(() => expect(playbookApiMock.getPlaybookRunGroup).toHaveBeenCalled());
    expect(screen.getAllByText(/loading/i).length).toBeGreaterThan(0);
    expect(screen.queryByText("This target's result is unavailable.")).not.toBeInTheDocument();
    expect(playbookApiMock.getPlaybookRun).not.toHaveBeenCalled();
    act(() => { resolveGroup(group); });
    fireEvent.click(await screen.findByRole("button", { name: child.target_name ?? child.hostname }));
    await waitFor(() => expect(playbookApiMock.getPlaybookRun).toHaveBeenCalledWith(child.id, expect.any(AbortSignal)));
    await openRunSection("Run details");
    expect(await screen.findByText(child.id, { exact: true })).toBeVisible();
    playbookApiMock.listPlaybookRunGroupEvents.mockClear();
    playbookApiMock.getRunGroupConsole.mockClear();
    view.rerender(show({ ...owner, scopeKey: "group-read-only", can: (action, resource) => action === "READ" && resource !== "PLAYBOOK_RUN" }));
    expect(await screen.findByText("This target's result is unavailable.")).toBeInTheDocument();
    expect(screen.queryByText(child.id, { exact: true })).not.toBeInTheDocument();
    expect(playbookApiMock.listPlaybookRunGroupEvents).not.toHaveBeenCalled();
    expect(playbookApiMock.getRunGroupConsole).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Group log" }));
    await waitFor(() => expect(playbookApiMock.listPlaybookRunGroupEvents).toHaveBeenCalled());
    client.clear();
  });

  it("shows a persisted ingest receipt in a completed group without a live event", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", [run(1, { status: "succeeded" })]));
    playbookApiMock.listPlaybookRunGroupEvents.mockResolvedValue({ items: [{
      id: "receipt-1", run_id: "run-1", run_group_id: "group-1", event_sequence: 1,
      event_kind: "result", event_type: "collected_facts_ingest_verified", server_verified_ingest: true,
      created_at: "2026-07-08T00:00:00Z", payload: {
        connection_target_id: "11111111-1111-4111-8111-111111111111",
        inventory_id: "22222222-2222-4222-8222-222222222222", inventory_kind: "device",
        observed_at: "2026-07-08T00:00:00Z", collection_origin: "source_reported",
        groups: [{ group: "serial", collection: { status: "partial", reason: "permission_denied" }, write: { status: "success", reason: null, updated: 1, skipped: 0 } }],
      },
    }], total: 1, limit: 1000, offset: 0 });
    renderPanel();
    expect(await screen.findByText("Collection · source-reported")).toBeInTheDocument();
    expect(screen.getByText(/Partial · Permission denied/)).toBeInTheDocument();
    expect(screen.getByText("Write · server-recorded")).toBeInTheDocument();
  });

  it("keeps the launch revision, commit and successful sync in run details", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", [run(1, { status: "succeeded" })], {
      launch_spec: automationLaunchSpec({ project_id: "project-9", revision_id: "revision-9", tree_sha256: "a".repeat(64), image_digest: `sha256:${"b".repeat(64)}` }),
    }));
    playbookApiMock.getProjectRevision.mockResolvedValue(revision("project-9", "revision-9"));
    renderPanel();
    await waitFor(() => expect(playbookApiMock.getProjectRevision).toHaveBeenCalledWith("project-9", "revision-9"));
    expect(screen.queryByText("c".repeat(8), { exact: true })).not.toBeInTheDocument();
    expect(screen.queryByText("revision-9")).not.toBeInTheDocument();
    await openRunSection("Run details");
    const source = await screen.findByRole("region", { name: "Git source" });
    expect(playbookApiMock.getProject).not.toHaveBeenCalled();
    expect(within(source).getByText("revision-9")).toBeInTheDocument();
    expect(within(source).getByText("c".repeat(40))).toBeInTheDocument();
    expect(within(source).getByText("a".repeat(64))).toBeInTheDocument();
    expect(within(source).getByText(`sha256:${"b".repeat(64)}`)).toBeInTheDocument();
    expect(within(source).queryByText("Pin commit")).not.toBeInTheDocument();
    expect(within(source).getByText("Last successful sync").parentElement?.querySelector("time"))
      .toHaveAttribute("datetime", "2026-11-09T20:55:00Z");
  });

  it("reports an unreadable run revision neutrally without claiming a Git source or substituting one", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", []));
    playbookApiMock.getProjectRevision.mockRejectedValue(new Error("private upstream diagnostic"));
    renderPanel();
    await openRunSection("Run details");
    const source = await screen.findByRole("region", { name: "Run source" });
    expect(await within(source).findByRole("alert")).toHaveTextContent("The source revision could not be read. No other revision is substituted.");
    expect(within(source).getByText("revision-1")).toBeInTheDocument();
    expect(within(source).queryByText("Pin commit")).not.toBeInTheDocument();
    expect(within(source).queryByText("0".repeat(64))).not.toBeInTheDocument();
    expect(within(source).queryByText(`sha256:${"1".repeat(64)}`)).not.toBeInTheDocument();
    expect(within(source).queryByText("Unavailable")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Git source" })).not.toBeInTheDocument();
    expect(within(source).getByRole("button", { name: "Retry" })).toBeInTheDocument();
    expect(playbookApiMock.getProjectRevision).toHaveBeenCalledTimes(1);
    expect(playbookApiMock.getProjectRevision).toHaveBeenCalledWith("project-1", "revision-1");
    expect(playbookApiMock.getProject).not.toHaveBeenCalled();
    expect(screen.queryByText("private upstream diagnostic")).not.toBeInTheDocument();
  });

  it.each(["PLAYBOOK_PROJECT", "PLAYBOOK_PROJECT_REVISION"])("marks source details restricted without a request when the role lacks %s read", async (missing) => {
    const permissions: PermissionsValue = {
      roles: [], userId: null, scopeKey: "test-fixture", isAdmin: false,
      can: (action, type) => action === "READ" && type !== missing && (type === "PLAYBOOK_RUN_GROUP" || type === "PLAYBOOK_PROJECT" || type === "PLAYBOOK_PROJECT_REVISION"),
      canAny: () => false,
      hasRole: () => false,
    };
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", []));
    render(<PermissionsContext.Provider value={permissions}><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <RunDetailPanel target={{ kind: "group", groupId: "group-1" }} visible />
    </QueryClientProvider></PermissionsContext.Provider>);
    await openRunSection("Run details");
    const source = await screen.findByRole("region", { name: "Run source" });
    expect(within(source).getByText("Source details are not available to your role.")).toBeInTheDocument();
    expect(within(source).getByText("revision-1")).toBeInTheDocument();
    expect(within(source).queryByText("0".repeat(64))).not.toBeInTheDocument();
    expect(within(source).queryByText(`sha256:${"1".repeat(64)}`)).not.toBeInTheDocument();
    expect(within(source).queryByText("Pin commit")).not.toBeInTheDocument();
    expect(within(source).queryByRole("alert")).not.toBeInTheDocument();
    expect(playbookApiMock.getProjectRevision).not.toHaveBeenCalled();
    expect(playbookApiMock.getProject).not.toHaveBeenCalled();
  });

  it("masks cached Git detail when the source read permission is revoked on the same component", async () => {
    const allowAll: PermissionsValue = {
      roles: ["admin"], userId: "test-allow-all", scopeKey: "test:allow-all", isAdmin: true,
      can: () => true, canAny: () => true, hasRole: () => true,
    };
    const restricted: PermissionsValue = {
      roles: [], userId: null, scopeKey: "test-fixture", isAdmin: false,
      can: (action, type) => action === "READ" && (type === "PLAYBOOK_RUN_GROUP" || type === "PLAYBOOK_PROJECT"),
      canAny: () => false,
      hasRole: () => false,
    };
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", []));
    playbookApiMock.getProjectRevision.mockResolvedValue(revision());
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (permissions: PermissionsValue) => (
      <PermissionsContext.Provider value={permissions}>
        <QueryClientProvider client={client}>
          <RunDetailPanel target={{ kind: "group", groupId: "group-1" }} visible />
        </QueryClientProvider>
      </PermissionsContext.Provider>
    );
    const result = render(view(allowAll));
    await openRunSection("Run details");
    expect(await screen.findByText("c".repeat(40))).toBeInTheDocument();
    expect(screen.getByText("Last successful sync").parentElement?.querySelector("time"))
      .toHaveAttribute("datetime", "2026-11-09T20:55:00Z");
    expect(playbookApiMock.getProjectRevision).toHaveBeenCalledTimes(1);

    result.rerender(view(restricted));

    // The cache still holds the revision; masking must come from the permission
    // owner, not from losing the query data.
    expect(client.getQueryData(projectRevisionQueryKey("project-1", "revision-1"))).toBeDefined();
    await openRunSection("Run details");
    const source = await screen.findByRole("region", { name: "Run source" });
    expect(within(source).getByText("Source details are not available to your role.")).toBeInTheDocument();
    expect(within(source).getByText("revision-1")).toBeInTheDocument();
    expect(within(source).queryByText("c".repeat(40))).not.toBeInTheDocument();
    expect(within(source).queryByText("0".repeat(64))).not.toBeInTheDocument();
    expect(within(source).queryByText(`sha256:${"1".repeat(64)}`)).not.toBeInTheDocument();
    expect(within(source).queryByText("Pin commit")).not.toBeInTheDocument();
    expect(within(source).queryByText("Last successful sync")).not.toBeInTheDocument();
    expect(screen.queryByRole("region", { name: "Git source" })).not.toBeInTheDocument();
    expect(playbookApiMock.getProjectRevision).toHaveBeenCalledTimes(1);
    expect(playbookApiMock.getProject).not.toHaveBeenCalled();
  });

  it("keeps a manual revision without a Git commit out of the Git source block", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", []));
    playbookApiMock.getProjectRevision.mockResolvedValue({ ...revision(), source_commit_oid: null });
    renderPanel();
    await waitFor(() => expect(playbookApiMock.getProjectRevision).toHaveBeenCalled());
    expect(screen.queryByRole("region", { name: "Git source" })).not.toBeInTheDocument();
    await openRunSection("Run details");
    expect(await within(screen.getByRole("region", { name: "Run source" })).findByText("revision-1")).toBeInTheDocument();
    expect(playbookApiMock.getProject).not.toHaveBeenCalled();
  });

  it.each([
    ["PLAYBOOK_RUN", "group"], ["PLAYBOOK_RUN_GROUP", "individual"],
  ] as const)("does not treat %s READ as authority for %s requests or output", (resource, mode) => {
    const permissions: PermissionsValue = { roles: [], userId: null, scopeKey: "test-fixture", isAdmin: false, can: (action, type) => action === "READ" && type === resource, canAny: () => false, hasRole: () => false };
    render(<QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><PermissionsContext.Provider value={permissions}>
      <RunDetailPanel target={mode === "group" ? { kind: "group", groupId: "group-1" } : { kind: "seed", runs: [run(1)] }} visible />
    </PermissionsContext.Provider></QueryClientProvider>);
    expect(screen.getByRole("alert")).toHaveTextContent("Access denied");
    expect(playbookApiMock.getPlaybookRunGroup).not.toHaveBeenCalled();
    expect(playbookApiMock.getPlaybookRun).not.toHaveBeenCalled();
    expect(playbookApiMock.listPlaybookRunGroupEvents).not.toHaveBeenCalled();
    expect(playbookApiMock.listPlaybookRunEvents).not.toHaveBeenCalled();
    expect(playbookApiMock.listPlaybookRunArtifacts).not.toHaveBeenCalled();
  });

  it("does not show a false succeeded state before historical group details load", async () => {
    playbookApiMock.getPlaybookRunGroup.mockReturnValue(
      new Promise<PlaybookRunGroupDetail>(() => {}),
    );

    renderPanel();

    const panel = await screen.findByRole("region", { name: "Run detail" });
    expect(within(panel).queryByText("Pending")).not.toBeInTheDocument();
    expect(within(panel).getAllByText("Loading...").length).toBeGreaterThan(0);
    expect(within(panel).queryByText("Succeeded")).not.toBeInTheDocument();
    expect(
      within(panel).queryByText("Run is still active. Output has not arrived yet."),
    ).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
  });

  it("mounts the durable console for a terminal group with no host rows and disposes it when hidden", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", []));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const panel = (visible: boolean) => <AllPermissions><QueryClientProvider client={client}><RunDetailPanel target={{ kind: "group", groupId: "group-1" }} visible={visible} /></QueryClientProvider></AllPermissions>;
    const view = render(panel(true));
    await waitFor(() => expect(playbookApiMock.getRunGroupConsole).toHaveBeenCalled());
    expect(screen.getByRole("region", { name: "Native run console" })).toBeInTheDocument();
    const signal = playbookApiMock.getRunGroupConsole.mock.calls[0]![1].signal as AbortSignal;
    view.rerender(panel(false));
    expect(signal.aborted).toBe(true);
  });

  it("shows native inventory instead of a false empty-host-run state", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", []));
    renderPanel();
    const panel = await screen.findByRole("region", { name: "Run detail" });
    expect((await within(panel).findAllByText("Project inventory")).length).toBeGreaterThan(0);
    expect(within(panel).queryByText("No runs in this group.")).not.toBeInTheDocument();
    expect(within(panel).queryByText("0/0")).not.toBeInTheDocument();
    expect(within(panel).getByRole("region", { name: "Native run console" })).toBeInTheDocument();
  });

  it("keeps the managed empty host state", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("succeeded", [], {
      launch_spec: automationLaunchSpec({ inventory: { kind: "managed", target_set_id: "set-1" } }),
    }));
    renderPanel();
    const panel = await screen.findByRole("region", { name: "Run detail" });
    expect(await within(panel).findByText("No runs in this group.")).toBeInTheDocument();
    expect(within(panel).queryByText("Project inventory")).not.toBeInTheDocument();
    expect(within(panel).queryByText("0/0")).not.toBeInTheDocument();
  });

  it.each([false, true])("requires run-group UPDATE for cancellation, regardless of job execution permission (%s)", async (allowed) => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("running", []));
    const permissions: PermissionsValue = { roles: [], userId: null, scopeKey: "test-fixture", isAdmin: false, can: (action, resource) => action === "READ" || action === "EXECUTE" || (allowed && action === "UPDATE" && resource === "PLAYBOOK_RUN_GROUP"), canAny: () => false, hasRole: () => false };
    render(<PermissionsContext.Provider value={permissions}><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><RunDetailPanel target={{ kind: "group", groupId: "group-1" }} visible /></QueryClientProvider></PermissionsContext.Provider>);
    await screen.findAllByText("Running");
    if (allowed) {
      fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
      await waitFor(() => expect(playbookApiMock.cancelPlaybookRunGroup).toHaveBeenCalledWith("group-1"));
    } else {
      expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
      expect(playbookApiMock.cancelPlaybookRunGroup).not.toHaveBeenCalled();
    }
  });

  it("shows cancellation failure without claiming that the run stopped", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("running", []));
    playbookApiMock.cancelPlaybookRunGroup.mockRejectedValue(new Error("private server diagnostic"));
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Stop" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not request cancellation");
    expect(screen.queryByText("private server diagnostic")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Stop" })).toBeEnabled();
    expect(playbookApiMock.cancelPlaybookRunGroup).toHaveBeenCalledTimes(1);
  });

  it.each([false, true])("requires run UPDATE for the individual cancellation action (%s)", async (allowed) => {
    const permissions: PermissionsValue = { roles: [], userId: null, scopeKey: "test-fixture", isAdmin: false, can: (action, resource) => action === "READ" || action === "EXECUTE" || (allowed && action === "UPDATE" && resource === "PLAYBOOK_RUN"), canAny: () => false, hasRole: () => false };
    render(<PermissionsContext.Provider value={permissions}><QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}><RunRow run={run(1)} panelActive pollPerRun={false} groupId={null} groupedExecution={false} /></QueryClientProvider></PermissionsContext.Provider>);
    if (allowed) {
      fireEvent.click(screen.getByRole("button", { name: "Stop" }));
      await waitFor(() => expect(playbookApiMock.cancelPlaybookRun).toHaveBeenCalledWith("run-1"));
    } else {
      expect(screen.queryByRole("button", { name: "Stop" })).not.toBeInTheDocument();
      expect(playbookApiMock.cancelPlaybookRun).not.toHaveBeenCalled();
    }
  });

  it("shows aggregate active progress when all-target grouped output has not arrived", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(
      groupDetail("running", [
        run(1, { status: "succeeded" }),
        run(2, { status: "running" }),
      ]),
    );

    renderPanel();

    const panel = await screen.findByRole("region", { name: "Run detail" });
    await openRunSection("Run events");
    expect(
      await within(panel).findByText("Run is still active. Output has not arrived yet."),
    ).toBeInTheDocument();
    expect(within(panel).getByText("1/2 targets finished")).toBeInTheDocument();
    expect(within(panel).queryByText("No events yet.")).not.toBeInTheDocument();
    await waitFor(() => {
      expect(playbookApiMock.getPlaybookRunGroup).toHaveBeenCalledWith(
        "group-1",
        RUN_GROUP_DETAIL_LIMIT,
      );
    });
  });

  it("shows stop-requested aggregate context when every active target is stopping", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(
      groupDetail("running", [
        run(1, { status: "succeeded" }),
        run(2, {
          status: "running",
          cancel_requested_at: "2026-07-08T00:01:00Z",
        }),
      ]),
    );

    renderPanel();

    const panel = await screen.findByRole("region", { name: "Run detail" });
    await openRunSection("Run events");
    expect(
      await within(panel).findByText("Stop requested. Waiting for the run to finish."),
    ).toBeInTheDocument();
    expect(within(panel).getByText("1/2 targets finished")).toBeInTheDocument();
  });

  it("keeps active mixed canceled groups in running progress state", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(
      groupDetail("running", [
        run(1, { status: "canceled" }),
        run(2, { status: "running" }),
      ]),
    );

    renderPanel();

    const panel = await screen.findByRole("region", { name: "Run detail" });
    await openRunSection("Run events");
    expect(
      await within(panel).findByText("Run is still active. Output has not arrived yet."),
    ).toBeInTheDocument();
    expect(within(panel).getByText("1/2 targets finished")).toBeInTheDocument();
    expect(within(panel).getByText("1 canceled")).toBeInTheDocument();
    expect(
      within(panel).queryByText("Run was canceled before any output was received."),
    ).not.toBeInTheDocument();
    // The output stays in the non-terminal (running) state: no end marker yet.
    expect(within(panel).queryByTestId("run-output-end-marker")).not.toBeInTheDocument();
  });

  it("marks canceled all-target output and header as canceled instead of succeeded", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(
      groupDetail("canceled", [
        run(1, { status: "canceled" }),
        run(2, { status: "canceled" }),
      ]),
    );

    renderPanel();

    const panel = await screen.findByRole("region", { name: "Run detail" });
    await openRunSection("Run events");
    expect(
      await within(panel).findByText("Run was canceled before any output was received."),
    ).toBeInTheDocument();
    expect(within(panel).getByText("2/2 targets finished")).toBeInTheDocument();
    expect(within(panel).getByText("2 canceled")).toBeInTheDocument();
    expect(within(panel).getByText("Canceled", { exact: true })).toBeVisible();
    expect(within(panel).queryByText("Succeeded")).not.toBeInTheDocument();
  });

  it("keeps an unreported host neutral under a succeeded process outcome", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(
      groupDetail("succeeded", [
        run(1, { status: "succeeded" }),
        run(2, { status: "unreported" }),
      ]),
    );

    renderPanel();

    const panel = await screen.findByRole("region", { name: "Run detail" });
    // The process verdict stays Succeeded, while the host without a report is
    // counted and labelled separately instead of being folded into success.
    await openRunSection("2 targets");
    expect(await within(panel).findByText("Unreported", { exact: true })).toBeVisible();
    expect(within(panel).getByText("2/2 targets finished")).toBeInTheDocument();
    expect(within(panel).getAllByText("1 unreported").length).toBeGreaterThan(0);
    expect(within(panel).getAllByText("Succeeded").length).toBeGreaterThan(0);
  });

  it("keeps a failed process outcome when every host is unreported", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(
      groupDetail("failed", [
        run(1, { status: "unreported" }),
        run(2, { status: "unreported" }),
      ], { dispatch_attempt: 1 }),
    );

    renderPanel();

    const panel = await screen.findByRole("region", { name: "Run detail" });
    expect(await within(panel).findAllByText("Failed")).not.toHaveLength(0);
    expect(within(panel).getByText("2/2 targets finished")).toBeInTheDocument();
    expect(within(panel).getAllByText("2 unreported").length).toBeGreaterThan(0);
    expect(within(panel).queryByText("Succeeded")).not.toBeInTheDocument();
  });

  it("shows a refused completion diagnostic even when the run status is succeeded", async () => {
    const diagnostic =
      "structured notification was refused by the backend; required host/task events are missing";
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(
      groupDetail("succeeded", [
        run(1, { status: "succeeded", error_message: diagnostic }),
        run(2, { status: "succeeded" }),
      ]),
    );

    renderPanel();

    const panel = await screen.findByRole("region", { name: "Run detail" });
    expect(await within(panel).findByText("The runner reported success, but some required journal events are missing.")).toBeInTheDocument();
    expect(within(panel).queryByText(diagnostic)).not.toBeInTheDocument();
    expect(within(panel).getAllByText("Succeeded").length).toBeGreaterThan(0);
    expect(within(panel).queryByText("Unreported")).not.toBeInTheDocument();
  });
});

describe("unreported status presentation", () => {
  it("never gives an unreported finished target a positive, negative or warning tone", () => {
    const { container } = render(<PhaseGlyph phase="finished" unreported />);
    expect(container.querySelector(".text-status-positive")).toBeNull();
    expect(container.querySelector(".text-status-negative")).toBeNull();
    expect(container.querySelector(".text-status-warning")).toBeNull();
    expect(container.querySelector(".text-muted-foreground")).not.toBeNull();
  });

  it("marks the per-run output footer as unreported rather than succeeded", () => {
    render(<OutputEndMarker status="unreported" />);
    expect(screen.getByTestId("run-output-end-marker")).toHaveAttribute(
      "data-state",
      "unreported",
    );
    expect(screen.getByTestId("run-output-end-marker")).toHaveTextContent(
      "End of output · Unreported",
    );
  });
});

describe("RunGroupEventsPanel incremental accumulation", () => {
  // Single source of truth with the component: the loop-drain only continues
  // fetching while a page comes back full (items.length === RUN_GROUP_EVENTS_PAGE).
  const EVENTS_PAGE = RUN_GROUP_EVENTS_PAGE;

  function groupEvent(
    sequence: number,
    message: string,
    kind: "stdout" | "status" = "stdout",
  ): PlaybookRunEvent {
    const event = {
      created_at: "2026-07-08T00:00:00Z",
      event_kind: kind,
      event_sequence: sequence,
      event_type: kind,
      id: `event-${sequence}`,
      message,
      payload: null,
      server_verified_ingest: false,
      run_group_id: "group-1",
      run_id: null,
    };
    return event;
  }

  beforeEach(() => {
    playbookApiMock.getPlaybookRunGroup.mockReset();
    playbookApiMock.listPlaybookRunGroupEvents.mockReset();
    playbookApiMock.listPlaybookRunArtifacts.mockReset();
    playbookApiMock.listPlaybookRunEvents.mockReset();
    playbookApiMock.listPlaybookRunArtifacts.mockResolvedValue({ items: [] });
    playbookApiMock.listPlaybookRunEvents.mockResolvedValue({ items: [] });
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(
      groupDetail("running", [run(1)]),
    );
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("explains a dependency failure even when no host reported a result", async () => {
    playbookApiMock.getPlaybookRunGroup.mockResolvedValue(groupDetail("failed", [], { dispatch_attempt: 1 }));
    playbookApiMock.listPlaybookRunGroupEvents.mockResolvedValue({
      items: [{
        ...groupEvent(1, "private installer output"),
        event_kind: "result",
        event_type: "run_group_completed",
        payload: { reason_code: "dependency_install_failed" },
      }],
    });

    renderPanel();

    expect(await screen.findByText(/could not install dependencies/i)).toBeInTheDocument();
    expect(screen.queryByText("private installer output")).not.toBeInTheDocument();
  });

  it("loop-drains the backlog via the cursor and shows output beyond the first page", async () => {
    // A FULL first page (EVENTS_PAGE items) is what makes the drain fetch a
    // second page. Only the head marker is console output (stdout, rendered);
    // the rest are non-console `status` events — they still count toward the
    // page's length (so the drain continues) but are filtered out of the render,
    // so the test never materialises 20k DOM nodes.
    const firstPage = Array.from({ length: EVENTS_PAGE }, (_, i) =>
      i === 0
        ? groupEvent(1, "FIRST-PAGE-HEAD-MARKER", "stdout")
        : groupEvent(i + 1, `filler-${i + 1}`, "status"),
    );
    playbookApiMock.listPlaybookRunGroupEvents
      .mockResolvedValueOnce({ items: firstPage, total: EVENTS_PAGE + 1, limit: EVENTS_PAGE, offset: 0 })
      .mockResolvedValueOnce({
        items: [groupEvent(EVENTS_PAGE + 1, "BEYOND-FIRST-PAGE-MARKER")],
        total: EVENTS_PAGE + 1,
        limit: EVENTS_PAGE,
        offset: 0,
      })
      .mockResolvedValue({ items: [], total: EVENTS_PAGE + 1, limit: EVENTS_PAGE, offset: 0 });

    renderPanel();

    // A line PAST the first page renders → the cursor+loop fetched the whole
    // backlog in one poll instead of truncating at the first page.
    await openRunSection("Run events");
    expect(await screen.findByText(/BEYOND-FIRST-PAGE-MARKER/)).toBeInTheDocument();
    // The head of page one is still present → pages accumulate, never replace.
    expect(screen.getByText(/FIRST-PAGE-HEAD-MARKER/)).toBeInTheDocument();
    // The second fetch advanced the cursor to the last sequence of page one.
    expect(playbookApiMock.listPlaybookRunGroupEvents).toHaveBeenNthCalledWith(
      2,
      "group-1",
      expect.objectContaining({ afterSequence: EVENTS_PAGE }),
    );
  });
});
