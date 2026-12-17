import { fireEvent, screen, waitFor } from "@testing-library/react";
import { render } from "@/test/pageChrome";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AllPermissions } from "@/test/permissions";
import { PermissionsContext, type PermissionsValue } from "@/shared/auth/permissionsContext";
import ApplicationEditorPage from "./ApplicationEditorPage";

const catalog = vi.hoisted(() => ({
  listApplicationRoles: vi.fn(), createApplicationRole: vi.fn(), updateApplicationRole: vi.fn(), deleteApplicationRole: vi.fn(),
  listApplications: vi.fn(), getApplication: vi.fn(), createApplication: vi.fn(), updateApplication: vi.fn(), deleteApplication: vi.fn(),
  listDataflowGroups: vi.fn(), getDataflowGroup: vi.fn(), createDataflowGroup: vi.fn(), updateDataflowGroup: vi.fn(), deleteDataflowGroup: vi.fn(),
  listAddressGroups: vi.fn(), getAddressGroup: vi.fn(), createAddressGroup: vi.fn(), updateAddressGroup: vi.fn(), deleteAddressGroup: vi.fn(),
  bulkDataflows: vi.fn(),
}));
const api = vi.hoisted(() => ({ listAllResources: vi.fn() }));
const customFieldsApi = vi.hoisted(() => ({ listContentTypes: vi.fn(), listCustomFields: vi.fn(), listChoiceSets: vi.fn() }));
vi.mock("./dataflowCatalog-api", () => catalog);
vi.mock("./api", () => api);
vi.mock("./custom-fields-api", async original => ({ ...(await original()), ...customFieldsApi }));

const application = { id: "app-1", name: "Payments", role_id: "role-1", description: "Card payments", comments: "note", owner_id: "owner-1", tenant_id: "tenant-1", tags: ["tag-1"] };
const role = { id: "role-1", name: "Core", description: "", comments: "", owner_id: null };

function mount(path: string, permissions?: PermissionsValue) {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  const content = <MemoryRouter initialEntries={[path]}><Routes>
    <Route path="/" element={<div data-testid="home-route">Home</div>} />
    <Route path="/inventory/dataflows/applications" element={<div>Applications list</div>} />
    <Route path="/inventory/dataflows/applications/new" element={<ApplicationEditorPage />} />
    <Route path="/inventory/dataflows/applications/:id/edit" element={<ApplicationEditorPage />} />
  </Routes></MemoryRouter>;
  render(<QueryClientProvider client={client}>
    {permissions ? <PermissionsContext.Provider value={permissions}>{content}</PermissionsContext.Provider> : <AllPermissions>{content}</AllPermissions>}
  </QueryClientProvider>);
  return client;
}

function permissionsWithoutRead(): PermissionsValue {
  return {
    roles: [], isAdmin: false, userId: "test-no-read", scopeKey: "test:no-read",
    can: action => action !== "READ",
    canAny: (_resource, actions) => actions.some(action => action !== "READ"),
    hasRole: () => false,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  catalog.listApplications.mockResolvedValue([application]);
  catalog.listApplicationRoles.mockResolvedValue([role]);
  catalog.getApplication.mockResolvedValue(application);
  catalog.updateApplication.mockResolvedValue(application);
  catalog.createApplication.mockResolvedValue(application);
  api.listAllResources.mockResolvedValue([{ id: "owner-1", name: "Alice" }, { id: "tenant-1", name: "Acme" }, { id: "tag-1", name: "prod" }]);
  customFieldsApi.listContentTypes.mockResolvedValue([]);
  customFieldsApi.listCustomFields.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
  customFieldsApi.listChoiceSets.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
});

describe("application editor", () => {
  it("loads applicable application fields on create and submits their values", async () => {
    customFieldsApi.listContentTypes.mockResolvedValue([{ id: "ct-app", token: "inventory.application", supported_for_custom_fields: true, capabilities: { custom_fields: true } }]);
    customFieldsApi.listCustomFields.mockResolvedValue({ items: [{
      id: "cf-1", name: "approval", label: "Approval", field_type: "text", required: true,
      is_secret: false, ui_editable: "yes", ui_visible: "always", weight: 100, group_name: "", default_value: null,
    }], total: 1, limit: 100, offset: 0 });
    mount("/inventory/dataflows/applications/new");
    const approval = await screen.findByRole("textbox", { name: "Approval" });
    expect(customFieldsApi.listCustomFields).toHaveBeenCalledWith({ limit: 100, offset: 0, subject: JSON.stringify({ content_type: "inventory.application" }) }, expect.any(AbortSignal));
    fireEvent.change(screen.getByRole("textbox", { name: /^Application name/ }), { target: { value: "Billing" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(approval).toHaveFocus();
    expect(screen.getByRole("alert")).toHaveTextContent("Approval");
    expect(approval).toHaveAccessibleDescription(/Approval/);
    expect(approval).toBeInvalid();
    expect(catalog.createApplication).not.toHaveBeenCalled();
    fireEvent.change(approval, { target: { value: "CAB-42" } });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(approval).toBeValid();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(catalog.createApplication).toHaveBeenCalledWith(expect.objectContaining({ custom_field_data: { approval: "CAB-42" } })));
  });

  it("reports an unrepresentable datetime at the field and focuses it before save", async () => {
    customFieldsApi.listContentTypes.mockResolvedValue([{ id: "ct-app", token: "inventory.application", supported_for_custom_fields: true, capabilities: { custom_fields: true } }]);
    customFieldsApi.listCustomFields.mockResolvedValue({ items: [{
      id: "cf-date", name: "observed_at", label: "Observed at", field_type: "datetime", required: false,
      is_secret: false, ui_editable: "yes", ui_visible: "always", weight: 100, group_name: "", default_value: null,
    }], total: 1, limit: 100, offset: 0 });
    mount("/inventory/dataflows/applications/new");
    const observed = await screen.findByLabelText("Observed at", { selector: 'input[type="datetime-local"]' });
    fireEvent.change(screen.getByRole("textbox", { name: /^Application name/ }), { target: { value: "Draft" } });
    fireEvent.change(observed, { target: { value: "999999-01-01T00:00" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(observed).toBeInvalid();
    expect(observed).toHaveFocus();
    expect(observed).toHaveAccessibleDescription('Check the value in "Observed at".');
    expect(catalog.createApplication).not.toHaveBeenCalled();
    fireEvent.change(observed, { target: { value: "2026-12-12T10:00" } });
    expect(observed).toBeValid();
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(catalog.createApplication).toHaveBeenCalledTimes(1));
    expect(catalog.createApplication.mock.calls[0]![0].custom_field_data).toEqual({
      observed_at: new Date("2026-12-12T10:00:00").toISOString(),
    });
  });

  it("creates with CREATE without READ and sends no fabricated custom fields", async () => {
    mount("/inventory/dataflows/applications/new", permissionsWithoutRead());
    const name = await screen.findByRole("textbox", { name: /^Application name/ });
    fireEvent.change(name, { target: { value: "Draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(catalog.createApplication).toHaveBeenCalledTimes(1));
    expect(customFieldsApi.listContentTypes).not.toHaveBeenCalled();
    expect(customFieldsApi.listCustomFields).not.toHaveBeenCalled();
    expect(catalog.createApplication.mock.calls[0]![0]).not.toHaveProperty("custom_field_data");
    expect(catalog.listApplicationRoles).not.toHaveBeenCalled();
    expect(api.listAllResources).not.toHaveBeenCalled();
    expect(await screen.findByTestId("home-route")).toBeVisible();
  });

  it("suspends a draft across loss of inventory read access and restores its custom values", async () => {
    const client = new QueryClient();
    const limited = permissionsWithoutRead();
    const reader = { ...limited, can: () => true };
    const view = (access: PermissionsValue) => <QueryClientProvider client={client}>
      <PermissionsContext.Provider value={access}><MemoryRouter><ApplicationEditorPage /></MemoryRouter></PermissionsContext.Provider>
    </QueryClientProvider>;
    customFieldsApi.listContentTypes.mockResolvedValue([{ token: "inventory.application", supported_for_custom_fields: true }]);
    customFieldsApi.listCustomFields.mockResolvedValue({ items: [{
      id: "cf-1", name: "approval", label: "Approval", field_type: "text", required: false,
      is_secret: false, ui_editable: "yes", ui_visible: "always", weight: 100, group_name: "", default_value: null,
    }], total: 1, limit: 100, offset: 0 });
    const { rerender } = render(view(reader));
    const name = screen.getByRole("textbox", { name: /^Application name/ });
    fireEvent.change(name, { target: { value: "Payments" } });
    fireEvent.change(await screen.findByRole("textbox", { name: "Approval" }), { target: { value: "Approved" } });
    rerender(view(limited));
    expect(screen.queryByRole("textbox", { name: "Approval" })).toBeNull();
    expect(screen.getByRole("alert")).toHaveTextContent(/read access was revoked/);
    expect(screen.queryByRole("button", { name: "Create" })).toBeNull();
    expect(catalog.createApplication).not.toHaveBeenCalled();
    rerender(view(reader));
    expect(await screen.findByRole("textbox", { name: "Approval" })).toHaveValue("Approved");
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(catalog.createApplication).toHaveBeenCalledWith(expect.objectContaining({ custom_field_data: { approval: "Approved" } })));
  });

  it("does not mistake an unavailable content type catalogue for an unsupported type", async () => {
    customFieldsApi.listContentTypes.mockRejectedValueOnce(new Error("offline"));
    mount("/inventory/dataflows/applications/new");
    const name = screen.getByRole("textbox", { name: /^Application name/ });
    fireEvent.change(name, { target: { value: "Draft" } });
    const retry = await screen.findByRole("button", { name: /^Retry: Custom fields$/i });
    const create = screen.getByRole("button", { name: "Create" });
    fireEvent.click(create);
    expect(screen.getByRole("alert")).toHaveFocus();
    expect(catalog.createApplication).not.toHaveBeenCalled();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(name).toHaveValue("Draft");
    expect(catalog.createApplication).not.toHaveBeenCalled();
    fireEvent.click(create);
    await waitFor(() => expect(catalog.createApplication).toHaveBeenCalledTimes(1));
  });

  it("loads an application and updates it with the catalog payload", async () => {
    mount("/inventory/dataflows/applications/app-1/edit");
    expect(await screen.findByRole("heading", { level: 1, name: "Application — Payments" })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: /^Application name/ }), { target: { value: "Payments EU" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(catalog.updateApplication).toHaveBeenCalledWith("app-1", expect.objectContaining({
      name: "Payments EU", role_id: "role-1", description: "Card payments", comments: "note",
      owner_id: "owner-1", tenant_id: "tenant-1", tags: ["tag-1"],
    })));
    expect(await screen.findByText("Applications list")).toBeInTheDocument();
  });

  it("withdraws an inaccessible record and resumes the local draft after a successful retry", async () => {
    const client = mount("/inventory/dataflows/applications/app-1/edit");
    const name = await screen.findByDisplayValue("Payments");
    fireEvent.change(name, { target: { value: "Payments draft" } });
    catalog.getApplication.mockRejectedValueOnce(new Error("denied"));
    await client.refetchQueries({ queryKey: ["inventory", "catalog", "applications", "app-1"] });
    const retry = await screen.findByRole("button", { name: "Retry" });
    expect(screen.queryByDisplayValue("Payments draft")).toBeNull();
    expect(screen.queryByRole("button", { name: "Save Changes" })).toBeNull();
    fireEvent.click(retry);
    expect(await screen.findByDisplayValue("Payments draft")).toBeVisible();
    expect(catalog.updateApplication).not.toHaveBeenCalled();
  });

  it("allows explicit clearing but never offers cached roles after a failed refresh", async () => {
    const client = mount("/inventory/dataflows/applications/app-1/edit");
    const field = await screen.findByRole("combobox", { name: "Role" });
    await waitFor(() => expect(field).toHaveTextContent("Core"));
    catalog.listApplicationRoles.mockRejectedValueOnce(new Error("offline"));
    await client.refetchQueries({ queryKey: ["inventory", "catalog", "application-roles"] });
    await screen.findByRole("alert");
    expect(field).toHaveTextContent("Name unavailable");
    fireEvent.click(field);
    expect(screen.queryByRole("option", { name: "Core" })).not.toBeInTheDocument();
    fireEvent.click(await screen.findByRole("option", { name: "No role" }));
    const retry = screen.getByRole("button", { name: "Retry" });
    retry.focus();
    fireEvent.click(retry);
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(field).toHaveTextContent("No role");
    expect(field).toHaveFocus();
    fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
    await waitFor(() => expect(catalog.updateApplication).toHaveBeenCalledWith("app-1", expect.objectContaining({ role_id: null })));
  });

  it.each([["Owners", "Owner", "owner_id"], ["Tenants", "Tenant", "tenant_id"]])(
    "keeps focus on Retry after clearing an unavailable %s reference", async (entity, label, key) => {
      const client = mount("/inventory/dataflows/applications/app-1/edit");
      const clear = await screen.findByRole("button", { name: `Clear: ${label}` });
      await waitFor(() => expect(clear).toBeEnabled());
      api.listAllResources.mockRejectedValueOnce(new Error("offline"));
      await client.refetchQueries({ queryKey: ["inventory", "resources", entity, "options"] });
      const retry = await screen.findByRole("button", { name: `Retry: ${label}` });
      clear.focus();
      fireEvent.click(clear);
      expect(retry).toHaveFocus();
      fireEvent.click(retry);
      await waitFor(() => expect(document.activeElement?.id).toBe(retry.getAttribute("aria-controls")));
      fireEvent.click(screen.getByRole("button", { name: "Save Changes" }));
      await waitFor(() => expect(catalog.updateApplication).toHaveBeenCalledWith("app-1", expect.objectContaining({
        owner_id: "owner-1", tenant_id: "tenant-1", [key]: null,
      })));
    },
  );

  it("requires a name and sends the selected role on create", async () => {
    mount("/inventory/dataflows/applications/new");
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(screen.getByRole("alert")).toHaveTextContent("Required");
    expect(catalog.createApplication).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox", { name: /^Application name/ }), { target: { value: "Billing" } });
    const role = screen.getByRole("combobox", { name: "Role" });
    await waitFor(() => expect(role).toBeEnabled());
    fireEvent.click(role);
    fireEvent.click(await screen.findByRole("option", { name: "Core" }));
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await waitFor(() => expect(catalog.createApplication).toHaveBeenCalledWith(expect.objectContaining({
      name: "Billing", role_id: "role-1", description: "", comments: "", owner_id: null, tenant_id: null, tags: [],
    })));
  });
});
