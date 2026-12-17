import { fireEvent, screen, waitFor } from "@testing-library/react";
import { render } from "@/test/pageChrome";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AllPermissions } from "@/test/permissions";
import "@/shared/i18n";
import ScheduleEditorPage from "./ScheduleEditorPage";
import { emptyScheduleForm } from "./playbookFormModels";
import { scheduleReturnFlowDraft } from "./scheduleModel";
import { readTargetSetReturnFlow, startTargetSetReturnFlow, TARGET_SET_RETURN_LABELS, updateTargetSetReturnFlowTarget } from "./targetSetReturnFlow";

const api = vi.hoisted(() => ({ list: vi.fn(), get: vi.fn(), update: vi.fn(), create: vi.fn(), preview: vi.fn() }));
vi.mock("@/shared/site-runners/selectableSiteRunners", () => ({
  useSelectableSiteRunners: () => ({ data: [], isPending: false, isError: false, error: undefined, refetch: vi.fn() }),
}));
vi.mock("./api", () => ({ listJobTemplates: vi.fn().mockResolvedValue({ items: [] }), listPlaybookTargetSets: api.list, getSchedule: api.get, updatePlaybookSchedule: api.update, createPlaybookSchedule: api.create, previewPlaybookTargetSet: api.preview }));
vi.mock("@/features/connections/api", () => ({ CONNECTION_TARGETS_QUERY_KEY: ["test", "connection-targets"], listConnectionTargets: vi.fn().mockResolvedValue({ items: [] }) }));

const createdId = "33333333-3333-4333-8333-333333333333";
const previousId = "44444444-4444-4444-8444-444444444444";
const createdSet = { id: createdId, name: "Created set", entity_kind: "connection_target", mode: "dynamic", selector: { custom: true }, resolved_count: 2, usage: { job_templates: [], assignments: [], schedules: [] }, created_at: "", updated_at: "" };
const previousSet = { ...createdSet, id: previousId, name: "Previous set", resolved_count: 1 };
const draft = {
  form: {
    ...emptyScheduleForm(),
    name: "Edited schedule",
    jobTemplateId: "job",
    selectionMode: "dynamic" as const,
    targetsJson: '{"previous":true}',
    targetSetId: previousId,
  },
  baseline: emptyScheduleForm(),
};

function mount(state: unknown, cachedTargets?: typeof previousSet[]) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  if (cachedTargets) client.setQueryData(["playbooks", "target-sets", "all"], { items: cachedTargets });
  render(<QueryClientProvider client={client}><AllPermissions>
    <MemoryRouter initialEntries={[{ pathname: "/playbooks/schedules/new", state }]}><Routes>
      <Route path="/playbooks/schedules/new" element={<ScheduleEditorPage />} />
      <Route path="*" element={<p>Returned</p>} />
    </Routes></MemoryRouter>
  </AllPermissions></QueryClientProvider>);
}

describe("schedule editor create-and-return", () => {
  beforeEach(() => {
    window.sessionStorage.clear();
    api.create.mockReset().mockResolvedValue({ name: "Edited schedule" });
    api.list.mockReset().mockResolvedValue({ items: [createdSet, previousSet] });
    api.preview.mockReset().mockResolvedValue({ target_set: createdSet, items: [], total: 2, limit: 50, truncated: false });
  });

  it("restores the edited draft, selects the created set and consumes the flow", async () => {
    const state = startTargetSetReturnFlow("/playbooks/schedules/new", draft, { labelKey: TARGET_SET_RETURN_LABELS.schedule });
    updateTargetSetReturnFlowTarget(state, createdId);
    mount(state);
    expect(await screen.findByRole("textbox", { name: /^name$/i })).toHaveValue("Edited schedule");
    expect(screen.queryByLabelText("Dynamic selector (JSON)")).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: /dynamic target set/i })).toHaveTextContent(/Created set.*Dynamic · 2 hosts/);
    await waitFor(() => expect(readTargetSetReturnFlow(state, scheduleReturnFlowDraft)).toBeNull());
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Returned");
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({
      targets: { kind: "dynamic", target_set_id: createdId, selector: createdSet.selector },
    }));
  });

  it("waits for a successful target list refresh before consuming the new set ID", async () => {
    api.list.mockRejectedValueOnce(new Error("Service unavailable"));
    const state = startTargetSetReturnFlow("/playbooks/schedules/new", draft);
    updateTargetSetReturnFlowTarget(state, createdId);
    mount(state, [previousSet]);
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(retry).toBeEnabled();
    expect(screen.getByRole("button", { name: "Back" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
    expect(screen.getByRole("combobox", { name: /dynamic target set/i })).toHaveTextContent("Created set");
    expect(screen.getByRole("textbox", { name: /^name$/i })).toHaveValue("Edited schedule");
    expect(api.create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Returned");
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({
      targets: { kind: "dynamic", target_set_id: createdId, selector: createdSet.selector },
    }));
  });

  it.each(["complete", "truncated"])("restores a fixed schedule after a %s preview of a new set", async (result) => {
    const sets = [createdSet, previousSet].map(set => ({ ...set, mode: "static" }));
    api.list.mockResolvedValue({ items: sets });
    const item = { target_id: "11111111-1111-4111-8111-111111111111", source_id: "22222222-2222-4222-8222-222222222222" };
    const previous = { hostname: "before", ...item };
    const created = { hostname: "after", ...item, target_id: "55555555-5555-4555-8555-555555555555" };
    api.preview.mockResolvedValue({ target_set: sets[0], items: [{ ...created, name: created.hostname }], total: 1, truncated: result === "truncated" });
    const form = { ...draft.form, selectionMode: "static", targetsJson: JSON.stringify([previous]) };
    const state = startTargetSetReturnFlow("/playbooks/schedules/new", { ...draft, form });
    updateTargetSetReturnFlowTarget(state, createdId);
    mount(state);
    const complete = result === "complete";
    if (!complete) await screen.findByText(/could not resolve a complete target set/i);
    await waitFor(() => expect(screen.getByRole("combobox", { name: /snapshot target set/i }))
      .toHaveTextContent(complete ? "Created set" : "Previous set"));
    expect(api.create).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await screen.findByText("Returned");
    expect(api.create).toHaveBeenCalledWith(expect.objectContaining({
      targets: { kind: "fixed", target_set_id: complete ? createdId : previousId, targets: [complete ? created : previous] },
    }));
  });

  it("restores the edited draft and its dirty baseline after browsing the target-set list", async () => {
    const state = startTargetSetReturnFlow("/playbooks/schedules/new", draft, { labelKey: TARGET_SET_RETURN_LABELS.schedule });
    mount(state);
    expect(await screen.findByRole("textbox", { name: /^name$/i })).toHaveValue("Edited schedule");
    expect(screen.getByRole("combobox", { name: /dynamic target set/i })).toHaveTextContent("Previous set");
    expect(screen.getByText(/unsaved changes/i)).toBeInTheDocument();
  });
});
