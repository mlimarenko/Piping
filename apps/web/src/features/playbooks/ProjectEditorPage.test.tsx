import { fireEvent, screen, waitFor } from "@testing-library/react";
import { render } from "@/test/pageChrome";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useParams } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/shared/i18n";
import { AllPermissions } from "@/test/permissions";
import { PermissionsContext } from "@/shared/auth/permissionsContext";
import ProjectEditorPage from "./ProjectEditorPage";
import { projectEditorNewForSourceHref } from "./playbookEditorRoutes";

const api = vi.hoisted(() => ({ createProject: vi.fn(), listExecutionEnvironments: vi.fn() }));
const authApi = vi.hoisted(() => ({ records: vi.fn() }));
const notify = vi.hoisted(() => vi.fn());
vi.mock("./api", () => api);
vi.mock("@/shared/lib/notifications", () => ({ notify }));
vi.mock("@/features/connections/connection-config/api", () => ({ listRecords: authApi.records }));

function Destination() {
  const { projectId } = useParams();
  const location = useLocation();
  return <><p>Created project {projectId}</p><output data-testid="project-destination">{location.pathname + location.search}</output></>;
}
function renderPage(allow = true, path = "/playbooks/projects/new") {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const content = <MemoryRouter initialEntries={[path]}><Routes><Route path="/playbooks/projects/new" element={<ProjectEditorPage />} /><Route path="/playbooks/projects/:projectId/:section" element={<Destination />} /></Routes></MemoryRouter>;
  render(<QueryClientProvider client={client}>{allow ? <AllPermissions>{content}</AllPermissions> : <PermissionsContext.Provider value={{ roles: [], userId: null, scopeKey: "test-fixture", isAdmin: false, can: (action, resource) => !(action === "CREATE" && resource === "PLAYBOOK_PROJECT"), canAny: () => false, hasRole: () => false }}>{content}</PermissionsContext.Provider>}</QueryClientProvider>);
}

describe("create project", () => {
  beforeEach(() => { vi.resetAllMocks(); api.listExecutionEnvironments.mockResolvedValue({ items: [] }); authApi.records.mockResolvedValue([]); });
  it("uses the returned project identity after creation", async () => {
    api.createProject.mockResolvedValue({ id: "created", name: "Ops", source: { kind: "editable" } });
    renderPage();
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Ops" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(api.createProject).toHaveBeenCalledWith({ name: "Ops", description: null, source: { kind: "editable" } }));
    expect(await screen.findByText("Created project created")).toBeInTheDocument();
    expect(api.listExecutionEnvironments).not.toHaveBeenCalled();
  });
  it("retains the entered draft on failure", async () => {
    api.createProject.mockRejectedValue({ message: "offline" });
    renderPage();
    const name = screen.getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "Draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("error", "Could not create the project. Your changes are preserved."));
    expect(name).toHaveValue("Draft");
  });
  it("does not create without project create permission", () => {
    renderPage(false);
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Draft" } });
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    expect(api.createProject).not.toHaveBeenCalled();
  });

  it("creates a Git project with an inline write-only token", async () => {
    // The create path submits the token directly and keeps the source anonymous.
    api.createProject.mockResolvedValue({ id: "created", name: "Ops", source: { kind: "git" } });
    const returnTo = "/playbooks/catalog?source=own";
    renderPage(true, projectEditorNewForSourceHref("git", returnTo));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Ops" } });
    expect(screen.queryByRole("combobox", { name: "Project source" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: "Repository URL" }), { target: { value: "https://git.example/ops.git" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Branch or commit" }), { target: { value: "ops-checks" } });
    fireEvent.click(screen.getByRole("combobox", { name: "Authentication" }));
    expect(await screen.findByRole("option", { name: "No credentials" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "Token" }));
    expect(screen.queryByRole("combobox", { name: "Secret" })).not.toBeInTheDocument();
    expect(screen.queryByText("Advanced: raw ID")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("Username")).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Access token"), { target: { value: "ghp_read_only" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(api.createProject).toHaveBeenCalledWith({
      name: "Ops",
      description: null,
      source: { kind: "git", url: "https://git.example/ops.git", reference: "ops-checks", auth: { kind: "anonymous" } },
      new_credential: { value: "ghp_read_only" },
    }));
    expect(await screen.findByTestId("project-destination")).toHaveTextContent(`/playbooks/projects/created/source?returnTo=${encodeURIComponent(returnTo)}`);
  });

  it("shows the username only for HTTPS basic and never a secret picker", async () => {
    renderPage(true, projectEditorNewForSourceHref("git", "/playbooks/catalog?source=own"));
    fireEvent.change(screen.getByRole("textbox", { name: "Name" }), { target: { value: "Ops" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Repository URL" }), { target: { value: "https://git.example/ops.git" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Branch or commit" }), { target: { value: "main" } });
    fireEvent.click(screen.getByRole("combobox", { name: "Authentication" }));
    fireEvent.click(await screen.findByRole("option", { name: "Username and token" }));
    expect(screen.getByLabelText("Username")).toBeInTheDocument();
    expect(screen.getByLabelText("Access token")).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: "Secret" })).not.toBeInTheDocument();
  });

  it("clears the write-only token after a failed create", async () => {
    api.createProject.mockRejectedValue({ message: "offline" });
    renderPage(true, projectEditorNewForSourceHref("git", "/playbooks/catalog?source=own"));
    const name = screen.getByRole("textbox", { name: "Name" });
    fireEvent.change(name, { target: { value: "Ops" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Repository URL" }), { target: { value: "https://git.example/ops.git" } });
    fireEvent.change(screen.getByRole("textbox", { name: "Branch or commit" }), { target: { value: "main" } });
    fireEvent.click(screen.getByRole("combobox", { name: "Authentication" }));
    fireEvent.click(await screen.findByRole("option", { name: "Token" }));
    const token = screen.getByLabelText("Access token");
    fireEvent.change(token, { target: { value: "ghp_should_clear" } });
    fireEvent.click(screen.getByRole("button", { name: "Save and continue" }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("error", "Could not create the project. Your changes are preserved."));
    expect(token).toHaveValue("");
    expect(name).toHaveValue("Ops");
  });

});
