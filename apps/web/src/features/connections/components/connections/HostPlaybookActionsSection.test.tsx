import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/shared/i18n";
import { buildPermissions, PermissionsContext } from "@/shared/auth/permissionsContext";
import { HOST_PLAYBOOK_ACTIONS_SETTING } from "@/shared/settings/registry";
import { fetchEffectiveSetting } from "@/shared/settings/api";
import { getTargetPlaybookAssignments } from "@/features/playbooks/api";
import HostPlaybookActionsSection from "./HostPlaybookActionsSection";

vi.mock("@/shared/settings/api", () => ({ fetchEffectiveSetting: vi.fn() }));
vi.mock("@/features/playbooks/api", () => ({ getTargetPlaybookAssignments: vi.fn() }));

const readAssignments = vi.mocked(getTargetPlaybookAssignments);
const readSetting = vi.mocked(fetchEffectiveSetting);
const personal = (value: "show" | "hide") => ({
  key: HOST_PLAYBOOK_ACTIONS_SETTING,
  source: "user" as const,
  value, user_value: value, instance_value: "hide",
});
const assigned: Awaited<ReturnType<typeof getTargetPlaybookAssignments>> = {
  target: { target_id: "host-1", target_kind: "connection_target", source_id: "device-1", source_kind: "device", name: "Synthetic host", address_bound: true },
  items: [{
    assignment: {
      id: "assignment", job_template_id: "job", target_set_id: "targets", name: "Check service", scope_kind: "global", priority: 0,
      enabled: true, executable: true, visible: true, quick_action_enabled: false,
      default_input: {}, default_metadata: {}, metadata: {}, created_at: "", updated_at: "",
    },
    job_template: {
      id: "job", name: "Health check", enabled: true, project_id: "project", execution_environment_id: "environment",
      inventory: { kind: "managed", target_set_id: "targets" }, workdir: ".", playbook_paths: ["health.yml"],
      revision: { kind: "current" },
      options: { argv: [], env: {}, extra_vars: {}, secret_refs: {}, timeout_seconds: 60 },
    },
  }],
};

function renderCard(initial: {
  id?: string;
  open?: boolean;
  allowed?: boolean;
  targetId?: string;
  placement?: "card" | "inspector";
} = {}) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
  const onLaunch = vi.fn();
  const onToggle = vi.fn();
  const card = ({ id = "operator-a", open = true, allowed = true, targetId = "host-1", placement = "card" }: typeof initial) => (
    <QueryClientProvider client={client}>
      <PermissionsContext.Provider value={buildPermissions({
        id, username: id, email: `${id}@example.test`, roles: ["operator"],
        capabilities: allowed ? [
          { action: "EXECUTE", resourceType: "PLAYBOOK_JOB_TEMPLATE" },
          { action: "EXECUTE_NATIVE", resourceType: "PLAYBOOK_JOB_TEMPLATE" },
        ] : [],
      })}>
        <HostPlaybookActionsSection targetId={targetId} placement={placement} expanded={open ? ["playbooks"] : []} onToggle={onToggle} onLaunch={onLaunch} />
      </PermissionsContext.Provider>
    </QueryClientProvider>
  );
  const view = render(card(initial));
  return { onLaunch, client, update: (next: typeof initial) => view.rerender(card(next)) };
}

describe("host card playbook actions", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    readSetting.mockResolvedValue(personal("show"));
    readAssignments.mockResolvedValue(assigned);
  });

  it("reads only the expanded host and excludes a prohibited placement", async () => {
    const { update, onLaunch } = renderCard({ open: false });
    await screen.findByRole("button", { name: "Playbooks" });
    expect(readAssignments).not.toHaveBeenCalled();
    const [item] = assigned.items;
    readAssignments.mockResolvedValue({ ...assigned, items: [
      item!,
      { ...item!, assignment: { ...item!.assignment, id: "hidden", name: "Hidden assignment", visible: false } },
      { ...item!, assignment: { ...item!.assignment, id: "disabled", name: "Disabled assignment", executable: false } },
    ] });
    update({ open: true });
    const action = await screen.findByRole("button", { name: "Check service" });
    fireEvent.click(action);
    expect(readAssignments).toHaveBeenCalledWith("host-1", undefined, expect.any(AbortSignal));
    expect(onLaunch).toHaveBeenCalledWith(item, action);
    expect(screen.queryByText(/Hidden assignment|Disabled assignment/)).not.toBeInTheDocument();
  });

  it("does not fetch actions when hidden or without Execute", async () => {
    readSetting.mockResolvedValue(personal("hide"));
    const { client, update } = renderCard();
    await waitFor(() => expect(client.getQueryData(["settings", "effective", HOST_PLAYBOOK_ACTIONS_SETTING])).toEqual(personal("hide")));
    expect(screen.queryByRole("button", { name: "Playbooks" })).not.toBeInTheDocument();
    expect(readAssignments).not.toHaveBeenCalled();

    update({ allowed: false });
    act(() => client.setQueryData(["settings", "effective", HOST_PLAYBOOK_ACTIONS_SETTING], personal("show")));
    expect(screen.queryByRole("button", { name: "Playbooks" })).not.toBeInTheDocument();
    expect(readAssignments).not.toHaveBeenCalled();
  });

  it("rechecks the addressed actions after reopening and never shows the old button during the read", async () => {
    const { update } = renderCard();
    await screen.findByRole("button", { name: "Check service" });
    update({ open: false });
    readAssignments.mockResolvedValue({ ...assigned, items: [] });
    update({ open: true });
    expect(screen.queryByRole("button", { name: "Check service" })).not.toBeInTheDocument();
    expect(await screen.findByText("No playbook actions available for this host.")).toBeVisible();
    expect(readAssignments).toHaveBeenCalledTimes(2);
  });

  it("rechecks an already viewed host after another host was shown in the same inspector", async () => {
    const { update } = renderCard();
    await screen.findByRole("button", { name: "Check service" });
    const item = assigned.items[0]!;
    readAssignments.mockResolvedValueOnce({
      target: { ...assigned.target, target_id: "host-2" },
      items: [{ ...item, assignment: { ...item.assignment, id: "assignment-b", name: "Second host check" } }],
    });
    update({ targetId: "host-2" });
    await screen.findByRole("button", { name: "Second host check" });
    readAssignments.mockResolvedValue({ ...assigned, items: [] });
    update({ targetId: "host-1" });
    expect(screen.queryByRole("button", { name: "Check service" })).not.toBeInTheDocument();
    expect(await screen.findByText("No playbook actions available for this host.")).toBeVisible();
    expect(readAssignments.mock.calls.map(([id]) => id)).toEqual(["host-1", "host-2", "host-1"]);
  });

  it("does not apply the card preference to a table or tree inspector", async () => {
    readSetting.mockResolvedValue(personal("hide"));
    renderCard({ placement: "inspector" });
    expect(await screen.findByRole("button", { name: "Check service" })).toBeVisible();
    expect(readSetting).not.toHaveBeenCalled();
  });

  it("does not expose another operator's previously read actions", async () => {
    const { update } = renderCard();
    await screen.findByRole("button", { name: "Check service" });
    readAssignments.mockResolvedValue({ ...assigned, items: [] });
    update({ id: "operator-b" });
    expect(screen.queryByRole("button", { name: "Check service" })).not.toBeInTheDocument();
    expect(await screen.findByText("No playbook actions available for this host.")).toBeVisible();
  });
});
