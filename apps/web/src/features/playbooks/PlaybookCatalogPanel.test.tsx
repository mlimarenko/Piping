import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { render } from "@/test/pageChrome";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { ApiError } from "@/shared/api/client";
import i18n from "@/shared/i18n";
import { AllPermissions } from "@/test/permissions";
import { PermissionsContext, type PermissionsValue } from "@/shared/auth/permissionsContext";
import PlaybookCatalogPanel from "./PlaybookCatalogPanel";
import { ProjectsPanel } from "./ProjectsPanel";
import { PLAYBOOK_TAB_ROUTES } from "./playbookNavigation";
import type * as Api from "./api";

const mock = vi.hoisted(() => ({ catalog: vi.fn() }));
vi.mock("./api", async original => ({
  ...await original<typeof Api>(), listPlaybookCatalog: mock.catalog,
}));

function show(ui: React.ReactNode, path = "/playbooks/catalog", permissions?: PermissionsValue) {
  const content = <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
    <MemoryRouter initialEntries={[path]}>{ui}</MemoryRouter>
  </QueryClientProvider>;
  return render(permissions ? <PermissionsContext.Provider value={permissions}>{content}</PermissionsContext.Provider>
    : <AllPermissions>{content}</AllPermissions>);
}

function readable(resources: string[]): PermissionsValue {
  const can = (action: string, resource: string, scope = "entry") =>
    action === "READ" && resources.includes(resource) && scope === "entry";
  return { roles: [], userId: null, scopeKey: resources.join(","), isAdmin: false, can,
    canAny: (resource, actions, scope = "entry") => actions.some(action => can(action, resource, scope)),
    hasRole: () => false };
}

beforeEach(() => {
  mock.catalog.mockReset();
  mock.catalog.mockResolvedValue({ items: [], total: 0, limit: 100, offset: 0 });
});

describe("playbook catalog author navigation and sources", () => {
  it("keeps own and builtin as linked tabs of one catalog", async () => {
    show(<PlaybookCatalogPanel />);
    const builtin = screen.getByRole("tab", { name: i18n.t("playbooks.catalog.builtin") });
    const own = screen.getByRole("tab", { name: i18n.t("playbooks.catalog.own") });
    expect(builtin).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", builtin.id);
    expect(screen.getByRole("textbox", { name: i18n.t("playbooks.catalog.searchBuiltin") })).toBeInTheDocument();

    fireEvent.mouseDown(own);
    fireEvent.click(own);
    await waitFor(() => expect(own).toHaveAttribute("aria-selected", "true"));
    expect(screen.getByRole("tabpanel")).toHaveAttribute("aria-labelledby", own.id);
    expect(await screen.findByRole("textbox", { name: i18n.t("playbooks.catalog.searchOwn") })).toBeInTheDocument();
    await waitFor(() => expect(mock.catalog).toHaveBeenLastCalledWith(expect.objectContaining({ source: "own" }), expect.anything()));
  });

  it("selects the claimed source from a deep link", () => {
    show(<PlaybookCatalogPanel />, "/playbooks/catalog?source=own");
    expect(screen.getByRole("tab", { name: i18n.t("playbooks.catalog.own") })).toHaveAttribute("aria-selected", "true");
    expect(screen.getByRole("textbox", { name: i18n.t("playbooks.catalog.searchOwn") })).toBeInTheDocument();
  });

  it.each([403, 503])("keeps a deep link on a catalog %i and only retries a transient failure", async status => {
    const item = { id: "deep", name: "Deep linked", source: "editable", configuration: { status: "disabled" } };
    mock.catalog.mockRejectedValueOnce(new ApiError({ status, message: "private detail" }))
      .mockResolvedValueOnce({ items: [item], total: 1, limit: 100, offset: 0 });
    show(<PlaybookCatalogPanel />, "/playbooks/catalog?source=own&item=deep");
    const message = i18n.t(status === 403 ? "playbooks.catalog.denied" : "playbooks.catalog.loadFailed");
    expect(await screen.findByText(message)).toBeVisible();
    expect(screen.queryByText("private detail")).toBeNull();
    expect(screen.queryByText(i18n.t("playbooks.catalog.noLongerVisible"))).toBeNull();
    const retry = screen.queryByRole("button", { name: i18n.t("retry") });
    if (status === 403) {
      expect(retry).toBeNull();
      return;
    }
    fireEvent.click(retry!);
    expect(await screen.findByRole("heading", { name: item.name })).toHaveFocus();
  });

  it("does not offer list navigation or creation to a reader in the custom catalog", () => {
    show(<PlaybookCatalogPanel />, "/playbooks/catalog?source=own", readable(["PLAYBOOK_PROJECT", "PLAYBOOK_JOB_TEMPLATE"]));
    expect(screen.queryByRole("link")).toBeNull();
    expect(screen.queryByRole("button", { name: i18n.t("create") })).toBeNull();
  });

  it.each(["own", "builtin"])("keeps author lists out of the %s catalog even with full permissions", source => {
    show(<PlaybookCatalogPanel />, `/playbooks/catalog?source=${source}`);
    expect(screen.queryByRole("link", { name: i18n.t("navItems.projects") })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: i18n.t("navItems.jobTemplates") })).not.toBeInTheDocument();
    expect(!!screen.queryByRole("button", { name: i18n.t("create") })).toBe(source === "own");
  });

  it.each(["system", "example"] as const)("shows the %s source label in builtin details", async (source) => {
    const item = { id: source, project_id: source, name: `Item ${source}`, source, configuration: { status: "requires_setup" } };
    mock.catalog.mockResolvedValue({ items: [item], total: 1, limit: 100, offset: 0 });
    show(<PlaybookCatalogPanel />);
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(item.name) }));
    const card = await screen.findByRole("region", { name: item.name });
    expect(within(card).getByText(i18n.t(`playbooks.catalog.source.${source}`))).toBeInTheDocument();
  });

  it("shows the concise localized description and no raw revision for a known product slug", async () => {
    const item = {
      id: "known", project_id: "project", slug: "system-exporter-discovery",
      name: "Exporter discovery", source: "example" as const,
      description: "Built-in system playbook: reads running services, processes, containers and listening sockets.",
      revision: { id: "00000000-0000-4000-8000-000000000217" },
      configuration: { status: "requires_setup" as const },
    };
    mock.catalog.mockResolvedValue({ items: [item], total: 1, limit: 100, offset: 0 });
    show(<PlaybookCatalogPanel />);
    fireEvent.click(await screen.findByRole("button", { name: new RegExp(item.name) }));
    const card = await screen.findByRole("region", { name: item.name });
    expect(within(card).getByText(i18n.t("playbooks.catalog.knownDescription.exporterDiscovery"))).toBeInTheDocument();
    expect(within(card).queryByText(item.description)).not.toBeInTheDocument();
    expect(within(card).queryByText(item.revision.id)).not.toBeInTheDocument();
  });

  it("offers configuration as the single action for a disabled job with rights", async () => {
    const item = {
      id: "disabled", project_id: "project", name: "Disabled job", source: "editable" as const,
      template_id: "template", revision: { id: "revision" },
      configuration: { status: "disabled" as const },
    };
    mock.catalog.mockResolvedValue({ items: [item], total: 1, limit: 100, offset: 0 });
    show(<PlaybookCatalogPanel />, "/playbooks/catalog?source=own");
    fireEvent.click(await screen.findByRole("button", { name: /Disabled job/ }));
    const card = await screen.findByRole("region", { name: item.name });
    expect(within(card).getAllByText(i18n.t("playbooks.catalog.status.disabled"))).toHaveLength(1);
    expect(within(card).getByText(i18n.t("playbooks.catalog.explanation.disabled"))).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: i18n.t("playbooks.catalog.prepare") })).not.toBeInTheDocument();
    expect(within(card).getByRole("link", { name: i18n.t("playbooks.catalog.editJob") }))
      .toHaveAttribute("href", expect.stringMatching(new RegExp(`^/playbooks/jobs/${item.template_id}/edit`)));
  });

  it("does not tell a reader without update rights to edit a disabled job", async () => {
    const item = {
      id: "disabled-readonly", project_id: "project", name: "Disabled read-only job", source: "editable" as const,
      template_id: "template", revision: { id: "revision" },
      configuration: { status: "disabled" as const },
    };
    mock.catalog.mockResolvedValue({ items: [item], total: 1, limit: 100, offset: 0 });
    show(<PlaybookCatalogPanel />, "/playbooks/catalog?source=own", readable(["PLAYBOOK_PROJECT_REVISION"]));
    fireEvent.click(await screen.findByRole("button", { name: /Disabled read-only job/ }));
    const card = await screen.findByRole("region", { name: item.name });
    expect(within(card).getByText(i18n.t("playbooks.catalog.explanation.disabledNoRights"))).toBeInTheDocument();
    expect(within(card).queryByText(i18n.t("playbooks.catalog.explanation.disabled"))).not.toBeInTheDocument();
    expect(within(card).queryByRole("link", { name: i18n.t("playbooks.catalog.editJob") })).not.toBeInTheDocument();
  });

  it("points a missing execution environment at the environment settings", async () => {
    const item = {
      id: "environment", project_id: "project", name: "Environment job", source: "editable" as const,
      template_id: "template", revision: { id: "revision" },
      configuration: { status: "unavailable" as const, reason: "execution_environment_unavailable" as const },
    };
    mock.catalog.mockResolvedValue({ items: [item], total: 1, limit: 100, offset: 0 });
    show(<PlaybookCatalogPanel />, "/playbooks/catalog?source=own");
    fireEvent.click(await screen.findByRole("button", { name: /Environment job/ }));
    const card = await screen.findByRole("region", { name: item.name });
    expect(within(card).queryByRole("button", { name: i18n.t("playbooks.catalog.prepare") })).not.toBeInTheDocument();
    expect(within(card).getByRole("link", { name: i18n.t("playbooks.catalog.openEnvironments") }))
      .toHaveAttribute("href", PLAYBOOK_TAB_ROUTES["execution-environments"]);
    expect(within(card).getByRole("link", { name: i18n.t("playbooks.catalog.editJob") }))
      .toHaveAttribute("data-variant", "link");
  });

  it("leaves a built-in example without a job without a focal action", async () => {
    const item = { id: "example", project_id: "project", name: "Example", source: "example" as const,
      configuration: { status: "requires_setup" as const } };
    mock.catalog.mockResolvedValue({ items: [item], total: 1, limit: 100, offset: 0 });
    show(<PlaybookCatalogPanel />);
    fireEvent.click(await screen.findByRole("button", { name: /Example/ }));
    const card = await screen.findByRole("region", { name: item.name });
    expect(within(card).queryByRole("button", { name: i18n.t("playbooks.catalog.prepare") })).not.toBeInTheDocument();
    expect(within(card).getAllByRole("button").filter(button => button.getAttribute("data-variant") === "default")).toHaveLength(0);
    expect(within(card).getByText(i18n.t("playbooks.catalog.explanation.requires_setup"))).toBeInTheDocument();
  });

  it("returns focus to the selected row after Escape from a deep link", async () => {
    const item = { id: "deep", project_id: "project", name: "Deep linked", source: "editable" as const,
      template_id: "template", revision: { id: "revision" },
      configuration: { status: "configured" as const } };
    mock.catalog.mockResolvedValue({ items: [item], total: 1, limit: 100, offset: 0 });
    show(<PlaybookCatalogPanel />, "/playbooks/catalog?source=own&item=deep");
    const card = await screen.findByRole("region", { name: item.name });
    expect(card.getElementsByTagName("h2")[0]).toHaveFocus();
    fireEvent.keyDown(card, { key: "Escape" });
    await waitFor(() => expect(screen.getByRole("button", { name: new RegExp(item.name) })).toHaveFocus());
    expect(screen.queryByRole("region", { name: item.name })).not.toBeInTheDocument();
  });

  it("keeps one primary command for a configured card", async () => {
    const item = {
      id: "job", project_id: "project", name: "Deploy", source: "editable" as const,
      template_id: "template", revision: { id: "revision" },
      configuration: { status: "configured" as const },
    };
    mock.catalog.mockResolvedValue({ items: [item], total: 1, limit: 100, offset: 0 });
    show(<PlaybookCatalogPanel />, "/playbooks/catalog?source=own");
    fireEvent.click(await screen.findByRole("button", { name: /Deploy/ }));
    const card = await screen.findByRole("region", { name: item.name });
    const primary = within(card).getAllByRole("button").filter(button => button.getAttribute("data-variant") === "default");
    expect(primary).toHaveLength(1);
    expect(primary[0]).toHaveTextContent(i18n.t("playbooks.catalog.prepare"));
  });

  it("renders the system source label on a system project row", () => {
    const project: Api.Project = { id: "system-project", name: "System project", source: { kind: "system", key: "catalog" },
      created_at: "2026-01-01", updated_at: "2026-01-01" };
    show(<ProjectsPanel projects={[project]} loading={false} error={null} onRetry={vi.fn()} />);
    const link = screen.getByRole("link", { name: project.name });
    expect(link).toHaveAttribute("href", "/playbooks/projects/system-project/files");
    const row = link.closest("tr");
    expect(row).not.toBeNull();
    expect(within(row!).queryByRole("button")).toBeNull();
    expect(within(row!).getByText(i18n.t("playbooks.catalog.source.system"))).toBeInTheDocument();
    expect(within(row!).queryByText("Git")).not.toBeInTheDocument();
  });
});
