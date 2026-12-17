import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import "@/shared/i18n";
import ObjectResponsibilityPanel from "./ObjectResponsibilityPanel";

const mocks = vi.hoisted(() => ({
  get: vi.fn(), owner: vi.fn(), add: vi.fn(), remove: vi.fn(), list: vi.fn(), can: vi.fn(),
}));
vi.mock("../../objectResponsibility", () => ({
  getObjectResponsibility: mocks.get, setObjectOwner: mocks.owner,
  addObjectContact: mocks.add, deleteObjectContact: mocks.remove,
}));
vi.mock("../../api", () => ({ listAllResources: mocks.list }));
vi.mock("@/shared/auth/permissionsContext", () => ({ usePermissions: () => ({ can: mocks.can }) }));

const objectId = "11111111-1111-4111-8111-111111111111";
const renderPanel = (objectType = "dcim.device", client = new QueryClient({ defaultOptions: { queries: { retry: false } } })) => render(
  <QueryClientProvider client={client}>
    <ObjectResponsibilityPanel objectType={objectType} objectId={objectId} />
  </QueryClientProvider>,
);

describe("ObjectResponsibilityPanel", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.can.mockReturnValue(true);
    mocks.get.mockResolvedValue({
      supports_owner: true, owner: { id: "owner-1", name: "NetOps Team", group_name: "Infrastructure" },
      contacts: [{ id: "assignment-1", contact_id: "contact-1", contact_name: "Elena Petrova", contact_email: "elena@example.com", role_name: "On-Call", priority: "primary" }],
    });
    mocks.list.mockImplementation((entity: string) => Promise.resolve(
      entity === "Owners" ? [{ id: "owner-2", name: "Platform Team" }] :
        entity === "Contacts" ? [{ id: "contact-2", name: "Ivan" }] : [{ id: "role-1", name: "Escalation" }],
    ));
    mocks.owner.mockResolvedValue({});
    mocks.add.mockResolvedValue({});
    mocks.remove.mockResolvedValue(undefined);
  });

  it("keeps contact actions in the expanded section and requires a named contact and role", async () => {
    renderPanel("virtualization.virtualmachine");
    const toggle = await screen.findByRole("button", { name: /^Contacts/ });
    expect(screen.queryByText("Elena Petrova")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Assign contact" })).not.toBeInTheDocument();
    expect(mocks.list).not.toHaveBeenCalled();
    fireEvent.click(toggle);
    expect(screen.getByText("Elena Petrova")).toBeInTheDocument();
    expect(screen.getByText("elena@example.com")).toBeInTheDocument();
    expect(screen.getByText("On-Call")).toBeInTheDocument();
    expect(mocks.list).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Assign contact" }));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledTimes(2));
    fireEvent.click(await screen.findByRole("combobox", { name: "Contact" }));
    fireEvent.click(await screen.findByRole("option", { name: /Ivan/ }));
    expect(screen.getByRole("button", { name: "Assign contact" })).toBeDisabled();
    expect(mocks.add).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("combobox", { name: "Contact Role" }));
    fireEvent.click(await screen.findByRole("option", { name: /Escalation/ }));
    fireEvent.keyDown(screen.getByLabelText("Priority"), { key: "ArrowDown" });
    fireEvent.click(screen.getByRole("option", { name: "Secondary" }));
    fireEvent.click(screen.getByRole("button", { name: "Assign contact" }));
    await waitFor(() => expect(mocks.add).toHaveBeenCalledWith({
      object_type: "virtualization.virtualmachine", object_id: objectId,
      contact_id: "contact-2", role_id: "role-1", priority: "secondary",
    }));
    fireEvent.click(toggle);
    expect(screen.queryByRole("button", { name: /Remove Elena/ })).not.toBeInTheDocument();
  });

  it("selects and clears an owner by name using the update operation", async () => {
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Owner" }));
    expect(screen.getByText("NetOps Team")).toBeInTheDocument();
    expect(screen.getByText("Infrastructure")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Change owner" }));
    await waitFor(() => expect(mocks.list).toHaveBeenCalledWith("Owners"));
    await waitFor(() => expect(screen.getByRole("combobox", { name: "Owner" })).toBeEnabled());
    fireEvent.click(screen.getByRole("combobox", { name: "Owner" }));
    fireEvent.click(await screen.findByRole("option", { name: /Platform Team/ }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(mocks.owner).toHaveBeenCalledWith({ object_type: "dcim.device", object_id: objectId, owner_id: "owner-2" }));
    fireEvent.click(await screen.findByRole("button", { name: "Change owner" }));
    fireEvent.click(screen.getByRole("button", { name: "Clear owner" }));
    await waitFor(() => expect(mocks.owner).toHaveBeenCalledWith({ object_type: "dcim.device", object_id: objectId, owner_id: null }));
  });

  it("refreshes the host and assignments list after removing a contact", async () => {
    const client = new QueryClient();
    const countKey = ["inspector", "relation", "contacts", "ipam.prefix", objectId, "reader", "count"];
    const listKey = ["inventory", "resources", "Contact Assignments", "page"];
    client.setQueryData(countKey, 1);
    client.setQueryData(listKey, { total: 1 });
    renderPanel("ipam.prefix", client);
    fireEvent.click(await screen.findByRole("button", { name: /^Contacts/ }));
    fireEvent.click(screen.getByRole("button", { name: "Remove Elena Petrova" }));
    await waitFor(() => expect(mocks.remove).toHaveBeenCalledWith("assignment-1"));
    await waitFor(() => expect(client.getQueryState(countKey)?.isInvalidated).toBe(true));
    expect(client.getQueryState(listKey)?.isInvalidated).toBe(true);
  });

  it("does not fetch options or expose commands for read-only access", async () => {
    mocks.can.mockImplementation((action: string) => action === "READ");
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Owner" }));
    fireEvent.click(screen.getByRole("button", { name: /^Contacts/ }));
    expect(screen.getByText("NetOps Team")).toBeInTheDocument();
    expect(screen.getByText("Elena Petrova")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Change owner" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Assign contact" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Remove Elena/ })).not.toBeInTheDocument();
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("can edit the owner without creating or deleting contact assignments", async () => {
    mocks.can.mockImplementation((action: string) => action === "UPDATE" || action === "READ");
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Owner" }));
    fireEvent.click(screen.getByRole("button", { name: /^Contacts/ }));
    expect(screen.getByRole("button", { name: "Change owner" })).toBeVisible();
    expect(screen.queryByRole("button", { name: "Assign contact" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Remove Elena/ })).not.toBeInTheDocument();
    expect(mocks.list).not.toHaveBeenCalled();
  });

  it("does not expose collection writes for an object-scoped editor", async () => {
    mocks.can.mockImplementation((action: string, _resource: string, scope?: string) =>
      action === "READ" || scope !== "entry");
    renderPanel();
    fireEvent.click(await screen.findByRole("button", { name: "Owner" }));
    fireEvent.click(screen.getByRole("button", { name: /^Contacts/ }));
    expect(screen.queryByRole("button", { name: "Change owner" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Assign contact" })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /Remove Elena/ })).not.toBeInTheDocument();
  });

  it("reports load errors without exposing backend messages and retries", async () => {
    mocks.get.mockRejectedValueOnce(new Error("secret backend detail"));
    renderPanel();
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load owner and contacts.");
    expect(alert).not.toHaveTextContent("secret backend detail");
    fireEvent.click(within(alert).getByRole("button", { name: "Retry" }));
    expect(await screen.findByRole("button", { name: /^Contacts/ })).toBeInTheDocument();
  });
});
