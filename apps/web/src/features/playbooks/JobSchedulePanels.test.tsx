import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import "@/shared/i18n";
import { AllPermissions } from "@/test/permissions";
import { JobTemplatesPanel } from "./JobTemplatesPanel";
import { SchedulesPanel } from "./SchedulesPanel";
import { ScheduleExecutionSummary } from "./ScheduleExecutionSummary";
import { automationLaunchSpec } from "@/test/automationFixtures";
import * as api from "./api";
import type { JobTemplate, PlaybookSchedule } from "./api";

const job: JobTemplate = { id: "job", name: "Incomplete job", enabled: true, project_id: "project", playbook_paths: [], workdir: ".", inventory: { kind: "managed", target_set_id: "targets" }, revision: { kind: "current" }, execution_environment_id: "environment", options: { argv: [], env: {}, extra_vars: {}, secret_refs: {}, timeout_seconds: 3600 } };
const schedule: PlaybookSchedule = { id: "schedule", name: "Nightly", template_id: "job-identity", targets: { kind: "fixed", targets: [{ hostname: "host" }] }, owner_user_id: "delegator", cron_expression: "0 3 * * *", timezone: "UTC", enabled: true, concurrency_policy: "skip_if_running", misfire_policy: "fire_once", metadata: {}, created_at: "", updated_at: "" };
function wrapper(ui: React.ReactNode) {
  return render(<MemoryRouter><QueryClientProvider client={new QueryClient()}><AllPermissions>{ui}</AllPermissions></QueryClientProvider></MemoryRouter>);
}

describe("job and schedule panels", () => {
  it("marks incomplete jobs unavailable and prevents both button and row launch", () => {
    const run = vi.fn();
    wrapper(<JobTemplatesPanel jobTemplates={[job]} loading={false} error={null} onRetry={vi.fn()} projectById={new Map()} targetSetById={new Map()} executionEnvironmentById={new Map()} onPrepare={run} runPending={false} search="" onSearchChange={vi.fn()} />);
    expect(screen.getByText(/unavailable: project or entrypoint missing/i)).toBeInTheDocument();
    expect(screen.queryByText("legacy-playbook")).not.toBeInTheDocument();
    const button = screen.getByRole("button", { name: "Prepare launch: Incomplete job" });
    expect(button).toBeDisabled();
    fireEvent.click(screen.getByText("Incomplete job"));
    expect(run).not.toHaveBeenCalled();
  });
  it("shows the saved job and follows the scheduler's numeric weekday", () => {
    const weekly = { ...schedule, cron_expression: "0 3 * * 1" };
    wrapper(<SchedulesPanel schedules={[weekly]} loading={false} error={null} onRetry={vi.fn()} sortState={null} onSortChange={vi.fn()} columnFilters={{}} onColumnFilterChange={vi.fn()} jobTemplateById={new Map([["job-identity", { ...job, id: "job-identity", name: "Nightly job" }]])} jobTemplateState="ready" onEdit={vi.fn()} onToggle={vi.fn()} onDelete={vi.fn()} togglingId={null} search="" onSearchChange={vi.fn()} />);
    expect(screen.getAllByText("Nightly job").length).toBeGreaterThan(0);
    expect(screen.queryByText("job-identity")).not.toBeInTheDocument();
    for (const time of screen.getAllByText(/every sunday at 03:00/i)) expect(time).toHaveTextContent("UTC");
  });
  it("labels scheduler evaluation without claiming an actual run", () => {
    const evaluated = { ...schedule, enabled: false, last_run_at: "2026-01-01T05:51:01Z", metadata: { owner_migration_paused: true, owner_migration_pause_reason: "owner_access_revoked" } };
    wrapper(<SchedulesPanel schedules={[evaluated]} loading={false} error={null} onRetry={vi.fn()} sortState={null} onSortChange={vi.fn()} columnFilters={{}} onColumnFilterChange={vi.fn()} jobTemplateById={new Map()} jobTemplateState="ready" onEdit={vi.fn()} onToggle={vi.fn()} onDelete={vi.fn()} togglingId={null} search="" onSearchChange={vi.fn()} />);
    expect(screen.getByText(/last schedule check/i)).toHaveTextContent("5:51:01");
    expect(screen.queryByText(/^last run:/i)).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: /runs for nightly/i })).toHaveAttribute("href", expect.stringContaining("schedule"));
  });
  it("uses the unavailable state instead of a short job id", () => {
    const unresolved = { ...schedule, template_id: "00000000-0000-4000-8000-000000000220" };
    wrapper(<SchedulesPanel schedules={[unresolved]} loading={false} error={null} onRetry={vi.fn()} sortState={null} onSortChange={vi.fn()} columnFilters={{}} onColumnFilterChange={vi.fn()} jobTemplateById={new Map()} jobTemplateState="unavailable" onEdit={vi.fn()} onToggle={vi.fn()} onDelete={vi.fn()} togglingId={null} search="" onSearchChange={vi.fn()} />);
    expect(screen.getByText("Unavailable")).toBeInTheDocument();
    expect(screen.queryByText("00000000…")).not.toBeInTheDocument();
  });
  it("keeps the owner role but not a short owner id", () => {
    const owned = { ...schedule, owner_user_id: "00000000-0000-4000-8000-000000000202" };
    wrapper(<ScheduleExecutionSummary schedule={owned} showLastResult />);
    expect(screen.getByText(/owner: user/i)).toBeInTheDocument();
    expect(screen.queryByText("00000000…")).not.toBeInTheDocument();
  });
  it("reports the actual group separately from a later schedule check", async () => {
    const evaluated = { ...schedule, last_run_at: "2026-01-01T05:51:01Z" };
    const query = vi.spyOn(api, "listPlaybookRunGroups").mockResolvedValueOnce({ limit: 1, offset: 0, total: 1, items: [{
      id: "past-group", schedule_id: schedule.id, status: "succeeded", trigger_kind: "schedule",
      created_at: "2026-01-01T05:50:00Z", started_at: "2026-01-01T05:50:00Z", updated_at: "",
      dispatch_attempt: 1, total_runs: 1, succeeded_runs: 1, failed_runs: 0, canceled_runs: 0,
      timeout_runs: 0, unreported_runs: 0, launch_spec: automationLaunchSpec(), metadata: {},
    }] });
    wrapper(<ScheduleExecutionSummary schedule={evaluated} showLastResult />);
    expect(await screen.findByText(/^Last run:/)).toHaveTextContent(/5:50:00.*Succeeded/);
    expect(screen.getByText(/^Last schedule check:/)).toHaveTextContent("5:51:01");
    expect(query).toHaveBeenCalledWith({ schedule_id: schedule.id, limit: 1 });
    query.mockRestore();
  });
  it("opens preparation only from the action naming the selected job", () => {
    const run = vi.fn();
    const complete = { ...job, name: "Project job", playbook_paths: ["site.yml"] };
    wrapper(<JobTemplatesPanel jobTemplates={[complete]} loading={false} error={null} onRetry={vi.fn()} projectById={new Map()} targetSetById={new Map()} executionEnvironmentById={new Map()} onPrepare={run} runPending={false} search="" onSearchChange={vi.fn()} />);
    fireEvent.click(screen.getByText(complete.name));
    expect(run).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Prepare launch: Project job" }));
    expect(run).toHaveBeenCalledWith(complete);
  });
  it("offers configuration rather than launching a disabled job", () => {
    const run = vi.fn();
    const edit = vi.fn();
    const disabled = { ...job, name: "Disabled inventory job", enabled: false, playbook_paths: ["site.yml"] };
    wrapper(<JobTemplatesPanel jobTemplates={[disabled]} loading={false} error={null} onRetry={vi.fn()} projectById={new Map()} targetSetById={new Map()} executionEnvironmentById={new Map()} onPrepare={run} onEdit={edit} runPending={false} search="" onSearchChange={vi.fn()} />);
    fireEvent.click(screen.getByText(disabled.name));
    expect(run).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /check and configure/i }));
    expect(edit).toHaveBeenCalledWith(disabled);
    expect(screen.queryByRole("button", { name: /^Prepare launch:/ })).not.toBeInTheDocument();
  });
  it("leaves a paused schedule unchanged until it is explicitly enabled in the editor", async () => {
    const edit = vi.fn();
    const toggle = vi.fn();
    const disabled = { ...schedule, enabled: false };
    wrapper(<SchedulesPanel schedules={[disabled]} loading={false} error={null} onRetry={vi.fn()} sortState={null} onSortChange={vi.fn()} columnFilters={{}} onColumnFilterChange={vi.fn()} jobTemplateById={new Map()} jobTemplateState="ready" onEdit={edit} onToggle={toggle} onDelete={vi.fn()} togglingId={null} search="" onSearchChange={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole("button", { name: "Actions: Nightly" }), { key: "Enter" });
    fireEvent.click(await screen.findByRole("menuitem", { name: "Edit" }));
    await waitFor(() => expect(edit).toHaveBeenCalledWith(disabled));
    expect(toggle).not.toHaveBeenCalled();
  });
});
