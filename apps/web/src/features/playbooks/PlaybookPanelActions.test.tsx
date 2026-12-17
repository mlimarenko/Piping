import { act, fireEvent, render as renderUi, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { createMemoryRouter, MemoryRouter, RouterProvider } from "react-router";
import { t } from "i18next";
import { render as renderPage } from "@/test/pageChrome";
import PlaybooksPage from "./PlaybooksPage";
import TargetSetEditorPage from "./TargetSetEditorPage";
import { PLAYBOOK_TAB_ROUTES } from "./playbookNavigation";
import { TARGET_SET_EDITOR_EDIT_PATH, TARGET_SET_EDITOR_NEW_PATH } from "./playbookEditorRoutes";
import { useState, type ReactElement } from "react";
import { describe, expect, it, vi } from "vitest";
import "@/shared/i18n";
import { AllPermissions } from "@/test/permissions";
import { AssignmentActions } from "./AssignmentsPanel";
import { TargetSetActions, TargetSetsPanel } from "./TargetSetsPanel";
import { DeleteTargetSetDialog } from "./DeleteTargetSetDialog";
import { SchedulesPanel } from "./SchedulesPanel";
import type { PlaybookAssignment, PlaybookSchedule, PlaybookTargetSetListItem } from "./api";

const tableProps = {
  loading: false, error: null, onRetry: vi.fn(), sortState: null,
  onSortChange: vi.fn(), columnFilters: {}, onColumnFilterChange: vi.fn(),
};
const scheduleTableProps = { ...tableProps, search: "", onSearchChange: vi.fn() };
const targetSet: PlaybookTargetSetListItem = {
  id: "targets-1", name: "SSH targets", mode: "dynamic", entity_kind: "connection_target",
  selector: {}, created_at: "2026-06-06T00:00:00Z", updated_at: "2026-06-06T00:00:00Z",
  resolved_count: 3, usage: { job_templates: [], assignments: [], schedules: [] },
  created_by_username: "admin", updated_by_username: "admin",
};
const assignment: PlaybookAssignment = {
  id: "assignment-1", name: "Deploy", job_template_id: "job-1", target_set_id: targetSet.id,
  enabled: true, executable: true, visible: true, quick_action_enabled: true, scope_kind: "global",
  priority: 1, default_input: {}, default_metadata: {}, metadata: {},
  created_at: targetSet.created_at, updated_at: targetSet.updated_at,
};
const schedule: PlaybookSchedule = {
  id: "schedule-1", name: "Nightly", template_id: "job-1", targets: { kind: "dynamic", selector: {} }, owner_user_id: "user-1",
  cron_expression: "0 3 * * *", timezone: "UTC",
  enabled: true, concurrency_policy: "skip_if_running", misfire_policy: "fire_once", metadata: {},
  created_at: targetSet.created_at, updated_at: targetSet.updated_at,
};

function render(ui: ReactElement) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return renderUi(<MemoryRouter><QueryClientProvider client={client}>{ui}</QueryClientProvider></MemoryRouter>);
}

async function openMenu(name: RegExp) {
  const trigger = screen.getByRole("button", { name });
  trigger.focus();
  fireEvent.keyDown(trigger, { key: "ArrowDown" });
  await screen.findByRole("menu");
  return trigger;
}

const targetApi = vi.hoisted(() => ({
  listPlaybookTargetSets: vi.fn(), getTargetSet: vi.fn(), previewTargetSelector: vi.fn(),
}));
vi.mock("./api", async importOriginal => ({ ...await importOriginal<typeof import("./api")>(), ...targetApi }));

function renderTargetList(items = [targetSet]) {
  targetApi.listPlaybookTargetSets.mockResolvedValue({ items, total: items.length });
  targetApi.getTargetSet.mockReset().mockResolvedValue({ ...targetSet, members: [] });
  targetApi.previewTargetSelector.mockResolvedValue({ items: [], total: 0, limit: 50, truncated: false });
  const list = PLAYBOOK_TAB_ROUTES["target-sets"];
  const router = createMemoryRouter([
    { path: list, element: <PlaybooksPage /> },
    { path: TARGET_SET_EDITOR_EDIT_PATH, element: <TargetSetEditorPage /> },
    { path: TARGET_SET_EDITOR_NEW_PATH, element: <TargetSetEditorPage /> },
  ], { initialEntries: [list] });
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  renderPage(<QueryClientProvider client={client}><AllPermissions>
    <RouterProvider router={router} />
  </AllPermissions></QueryClientProvider>);
  return { router, client };
}

async function targetAction(command: "edit" | "duplicate" | "delete") {
  await screen.findByRole("button", { name: /Actions: SSH targets/i });
  const trigger = await openMenu(/Actions: SSH targets/i);
  const edit = screen.getByRole("menuitem", { name: /Edit target set/i });
  const duplicate = screen.getByRole("menuitem", { name: /Duplicate target set/i });
  await waitFor(() => expect(edit).toHaveFocus());
  fireEvent.keyDown(edit, { key: "ArrowDown" });
  await waitFor(() => expect(duplicate).toHaveFocus());
  if (command === "duplicate") return { trigger, item: duplicate };
  fireEvent.keyDown(duplicate, { key: command === "edit" ? "ArrowUp" : "ArrowDown" });
  const item = command === "edit" ? edit : screen.getByRole("menuitem", { name: /Delete target set/i });
  await waitFor(() => expect(item).toHaveFocus());
  return { trigger, item };
}

const otherTarget = { ...targetSet, id: "targets-2", name: "API targets" };

async function cancelSecondRowEdit(returnedItems: PlaybookTargetSetListItem[]) {
  const { router, client } = renderTargetList([otherTarget, targetSet]);
  const { trigger, item } = await targetAction("edit");
  fireEvent.keyDown(item, { key: "Enter" });
  const name = await screen.findByRole("textbox", { name: /^Name$/i });
  await waitFor(() => expect(name).toHaveValue(targetSet.name));
  expect(name).toHaveFocus();
  expect(trigger).not.toBeInTheDocument();
  // Force a fresh list load, not just a synchronous render from cache.
  client.removeQueries({ type: "inactive" });
  targetApi.listPlaybookTargetSets.mockResolvedValue({ items: returnedItems, total: returnedItems.length });
  fireEvent.click(screen.getByRole("button", { name: t("cancel") }));
  const other = await screen.findByRole("button", { name: /Actions: API targets/i });
  expect(router.state.location).toMatchObject({ pathname: PLAYBOOK_TAB_ROUTES["target-sets"], search: "" });
  expect(other).not.toHaveFocus();
  expect(screen.queryByRole("menu", { hidden: true })).not.toBeInTheDocument();
  return router;
}

describe("playbook panel row actions", () => {
  it("returns focus to the second row on cancel and keeps its menu keyboard accessible", async () => {
    const router = await cancelSecondRowEdit([otherTarget, targetSet]);
    const restored = screen.getByRole("button", { name: /Actions: SSH targets/i });
    await waitFor(() => expect(restored).toHaveFocus());
    fireEvent.keyDown(restored, { key: "ArrowDown" });
    const edit = await screen.findByRole("menuitem", { name: /Edit target set/i });
    await waitFor(() => expect(edit).toHaveFocus());
    fireEvent.keyDown(edit, { key: "Escape" });
    await waitFor(() => expect(restored).toHaveFocus());
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    expect(router.state.location.pathname).toBe(PLAYBOOK_TAB_ROUTES["target-sets"]);
    expect(targetApi.getTargetSet).toHaveBeenCalledTimes(1);
  });

  it("does not focus another row when the edited target has disappeared", async () => {
    await cancelSecondRowEdit([otherTarget]);
    expect(screen.queryByRole("button", { name: /Actions: SSH targets/i })).not.toBeInTheDocument();
  });

  it.each(["edit", "duplicate"] as const)("routes %s from the list and focuses the name without Tab", async command => {
    const { router } = renderTargetList();
    const { item } = await targetAction(command);
    fireEvent.keyDown(item, { key: "Enter" });
    const name = await screen.findByRole("textbox", { name: /^Name$/i });
    expect(name).toHaveFocus();
    const editor = screen.getByTestId("entity-editor-page");
    expect(editor).toContainElement(name);
    expect(screen.queryByRole("menu", { hidden: true })).not.toBeInTheDocument();
    expect(screen.queryByRole("alertdialog", { hidden: true })).not.toBeInTheDocument();
    const list = PLAYBOOK_TAB_ROUTES["target-sets"];
    const editing = command === "edit";
    expect(router.state.location).toMatchObject({
      pathname: editing ? `${list}/${targetSet.id}/edit` : `${list}/new`,
      search: editing ? "" : `?duplicate=${targetSet.id}`,
    });
    const expected = editing ? targetSet.name : t("playbooks.page.duplicate.defaultName", { name: targetSet.name });
    await waitFor(() => expect(name).toHaveValue(expected));
    expect(targetApi.getTargetSet).toHaveBeenCalledWith(targetSet.id);
    expect(name).toHaveFocus();

    const preview = within(editor).getByRole("button", { name: t("playbooks.selectorPreview.title") });
    fireEvent.click(preview);
    const sheet = await screen.findByRole("dialog");
    await waitFor(() => expect(sheet).toContainElement(document.activeElement));
    fireEvent.keyDown(document.activeElement!, { key: "Escape" });
    await waitFor(() => expect(sheet).not.toBeInTheDocument());
    await waitFor(() => expect(preview).toHaveFocus());
    expect(name).toHaveValue(expected);
  });

  it.each(["edit", "duplicate", "delete"] as const)(
    "hands off %s once after keyboard selection without a 180 ms timer", async command => {
      const actions = { edit: vi.fn(), duplicate: vi.fn(), delete: vi.fn() };
      const action = actions[command];
      render(<TargetSetActions targetSet={targetSet} canCreate canUpdate canDelete
        onEdit={actions.edit} onDuplicate={actions.duplicate} onDelete={actions.delete} />);
      const { item } = await targetAction(command);
      const timer = vi.spyOn(window, "setTimeout");
      try {
        fireEvent.keyDown(item, { key: "Enter" });
        await waitFor(() => expect(action).toHaveBeenCalledTimes(1));
        expect(action).toHaveBeenCalledWith(targetSet);
        expect(screen.queryByRole("menu")).not.toBeInTheDocument();
        expect(timer.mock.calls.some(([, delay]) => delay === 180)).toBe(false);
        const reopened = await targetAction(command);
        fireEvent.keyDown(reopened.item, { key: "Escape" });
        await waitFor(() => expect(reopened.trigger).toHaveFocus());
        for (const [key, handler] of Object.entries(actions)) {
          expect(handler).toHaveBeenCalledTimes(key === command ? 1 : 0);
        }
      } finally {
        timer.mockRestore();
      }
    },
  );

  it("drops a selected action when its owner leaves before menu teardown", async () => {
    const action = vi.fn();
    const view = render(<TargetSetActions targetSet={targetSet} canCreate canUpdate canDelete
      onEdit={action} onDuplicate={action} onDelete={action} />);
    await openMenu(/Actions: SSH targets/i);
    const item = screen.getByRole("menuitem", { name: /Edit target set/i });
    vi.useFakeTimers();
    try {
      act(() => {
        fireEvent.click(item);
        view.unmount();
      });
      await act(async () => { await vi.runAllTimersAsync(); });
      expect(action).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("opens only the deletion dialog, focuses it and returns to the trigger on Escape", async () => {
    const remove = vi.fn();
    const selected = vi.fn();
    function Scenario() {
      const [open, setOpen] = useState(false);
      return <>
        <TargetSetActions targetSet={targetSet} canCreate canUpdate canDelete
          onEdit={vi.fn()} onDuplicate={vi.fn()} onDelete={() => { selected(); setOpen(true); }} />
        <DeleteTargetSetDialog open={open} name={targetSet.name} usage={targetSet.usage}
          pending={false} onOpenChange={setOpen} onConfirm={remove} />
      </>;
    }
    render(<Scenario />);
    const { trigger, item } = await targetAction("delete");
    fireEvent.keyDown(item, { key: "Enter" });
    const dialog = await screen.findByRole("alertdialog");
    expect(screen.queryByRole("menu", { hidden: true })).not.toBeInTheDocument();
    const cancel = within(dialog).getByRole("button", { name: /^Cancel$/i });
    await waitFor(() => expect(cancel).toHaveFocus());
    expect(selected).toHaveBeenCalledTimes(1);
    fireEvent.keyDown(cancel, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument());
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(remove).not.toHaveBeenCalled();
    expect(selected).toHaveBeenCalledTimes(1);
  });

  it("keeps assignment run visible and suppresses an empty mutation menu", () => {
    const onRun = vi.fn();
    const props = { assignment, canReadTargetSet: true, canUpdate: false, canDelete: false, canExecute: true,
      runPending: false, onRun, onEdit: vi.fn(), onDelete: vi.fn(), onPreview: vi.fn() };
    const { rerender } = render(<AssignmentActions {...props} />);
    fireEvent.click(screen.getByRole("button", { name: /^Run$/i }));
    expect(onRun).toHaveBeenCalledWith(assignment);
    expect(screen.queryByRole("button", { name: /Actions:/i })).not.toBeInTheDocument();
    rerender(<AssignmentActions {...props} assignment={{ ...assignment, executable: false }} />);
    expect(screen.getByRole("button", { name: /^Run$/i })).toBeDisabled();
  });

  it("cancels target actions by Escape, returns focus and never selects the row", async () => {
    const onSelect = vi.fn();
    const onEdit = vi.fn();
    const onDelete = vi.fn();
    render(<AllPermissions><TargetSetsPanel {...tableProps} targetSets={[targetSet]}
      selectedId={null} onSelect={onSelect} onEdit={onEdit} onDelete={onDelete} onDuplicate={vi.fn()} /></AllPermissions>);
    const trigger = await openMenu(/Actions: SSH targets/i);
    const edit = screen.getByRole("menuitem", { name: /Edit target set/i });
    await waitFor(() => expect(edit).toHaveFocus());
    fireEvent.keyDown(edit, { key: "Escape" });
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(onSelect).not.toHaveBeenCalled();
    expect(onEdit).not.toHaveBeenCalled();
    expect(onDelete).not.toHaveBeenCalled();
    await openMenu(/Actions: SSH targets/i);
    fireEvent.click(screen.getByRole("menuitem", { name: /Edit target set/i }));
    await waitFor(() => expect(onEdit).toHaveBeenCalledWith(targetSet));
    expect(onSelect).not.toHaveBeenCalled();
    const name = screen.getByText("SSH targets");
    const row = name.closest("tr");
    expect(row).toBeInstanceOf(HTMLTableRowElement);
    fireEvent.click(name);
    expect(onSelect).toHaveBeenCalledTimes(1);
    expect(onSelect).toHaveBeenCalledWith(targetSet, row);
  });

  it("offers schedule editing, pause and deletion without launching a job", async () => {
    const onToggle = vi.fn();
    const onDelete = vi.fn();
    render(<AllPermissions><SchedulesPanel {...scheduleTableProps} schedules={[schedule]}
      jobTemplateById={new Map()}
      jobTemplateState="ready"
      onEdit={vi.fn()} onDelete={onDelete} onToggle={onToggle} togglingId={null} /></AllPermissions>);
    await openMenu(/Actions: Nightly/i);
    fireEvent.click(screen.getByRole("menuitem", { name: /^Disable$/i }));
    expect(onToggle).toHaveBeenCalledWith(schedule, false);
    await waitFor(() => expect(screen.queryByRole("menu")).not.toBeInTheDocument());
    expect(screen.queryByRole("button", { name: /Run now/i })).toBeNull();
    const trigger = await openMenu(/Actions: Nightly/i);
    fireEvent.keyDown(screen.getByRole("menuitem", { name: /^Edit$/i }), { key: "Escape" });
    await waitFor(() => expect(trigger).toHaveFocus());
    expect(onDelete).not.toHaveBeenCalled();
    await openMenu(/Actions: Nightly/i);
    fireEvent.click(screen.getByRole("menuitem", { name: /^Delete$/i }));
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith(schedule));
    await waitFor(() => expect(trigger).toHaveFocus());
  });

});
