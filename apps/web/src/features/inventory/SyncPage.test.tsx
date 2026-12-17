import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { StrictMode } from "react";
import { render } from "@/test/pageChrome";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, useLocation } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";

import "@/shared/i18n";
import { changeAppLanguage } from "@/shared/i18n";
import en from "@/shared/i18n/locales/en";
import { AllPermissions } from "@/test/permissions";
import { PermissionsContext, type PermissionsValue } from "@/shared/auth/permissionsContext";
import { ApiError } from "@/shared/api/client";
import type { MappingConfiguration, SyncProvider } from "@/shared/api/types";
import SyncPage from "./SyncPage";
import type * as SyncApi from "./sync-api";

const apiMocks = vi.hoisted(() => ({
  listProviders: vi.fn(),
  getProvider: vi.fn(),
  createProvider: vi.fn(),
  updateProvider: vi.fn(),
  deleteProvider: vi.fn(),
  validateProvider: vi.fn(),
  createSyncJob: vi.fn(),
  getLatestSyncJob: vi.fn(),
  getSourcePrincipal: vi.fn(),
  updateSourcePrincipal: vi.fn(),
}));

vi.mock("@/features/inventory/sync-api", async (original) => ({
  ...await original<typeof SyncApi>(),
  ...apiMocks,
}));

const mappingApiMocks = vi.hoisted(() => ({
  listMappingConfigurations: vi.fn(),
  getSourceCatalogue: vi.fn(),
}));
vi.mock("@/features/inventory/sync-mapping-api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    listMappingConfigurations: mappingApiMocks.listMappingConfigurations,
    getSourceCatalogue: mappingApiMocks.getSourceCatalogue,
  };
});

const notifyMock = vi.hoisted(() => vi.fn());
vi.mock("@/shared/lib/notifications", () => ({ notify: notifyMock }));

vi.mock("@/shared/hooks/useTablePageSize", () => ({
  useTablePageSize: () => ({ value: 25, setValue: vi.fn() }),
}));

const NETBOX_PROVIDER: SyncProvider = {
  id: "01a0f419-0000-4000-8000-000000000001",
  providerId: "netbox",
  name: "Printum NetBox",
  // The wire never returns the write-only token: `secret_fields` carries
  // presence only, which is exactly what the UI must render.
  config: { base_url: "http://172.31.0.1:18001" },
  enabled: true,
  secretFields: [{ fieldKey: "api_token", hasValue: true, enabled: true }],
};

const sync = en.inventory.sync;
const URL_PLACEHOLDER = "https://netbox.example.com";

const PROXMOX_PROVIDER: SyncProvider = {
  id: "03c0f419-0000-4000-8000-000000000003",
  providerId: "proxmox",
  name: "PVE lab",
  config: {
    base_url: "https://pve.example.com:8006",
    token_identity: "pve@pam!readonly",
    ssl_verify: true,
    preflight_node: "node1",
    preflight_vmid: 100,
  },
  enabled: false,
  secretFields: [{ fieldKey: "api_token", hasValue: true, enabled: true }],
};

function mappingConfig(overrides: Partial<MappingConfiguration>): MappingConfiguration {
  return {
    id: "aaaaaaaa-0000-4000-8000-000000000001:1",
    logical_id: "aaaaaaaa-0000-4000-8000-000000000001",
    name: "Inventory pull",
    version: 1,
    is_latest: true,
    provider_id: NETBOX_PROVIDER.id,
    target: { kind: "local_inventory" },
    status: "active",
    direction: "pull",
    conflict_mode: "source_wins",
    entity_mappings: [],
    created_at: "2026-01-01T00:00:00Z",
    in_flight_job_count: 0,
    ...overrides,
  };
}

const MAPPING_PULL = mappingConfig({});
const MAPPING_SITES = mappingConfig({
  id: "bbbbbbbb-0000-4000-8000-000000000002:3",
  logical_id: "bbbbbbbb-0000-4000-8000-000000000002",
  name: "Sites import",
  version: 3,
});

function renderPage(permissions?: PermissionsValue): void {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter>
        {permissions ? (
          <PermissionsContext.Provider value={permissions}>
            <SyncPage />
          </PermissionsContext.Provider>
        ) : (
          <AllPermissions>
            <SyncPage />
          </AllPermissions>
        )}
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

async function renderLoaded(): Promise<void> {
  renderPage();
  await screen.findByPlaceholderText(URL_PLACEHOLDER);
}

function renderPageWithLocation(initialPath: string): () => string {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  function LocationProbe() {
    const location = useLocation();
    return <output aria-label="Current URL">{location.pathname}{location.search}{location.hash}</output>;
  }
  render(
    <QueryClientProvider client={client}>
      <MemoryRouter initialEntries={[initialPath]}>
        <AllPermissions>
          <SyncPage />
          <LocationProbe />
        </AllPermissions>
      </MemoryRouter>
    </QueryClientProvider>,
  );
  return () => screen.getByLabelText("Current URL").textContent ?? "";
}

function urlInput(): HTMLElement {
  return screen.getByPlaceholderText(URL_PLACEHOLDER);
}

function secretInput(): HTMLInputElement {
  const input = document.querySelector<HTMLInputElement>('input[type="password"]');
  if (!input) throw new Error("Write-only secret input is not rendered");
  return input;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await changeAppLanguage("en");
  apiMocks.listProviders.mockResolvedValue({
    items: [NETBOX_PROVIDER],
    total: 1,
    limit: 25,
    offset: 0,
  });
  apiMocks.updateProvider.mockResolvedValue(NETBOX_PROVIDER);
  apiMocks.validateProvider.mockResolvedValue({ ok: true });
  apiMocks.getLatestSyncJob.mockResolvedValue(null);
  apiMocks.getSourcePrincipal.mockResolvedValue({
    service_principal_id: "principal-1", domain_id: "domain-1", status: "active", can_update: false,
  });
  // An off-page/deleted id is missing by default; a test that needs an
  // out-of-page record resolves it explicitly.
  apiMocks.getProvider.mockRejectedValue(
    new ApiError({ status: 404, code: "NOT_FOUND", message: "Provider not found" }),
  );
  mappingApiMocks.listMappingConfigurations.mockResolvedValue({
    items: [MAPPING_PULL, MAPPING_SITES],
    total: 2,
    limit: 200,
    offset: 0,
  });
  mappingApiMocks.getSourceCatalogue.mockResolvedValue({
    coverage: "unknown",
    ruleApplied: false,
    resources: [
      { entity: "dcim.device", operations: ["read_page"], unmappedOperations: [], fields: [] },
      { entity: "dcim.site", operations: ["read_page"], unmappedOperations: [], fields: [] },
    ],
    capabilities: [
      { entity: "dcim.device", operations: ["read_page"], fields: [] },
      { entity: "dcim.site", operations: ["read_page"], fields: [] },
    ],
  });
});

describe("source identity", () => {
  it("does not fetch without both coarse read permissions", async () => {
    const permissions: PermissionsValue = {
      roles: [], isAdmin: false, userId: "reader", scopeKey: "reader",
      can: (_action, resource) => resource !== "SERVICE_PRINCIPAL",
      canAny: () => true, hasRole: () => false,
    };
    renderPage(permissions);
    await screen.findByPlaceholderText(URL_PLACEHOLDER);
    expect(apiMocks.getSourcePrincipal).not.toHaveBeenCalled();
  });

  it("distinguishes a denied read from an error without exposing details", async () => {
    apiMocks.getSourcePrincipal.mockRejectedValue(new ApiError({ status: 403, message: "private backend detail" }));
    await renderLoaded();
    expect(await screen.findByText(sync.principalDenied)).toBeInTheDocument();
    expect(screen.queryByText("private backend detail")).not.toBeInTheDocument();
    expect(apiMocks.getSourcePrincipal).toHaveBeenCalledTimes(1);
  });

  it("shows identity without mutation controls when the server denies updates", async () => {
    await renderLoaded();
    expect(await screen.findByText("principal-1")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: sync.principalPause })).not.toBeInTheDocument();
  });

  it("pauses and resumes only after the server confirms", async () => {
    const principal = { service_principal_id: "principal-1", domain_id: "domain-1", status: "active", can_update: true };
    apiMocks.getSourcePrincipal.mockResolvedValue(principal);
    apiMocks.updateSourcePrincipal.mockResolvedValueOnce({ ...principal, status: "disabled" }).mockResolvedValueOnce(principal);
    await renderLoaded();
    fireEvent.click(await screen.findByRole("button", { name: sync.principalPause }));
    expect(await screen.findByRole("button", { name: sync.principalResume })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: sync.principalResume }));
    expect(await screen.findByRole("button", { name: sync.principalPause })).toBeInTheDocument();
    expect(apiMocks.updateSourcePrincipal).toHaveBeenCalledWith(NETBOX_PROVIDER.id, { status: "disabled" }, expect.any(AbortSignal));
    expect(apiMocks.updateSourcePrincipal).toHaveBeenCalledWith(NETBOX_PROVIDER.id, { status: "active" }, expect.any(AbortSignal));
  });

  it("requires confirmation before revocation", async () => {
    const principal = { service_principal_id: "principal-1", domain_id: "domain-1", status: "active", can_update: true };
    apiMocks.getSourcePrincipal.mockResolvedValue(principal);
    apiMocks.updateSourcePrincipal.mockResolvedValue({ ...principal, status: "revoked" });
    await renderLoaded();
    fireEvent.click(await screen.findByRole("button", { name: sync.principalRevoke }));
    expect(apiMocks.updateSourcePrincipal).not.toHaveBeenCalled();
    expect(screen.getByText(sync.principalRevokeDescription)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("alertdialog").querySelector("button:last-child")!);
    await waitFor(() => expect(apiMocks.updateSourcePrincipal).toHaveBeenCalledWith(NETBOX_PROVIDER.id, { status: "revoked" }, expect.any(AbortSignal)));
    expect(await screen.findByText(sync.principalStatus.revoked)).toBeInTheDocument();
  });

  it("does not expose an API rejection or change status", async () => {
    apiMocks.getSourcePrincipal.mockResolvedValue({ service_principal_id: "principal-1", domain_id: "domain-1", status: "active", can_update: true });
    apiMocks.updateSourcePrincipal.mockRejectedValue(new Error("private backend detail"));
    await renderLoaded();
    fireEvent.click(await screen.findByRole("button", { name: sync.principalPause }));
    expect(await screen.findByText(sync.principalUpdateFailed)).toBeInTheDocument();
    expect(screen.queryByText("private backend detail")).not.toBeInTheDocument();
    expect(screen.getByText(sync.principalStatus.active)).toBeInTheDocument();
  });
});

describe("SyncPage explicit connection form", () => {
  it("exposes the provider sections as a shared heading hierarchy", async () => {
    await renderLoaded();
    expect(screen.getByRole("heading", { level: 1, name: sync.title })).toBeInTheDocument();
    for (const title of [sync.inspectorTitle, sync.connectionSettings, sync.runSync, sync.sourceEntities, sync.dangerZone]) {
      expect(screen.getByRole("heading", { level: 2, name: title })).toBeInTheDocument();
    }
  });

  it("seeds the provider filter from ?search= and preserves the selected provider", async () => {
    const currentUrl = renderPageWithLocation(`/inventory/sync?search=NetBox&provider=${NETBOX_PROVIDER.id}`);
    await waitFor(() => expect(apiMocks.listProviders).toHaveBeenLastCalledWith(
      expect.objectContaining({ search: "NetBox" }),
    ));
    expect(screen.getByRole("textbox", { name: sync.searchProviders })).toHaveValue("NetBox");
    // The list only reads the seed; the provider selection and the rest of the URL survive.
    expect(currentUrl()).toBe(`/inventory/sync?search=NetBox&provider=${NETBOX_PROVIDER.id}`);
  });

  it("sends no provider search filter when the URL carries none", async () => {
    renderPageWithLocation("/inventory/sync");
    await waitFor(() => expect(apiMocks.listProviders).toHaveBeenCalled());
    expect(apiMocks.listProviders.mock.lastCall?.[0].search).toBeUndefined();
  });

  it("does not persist anything while the operator types", async () => {
    await renderLoaded();

    await act(async () => {
      fireEvent.change(urlInput(), { target: { value: "http://new.example.com" } });
      fireEvent.change(secretInput(), { target: { value: "new-secret-value" } });
      await Promise.resolve();
    });

    expect(apiMocks.updateProvider).not.toHaveBeenCalled();
  });

  it("sends exactly one PATCH when Save is pressed", async () => {
    await renderLoaded();

    fireEvent.change(urlInput(), { target: { value: "http://new.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: en.save }));

    await waitFor(() => expect(apiMocks.updateProvider).toHaveBeenCalledTimes(1));
    expect(apiMocks.updateProvider).toHaveBeenCalledWith(NETBOX_PROVIDER.id, {
      config: { base_url: "http://new.example.com" },
    }, expect.any(AbortSignal));
    expect(notifyMock).toHaveBeenCalledWith("success", sync.configSaved);
  });

  it("keeps the stored write-only token when the secret field is left blank", async () => {
    await renderLoaded();

    fireEvent.change(urlInput(), { target: { value: "http://new.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: en.save }));

    await waitFor(() => expect(apiMocks.updateProvider).toHaveBeenCalledTimes(1));
    const patch = apiMocks.updateProvider.mock.calls[0]?.[1] as {
      config: Record<string, string>;
    };
    expect(patch.config).not.toHaveProperty("api_token");
  });

  it("masks the write-only token and reports that a value is stored", async () => {
    await renderLoaded();
    const token = secretInput();

    expect(token).toHaveValue("");
    expect(token).toHaveAccessibleDescription(sync.secretKeepHint);
    // An empty secret field must not offer a reveal toggle that implies the
    // stored token could be shown.
    expect(screen.queryByRole("button", { name: sync.showSecret })).toBeNull();
  });

  it("associates every connection field with its visible label", async () => {
    await renderLoaded();

    expect(screen.getByLabelText(/NetBox URL/)).toBe(urlInput());
    expect(screen.getByLabelText(/API Token/)).toBe(secretInput());
  });

  it("blocks the submit and reports the error when a required field is empty", async () => {
    await renderLoaded();

    fireEvent.change(urlInput(), { target: { value: "" } });
    fireEvent.click(screen.getByRole("button", { name: en.save }));

    expect(await screen.findByText(en.required)).toBeInTheDocument();
    expect(apiMocks.updateProvider).not.toHaveBeenCalled();
  });

  it("disables the connection check while it is in flight", async () => {
    let settle: (value: unknown) => void = () => {};
    apiMocks.validateProvider.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    await renderLoaded();
    const button = screen.getByRole("button", { name: sync.testConnection });

    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(button).toBeDisabled());

    await act(async () => {
      settle({ ok: true });
      await Promise.resolve();
    });
  });

  it("distinguishes a denied connection check without showing raw backend errors", async () => {
    apiMocks.validateProvider.mockRejectedValue(new ApiError({ status: 403, message: "internal policy response" }));
    await renderLoaded();

    fireEvent.click(screen.getByRole("button", { name: sync.testConnection }));

    expect(await screen.findByText(sync.sourceDetail.checkForbidden)).toBeInTheDocument();
    expect(screen.queryByText("internal policy response")).toBeNull();
  });
});

describe("SyncPage job selection", () => {
  it("preserves the run card heading without exposing execution controls to a viewer", async () => {
    renderPage({
      roles: ["viewer"], userId: null, scopeKey: "test-fixture", isAdmin: false,
      can: (action) => action === "READ",
      canAny: (_resource, actions) => actions.includes("READ"),
      hasRole: (role) => role === "viewer",
    });
    await screen.findByPlaceholderText(URL_PLACEHOLDER);
    expect(screen.getByText(sync.runSync)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: sync.syncNow })).toBeNull();
    expect(screen.queryByRole("combobox", { name: sync.mappingConfiguration })).toBeNull();
    expect(urlInput()).toHaveAttribute("readonly");
  });

  it("lists each configuration with its name and exact immutable version", async () => {
    await renderLoaded();

    fireEvent.click(await screen.findByRole("combobox", { name: sync.mappingConfiguration }));

    expect(screen.getByText("Inventory pull · v1")).toBeInTheDocument();
    expect(screen.getByText("Sites import · v3")).toBeInTheDocument();
  });

  it("keeps run disabled until a configuration is selected", async () => {
    await renderLoaded();

    expect(await screen.findByRole("button", { name: sync.syncNow })).toBeDisabled();
  });

  it("does not test or run stored settings while editing the connection", async () => {
    await renderLoaded();
    fireEvent.click(await screen.findByRole("combobox", { name: sync.mappingConfiguration }));
    fireEvent.click(screen.getByText("Sites import · v3"));
    const run = screen.getByRole("button", { name: sync.syncNow });
    const check = screen.getByRole("button", { name: sync.testConnection });
    const original = (urlInput() as HTMLInputElement).value;
    fireEvent.change(urlInput(), { target: { value: "https://draft.example.invalid" } });
    expect(run).toBeDisabled();
    expect(run).toHaveAccessibleDescription(sync.runAfterSaving);
    expect(check).toBeDisabled();
    expect(check).toHaveAccessibleDescription(sync.pendingSettings);
    fireEvent.click(screen.getByRole("button", { name: sync.revertSettings }));
    expect(urlInput()).toHaveValue(original);
    expect(run).toBeEnabled();
    expect(check).toBeEnabled();
    expect(apiMocks.validateProvider).not.toHaveBeenCalled();
    expect(apiMocks.createSyncJob).not.toHaveBeenCalled();
    expect(apiMocks.updateProvider).not.toHaveBeenCalled();
  });

  it("runs the selected configuration's exact logical_id:version reference", async () => {
    apiMocks.createSyncJob.mockResolvedValue({});
    await renderLoaded();

    fireEvent.click(await screen.findByRole("combobox", { name: sync.mappingConfiguration }));
    fireEvent.click(screen.getByText("Sites import · v3"));

    const run = screen.getByRole("button", { name: sync.syncNow });
    expect(run).toBeEnabled();
    fireEvent.click(run);

    await waitFor(() =>
      expect(apiMocks.createSyncJob).toHaveBeenCalledWith(
        NETBOX_PROVIDER.id,
        `${MAPPING_SITES.logical_id}:${MAPPING_SITES.version}`,
        expect.any(AbortSignal),
      ),
    );
  });

  it("links to mapping creation when the provider has no configurations", async () => {
    mappingApiMocks.listMappingConfigurations.mockResolvedValue({
      items: [],
      total: 0,
      limit: 200,
      offset: 0,
    });
    await renderLoaded();

    expect(await screen.findByText(sync.noMappingConfigurations)).toBeInTheDocument();
    expect(screen.getByRole("link", { name: sync.createMappingConfiguration })).toHaveAttribute(
      "href",
      `/inventory/sync/${NETBOX_PROVIDER.id}/mappings/new`,
    );
  });

  it("surfaces a configuration load failure with a retry action", async () => {
    mappingApiMocks.listMappingConfigurations.mockRejectedValue(new Error("boom"));
    await renderLoaded();

    expect(await screen.findByText(sync.mappingConfigurationsLoadFailed)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.retry })).toBeInTheDocument();
  });

  it("keeps run disabled for a provider-target configuration and explains why", async () => {
    mappingApiMocks.listMappingConfigurations.mockResolvedValue({
      items: [
        mappingConfig({
          target: { kind: "provider", provider_id: "bbbbbbbb-0000-4000-8000-000000000009" },
        }),
      ],
      total: 1,
      limit: 200,
      offset: 0,
    });
    await renderLoaded();

    expect(await screen.findByText(sync.runnableConfigurationRequired)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: sync.syncNow })).toBeDisabled();
  });

  it("shows the latest job from the bounded endpoint", async () => {
    apiMocks.getLatestSyncJob.mockResolvedValue({
      id: "aaaaaaaa-0000-4000-8000-000000000001",
      status: "completed",
      finishedAt: "2026-02-02T00:00:00Z",
      stats: {},
    });
    await renderLoaded();

    expect(await screen.findByRole("link", { name: sync.jobStatusCompleted })).toHaveAttribute(
      "href",
      `/inventory/sync/${NETBOX_PROVIDER.id}/runs/aaaaaaaa-0000-4000-8000-000000000001`,
    );
  });

  it("shows a truthful empty state when the provider has never run", async () => {
    await renderLoaded();

    expect(await screen.findByText(sync.latestJobNone)).toBeInTheDocument();
  });
});

describe("SyncPage provider URL selection", () => {
  const OTHER_PROVIDER: SyncProvider = {
    ...NETBOX_PROVIDER,
    id: "02b0f419-0000-4000-8000-000000000002",
    name: "Second Provider",
  };

  function mockTwoProviders(): void {
    apiMocks.listProviders.mockResolvedValue({
      items: [NETBOX_PROVIDER, OTHER_PROVIDER],
      total: 2,
      limit: 25,
      offset: 0,
    });
  }

  it("restores the selected provider from the ?provider= URL", async () => {
    mockTwoProviders();
    renderPageWithLocation(`/inventory/sync?provider=${OTHER_PROVIDER.id}`);
    expect(await screen.findByRole("heading", { level: 3, name: OTHER_PROVIDER.name })).toBeInTheDocument();
    // A row on the loaded page needs no second read.
    expect(apiMocks.getProvider).not.toHaveBeenCalled();
  });

  it("selects an out-of-page provider by id even when a listed provider has the same name", async () => {
    // Same visible name, different record: only the id can tell them apart.
    const OFF_PAGE_PROVIDER: SyncProvider = {
      ...NETBOX_PROVIDER,
      id: "03c0f419-0000-4000-8000-000000000003",
      config: { base_url: "https://off-page.example.com" },
    };
    apiMocks.getProvider.mockResolvedValue(OFF_PAGE_PROVIDER);
    const url = renderPageWithLocation(`/inventory/sync?provider=${OFF_PAGE_PROVIDER.id}`);

    expect(await screen.findByDisplayValue("https://off-page.example.com")).toBeInTheDocument();
    await waitFor(() => expect(apiMocks.getProvider).toHaveBeenCalledTimes(1));
    expect(apiMocks.getProvider).toHaveBeenCalledWith(OFF_PAGE_PROVIDER.id);
    // The inspector identity is the requested record, not the same-named row.
    expect(
      document.querySelector(`#sync-provider-field-${OFF_PAGE_PROVIDER.id}-base_url`),
    ).not.toBeNull();
    expect(url()).toContain(`provider=${OFF_PAGE_PROVIDER.id}`);
  });

  it("keeps a denied off-page id unavailable instead of selecting the first provider", async () => {
    const deniedId = "04d0f419-0000-4000-8000-000000000004";
    apiMocks.getProvider.mockRejectedValue(
      new ApiError({ status: 403, message: "Forbidden" }),
    );
    const url = renderPageWithLocation(`/inventory/sync?provider=${deniedId}`);

    expect(await screen.findByText(sync.sourceDetail.readForbidden)).toBeInTheDocument();
    await waitFor(() => expect(apiMocks.getProvider).toHaveBeenCalledWith(deniedId));
    expect(apiMocks.getProvider).toHaveBeenCalledTimes(1);
    // No X→Y fallback to the listed provider.
    expect(screen.queryByRole("heading", { level: 3, name: NETBOX_PROVIDER.name })).toBeNull();
    expect(url()).toContain(`provider=${deniedId}`);
  });

  it("writes the selected provider id to the URL on row click", async () => {
    mockTwoProviders();
    const url = renderPageWithLocation("/inventory/sync");
    await screen.findByText(OTHER_PROVIDER.name);
    fireEvent.click(screen.getByText(OTHER_PROVIDER.name).closest("tr")!);
    expect(url()).toContain(`provider=${OTHER_PROVIDER.id}`);
  });

  it("fails closed (no first-provider fallback) when the URL provider is absent from the results", async () => {
    // Only NETBOX_PROVIDER is returned; the URL points at an off-page/deleted id.
    const url = renderPageWithLocation("/inventory/sync?provider=ffffffff-0000-4000-8000-000000000000");

    expect(await screen.findByText(sync.sourceDetail.notFound)).toBeInTheDocument();
    // The inspector must not silently resolve X→first provider.
    expect(screen.queryByRole("heading", { level: 3, name: NETBOX_PROVIDER.name })).toBeNull();
    // The URL keeps the explicit selection so it recovers after page/filter clear.
    expect(url()).toContain("provider=ffffffff-0000-4000-8000-000000000000");
  });

  it("clears only the provider param, preserving context query and hash", async () => {
    const url = renderPageWithLocation(
      "/inventory/sync?provider=ffffffff-0000-4000-8000-000000000000&context=fixture#selection",
    );

    fireEvent.click(await screen.findByRole("button", { name: sync.clearProviderSelection }));

    expect(url()).toBe("/inventory/sync?context=fixture#selection");
  });

  it("replaces only the provider on row click, keeping context query and hash", async () => {
    mockTwoProviders();
    const url = renderPageWithLocation("/inventory/sync?context=fixture#selection");
    await screen.findByText(OTHER_PROVIDER.name);

    fireEvent.click(screen.getByText(OTHER_PROVIDER.name).closest("tr")!);

    expect(url()).toContain(`provider=${OTHER_PROVIDER.id}`);
    expect(url()).toContain("context=fixture");
    expect(url()).toContain("#selection");
  });

  it("keeps the selected source and the live name filter on a detail link", async () => {
    const url = renderPageWithLocation(`/inventory/sync?provider=${NETBOX_PROVIDER.id}#selection`);
    const search = await screen.findByRole("textbox", { name: sync.searchProviders });
    fireEvent.change(search, { target: { value: "NetBox" } });

    await waitFor(() => expect(apiMocks.listProviders).toHaveBeenLastCalledWith(expect.objectContaining({ search: "NetBox" })));
    expect(url()).toBe(`/inventory/sync?provider=${NETBOX_PROVIDER.id}&search=NetBox#selection`);
    expect(await screen.findByRole("link", { name: sync.sourceDetail.open })).toHaveAttribute(
      "href",
      `/inventory/sync/${NETBOX_PROVIDER.id}?search=NetBox#selection`,
    );
  });
});

describe("SyncPage Proxmox source", () => {
  function mockOnlyProxmox(): void {
    apiMocks.listProviders.mockResolvedValue({
      items: [PROXMOX_PROVIDER], total: 1, limit: 25, offset: 0,
    });
    apiMocks.createProvider.mockResolvedValue(PROXMOX_PROVIDER);
    mappingApiMocks.getSourceCatalogue.mockResolvedValue({
      coverage: "unknown",
      ruleApplied: false,
      resources: [
        { entity: "pve.qemu-vms", operations: [], unmappedOperations: [], fields: [] },
        { entity: "pve.lxc-containers", operations: [], unmappedOperations: [], fields: [] },
      ],
      capabilities: [
        { entity: "pve.qemu-vms", operations: [], fields: [] },
        { entity: "pve.lxc-containers", operations: [], fields: [] },
      ],
    });
  }

  async function openProxmoxCreate(): Promise<void> {
    renderPage();
    await screen.findAllByText(NETBOX_PROVIDER.name);
    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));
    await new Promise((resolve) => setTimeout(resolve, 100));
    console.log("EDITORS", document.querySelectorAll("[data-entity-editor-host]").length,
      "TEXT", (document.querySelector("[data-entity-editor-host]")?.textContent ?? "").slice(0, 200));
    fireEvent.click(await screen.findByRole("button", { name: /Proxmox VE/ }));
  }

  it("creates a disabled Proxmox source with typed values and the write-only token", async () => {
    apiMocks.createProvider.mockResolvedValue(PROXMOX_PROVIDER);
    await openProxmoxCreate();

    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxUrl)), { target: { value: "https://pve.example.com:8006" } });
    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxTokenIdentity)), { target: { value: "pve@pam!readonly" } });
    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxTokenSecret)), { target: { value: "token-secret" } });
    // TLS verification is on unless the operator turns it off.
    expect(screen.getByRole("switch", { name: sync.verifySsl })).toBeChecked();

    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));

    await waitFor(() => expect(apiMocks.createProvider).toHaveBeenCalledTimes(1));
    expect(apiMocks.createProvider).toHaveBeenCalledWith({
      providerId: "proxmox",
      name: "Proxmox VE Instance",
      config: {
        base_url: "https://pve.example.com:8006",
        token_identity: "pve@pam!readonly",
        ssl_verify: true,
        api_token: "token-secret",
      },
      enabled: false,
    }, expect.any(AbortSignal));
  });

  it("sends a whole-number preflight pair and never a half pair", async () => {
    apiMocks.createProvider.mockResolvedValue(PROXMOX_PROVIDER);
    await openProxmoxCreate();
    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxUrl)), { target: { value: "https://pve.example.com:8006" } });
    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxTokenIdentity)), { target: { value: "pve@pam!readonly" } });
    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxTokenSecret)), { target: { value: "token-secret" } });

    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxPreflightNode)), { target: { value: "node1" } });
    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));
    expect((await screen.findAllByText(sync.preflightPairRequired)).length).toBeGreaterThan(0);
    expect(apiMocks.createProvider).not.toHaveBeenCalled();

    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxPreflightVmid)), { target: { value: "100" } });
    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));

    await waitFor(() => expect(apiMocks.createProvider).toHaveBeenCalledTimes(1));
    expect(apiMocks.createProvider.mock.calls[0]?.[0].config).toEqual({
      base_url: "https://pve.example.com:8006",
      token_identity: "pve@pam!readonly",
      ssl_verify: true,
      preflight_node: "node1",
      preflight_vmid: 100,
      api_token: "token-secret",
    });
  });

  it("rejects a VM id outside the wire range before creating anything", async () => {
    await openProxmoxCreate();
    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxUrl)), { target: { value: "https://pve.example.com:8006" } });
    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxTokenIdentity)), { target: { value: "pve@pam!readonly" } });
    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxTokenSecret)), { target: { value: "token-secret" } });
    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxPreflightNode)), { target: { value: "node1" } });
    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxPreflightVmid)), { target: { value: "99" } });

    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));

    expect(await screen.findByText(en.inventory.sync.fieldIntegerInvalid.replace("{{min}}", "100").replace("{{max}}", "999999999"))).toBeInTheDocument();
    expect(apiMocks.createProvider).not.toHaveBeenCalled();
  });

  it("offers no activate or run control for the unsupported transport", async () => {
    mockOnlyProxmox();
    renderPageWithLocation(`/inventory/sync?provider=${PROXMOX_PROVIDER.id}`);

    expect(await screen.findByRole("heading", { level: 3, name: PROXMOX_PROVIDER.name })).toBeInTheDocument();
    expect(screen.queryByRole("switch", { name: sync.toggleProvider })).toBeNull();
    expect(screen.queryByText(sync.runSync)).toBeNull();
    expect(screen.queryByRole("button", { name: sync.syncNow })).toBeNull();
    // The explicit connection check stays: it is the only transport probe.
    expect(screen.getAllByRole("button", { name: sync.testConnection }).length).toBeGreaterThan(0);
  });

  it("shows the opened source's own declared entities once and with honest coverage", async () => {
    mockOnlyProxmox();
    renderPageWithLocation(`/inventory/sync?provider=${PROXMOX_PROVIDER.id}`);

    expect(await screen.findByText("pve.qemu-vms")).toBeInTheDocument();
    expect(screen.getByText("pve.lxc-containers")).toBeInTheDocument();
    expect(screen.getByText(sync.sourceEntitiesCoverage.replace("{{coverage}}", sync.sourceCoverage.unknown))).toBeInTheDocument();
    expect(mappingApiMocks.getSourceCatalogue).toHaveBeenCalledTimes(1);
    expect(mappingApiMocks.getSourceCatalogue).toHaveBeenCalledWith(PROXMOX_PROVIDER.id, "pull");
    // No local list survives from the hardcoded registry.
    expect(screen.queryByText("dcim.device")).toBeNull();
  });

  it("reads only the open provider, never every source in the list", async () => {
    mockOnlyProxmox();
    apiMocks.listProviders.mockResolvedValue({
      items: [NETBOX_PROVIDER, PROXMOX_PROVIDER], total: 2, limit: 25, offset: 0,
    });
    renderPageWithLocation(`/inventory/sync?provider=${PROXMOX_PROVIDER.id}`);

    expect(await screen.findByText("pve.qemu-vms")).toBeInTheDocument();
    expect(mappingApiMocks.getSourceCatalogue).toHaveBeenCalledTimes(1);
    const requested = mappingApiMocks.getSourceCatalogue.mock.calls.map(([id]) => id);
    expect(requested).not.toContain(NETBOX_PROVIDER.id);
  });

  it.each([
    ["denied", new ApiError({ status: 403, message: "denied" }), true],
    ["unavailable", new ApiError({ status: 500, message: "boom" }), false],
  ])("shows no declared entities when the declaration is %s", async (_name, error, forbidden) => {
    mockOnlyProxmox();
    mappingApiMocks.getSourceCatalogue.mockRejectedValue(error);
    renderPageWithLocation(`/inventory/sync?provider=${PROXMOX_PROVIDER.id}`);

    const message = forbidden ? sync.sourceEntitiesForbidden : sync.sourceEntitiesUnavailable;
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.queryByText("pve.qemu-vms")).toBeNull();
    expect(screen.queryByText(sync.sourceEntitiesCoverage.replace("{{coverage}}", sync.sourceCoverage.unknown))).toBeNull();
  });

  it("does not invent entities for an empty declaration", async () => {
    mockOnlyProxmox();
    mappingApiMocks.getSourceCatalogue.mockResolvedValue({
      coverage: "unknown", ruleApplied: false, resources: [], capabilities: [],
    });
    renderPageWithLocation(`/inventory/sync?provider=${PROXMOX_PROVIDER.id}`);

    expect(await screen.findByText(sync.sourceEntitiesUnknown)).toBeInTheDocument();
    expect(screen.queryByText(/^pve\./)).toBeNull();
  });

  it("edits typed PVE settings without echoing or resending the stored secret", async () => {
    mockOnlyProxmox();
    apiMocks.updateProvider.mockImplementation((id, body) => Promise.resolve({ ...PROXMOX_PROVIDER, id, config: { ...PROXMOX_PROVIDER.config, ...(body.config ?? {}) } }));
    renderPageWithLocation(`/inventory/sync?provider=${PROXMOX_PROVIDER.id}`);

    const tls = await screen.findByRole("switch", { name: sync.verifySsl });
    expect(tls).toBeChecked();
    fireEvent.click(tls);
    // A TLS trust change requires a fresh token, per the backend boundary rule.
    fireEvent.click(screen.getByRole("button", { name: en.save }));
    expect(await screen.findByText(sync.freshTokenRequired)).toBeInTheDocument();
    expect(apiMocks.updateProvider).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxTokenSecret)), { target: { value: "fresh-token" } });
    fireEvent.click(screen.getByRole("button", { name: en.save }));

    await waitFor(() => expect(apiMocks.updateProvider).toHaveBeenCalledTimes(1));
    expect(apiMocks.updateProvider).toHaveBeenCalledWith(PROXMOX_PROVIDER.id, {
      config: { ssl_verify: false, api_token: "fresh-token" },
    }, expect.any(AbortSignal));
    // The write-only secret input stays empty and is never part of the patch.
    expect(screen.getByLabelText(new RegExp(sync.proxmoxTokenSecret))).toHaveValue("");
  });
});

describe("SyncPage source declaration identity and credential containment", () => {
  const SCOPE_A: PermissionsValue = {
    roles: ["admin"], isAdmin: true, userId: "user-a", scopeKey: "scope:a",
    can: () => true, canAny: () => true, hasRole: () => true,
  };
  const SCOPE_B: PermissionsValue = {
    roles: ["admin"], isAdmin: true, userId: "user-b", scopeKey: "scope:b",
    can: () => true, canAny: () => true, hasRole: () => true,
  };

  const PVE_DECLARATION = (entity: string) => ({
    coverage: "unknown",
    ruleApplied: false,
    resources: [{ entity, operations: [], unmappedOperations: [], fields: [] }],
    capabilities: [{ entity, operations: [], fields: [] }],
  });

  function renderOwned(permissions: PermissionsValue) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (value: PermissionsValue) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <PermissionsContext.Provider value={value}><SyncPage /></PermissionsContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    const utils = render(view(permissions));
    return { client, ...utils, show: (value: PermissionsValue) => utils.rerender(view(value)) };
  }

  function cacheDump(client: QueryClient): string {
    return JSON.stringify({
      mutations: client.getMutationCache().getAll().map((mutation) => ({
        variables: mutation.state.variables,
        data: mutation.state.data,
      })),
      queries: client.getQueryCache().getAll().map((query) => ({
        key: query.queryKey,
        data: query.state.data,
      })),
    });
  }

  function assertCanaryAbsent(client: QueryClient, canary: string) {
    expect(cacheDump(client)).not.toContain(canary);
    expect(window.location.href).not.toContain(canary);
    expect(JSON.stringify({ ...localStorage, ...sessionStorage })).not.toContain(canary);
  }

  beforeEach(() => {
    apiMocks.listProviders.mockResolvedValue({ items: [PROXMOX_PROVIDER], total: 1, limit: 25, offset: 0 });
    apiMocks.createProvider.mockResolvedValue(PROXMOX_PROVIDER);
  });

  it("does not render a previous scope's cached declaration, not even for one frame", async () => {
    let call = 0;
    mappingApiMocks.getSourceCatalogue.mockImplementation(() =>
      Promise.resolve(PVE_DECLARATION(++call === 1 ? "pve.qemu-vms" : "pve.nodes")));
    const { client, show } = renderOwned(SCOPE_A);

    expect(await screen.findByText("pve.qemu-vms")).toBeInTheDocument();
    expect(cacheDump(client)).toContain("scope:a");

    act(() => { show(SCOPE_B); });

    // The new identity has no data yet: the previous principal's declaration is
    // never rendered while its own read is in flight.
    expect(screen.queryByText("pve.qemu-vms")).toBeNull();
    expect(await screen.findByText("pve.nodes")).toBeInTheDocument();
    expect(mappingApiMocks.getSourceCatalogue).toHaveBeenCalledTimes(2);
    expect(cacheDump(client)).toContain("scope:b");
  });

  it("never puts the created credential into the query or mutation cache, the URL or storage", async () => {
    const canary = "canary-create-4f19";
    let release: ((provider: SyncProvider) => void) | undefined;
    apiMocks.createProvider.mockImplementation(() => new Promise<SyncProvider>((resolve) => { release = resolve; }));
    const { client } = renderOwned(SCOPE_A);
    await screen.findAllByText(PROXMOX_PROVIDER.name);

    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));
    fireEvent.click(await screen.findByRole("button", { name: /Proxmox VE/ }));
    const editor = within(document.querySelector<HTMLElement>("[data-entity-editor-host]")!);
    fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxUrl)), { target: { value: "https://pve.example.com:8006" } });
    fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxTokenIdentity)), { target: { value: "pve@pam!readonly" } });
    fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxTokenSecret)), { target: { value: canary } });
    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));

    await waitFor(() => expect(apiMocks.createProvider).toHaveBeenCalledTimes(1));
    expect(apiMocks.createProvider.mock.calls[0]?.[0].config.api_token).toBe(canary);
    // During the request the plaintext is in the form and the request only.
    assertCanaryAbsent(client, canary);

    act(() => { release?.(PROXMOX_PROVIDER); });
    await waitFor(() => expect(notifyMock).toHaveBeenCalledWith("success", sync.providerAdded.replace("{{name}}", PROXMOX_PROVIDER.name)));
    // After success the form is gone and no cache entry carries the value.
    assertCanaryAbsent(client, canary);
  });

  it("keeps a failed edit's credential out of the caches and leaves it only in the form", async () => {
    const canary = "canary-edit-77ab";
    let reject: ((error: unknown) => void) | undefined;
    apiMocks.updateProvider.mockImplementation(() => new Promise((_resolve, rejectUpdate) => { reject = rejectUpdate; }));
    const { client } = renderOwned(SCOPE_A);

    const secret = await screen.findByLabelText(new RegExp(sync.proxmoxTokenSecret));
    fireEvent.change(secret, { target: { value: canary } });
    fireEvent.click(screen.getByRole("button", { name: en.save }));

    await waitFor(() => expect(apiMocks.updateProvider).toHaveBeenCalledTimes(1));
    assertCanaryAbsent(client, canary);

    act(() => { reject?.(new ApiError({ status: 409, message: "conflict" })); });
    await waitFor(() => expect(notifyMock).toHaveBeenCalledWith("error", sync.updateFailed));
    assertCanaryAbsent(client, canary);
    expect(screen.getByLabelText(new RegExp(sync.proxmoxTokenSecret))).toHaveValue(canary);
  });
});

describe("SyncPage operation identity lifecycle", () => {
  const A: PermissionsValue = {
    roles: ["admin"], isAdmin: true, userId: "user-a", scopeKey: "scope:a",
    can: () => true, canAny: () => true, hasRole: () => true,
  };
  const B: PermissionsValue = {
    roles: ["admin"], isAdmin: true, userId: "user-b", scopeKey: "scope:b",
    can: () => true, canAny: () => true, hasRole: () => true,
  };

  function renderIdentity(permissions: PermissionsValue) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function LocationProbe() {
      const routerLocation = useLocation();
      return <output aria-label="Current URL">{routerLocation.pathname}{routerLocation.search}{routerLocation.hash}</output>;
    }
    const view = (value: PermissionsValue) => (
      <QueryClientProvider client={client}>
        <MemoryRouter>
          <PermissionsContext.Provider value={value}><SyncPage /><LocationProbe /></PermissionsContext.Provider>
        </MemoryRouter>
      </QueryClientProvider>
    );
    const utils = render(view(permissions));
    return {
      client,
      ...utils,
      show: (value: PermissionsValue) => utils.rerender(view(value)),
      url: () => screen.getByLabelText("Current URL").textContent ?? "",
    };
  }

  function fillProxmoxCreate(canary: string): Promise<void> {
    const editor = within(document.querySelector<HTMLElement>("[data-entity-editor-host]")!);
    fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxUrl)), { target: { value: "https://pve.example.com:8006" } });
    fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxTokenIdentity)), { target: { value: "pve@pam!readonly" } });
    fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxTokenSecret)), { target: { value: canary } });
    fireEvent.click(editor.getByRole("button", { name: sync.addProvider }));
    return Promise.resolve();
  }

  beforeEach(() => {
    apiMocks.listProviders.mockResolvedValue({ items: [PROXMOX_PROVIDER], total: 1, limit: 25, offset: 0 });
    apiMocks.createProvider.mockResolvedValue(PROXMOX_PROVIDER);
    apiMocks.updateProvider.mockResolvedValue(PROXMOX_PROVIDER);
    mappingApiMocks.getSourceCatalogue.mockResolvedValue({
      coverage: "unknown", ruleApplied: false,
      resources: [{ entity: "pve.qemu-vms", operations: [], unmappedOperations: [], fields: [] }],
      capabilities: [{ entity: "pve.qemu-vms", operations: [], fields: [] }],
    });
  });

  it("drops the draft and the pending create when the principal changes", async () => {
    let release: ((provider: SyncProvider) => void) | undefined;
    apiMocks.createProvider.mockImplementation(() => new Promise<SyncProvider>((resolve) => { release = resolve; }));
    const { show, url } = renderIdentity(A);
    await screen.findAllByText(PROXMOX_PROVIDER.name);

    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));
    fireEvent.click(await screen.findByRole("button", { name: /Proxmox VE/ }));
    await fillProxmoxCreate("canary-lifecycle-a");

    act(() => { show(B); });
    expect(document.querySelector("[data-entity-editor-host]")).toBeNull();
    const routerUrlAfterSwitch = url();

    await act(async () => { release?.(PROXMOX_PROVIDER); await Promise.resolve(); });
    expect(screen.queryByText(sync.providerAdded.replace("{{name}}", PROXMOX_PROVIDER.name))).toBeNull();
    expect(notifyMock).not.toHaveBeenCalledWith("success", expect.stringContaining("added"));
    // The late 201 may not navigate the new principal to the old source.
    expect(url()).toBe(routerUrlAfterSwitch);
    expect(url()).not.toContain("03c0f419-0000-4000-8000-000000000003");
  });

  it("does not let a cancelled create close the next one", async () => {
    const releases: Array<(provider: SyncProvider) => void> = [];
    apiMocks.createProvider.mockImplementation(() => new Promise<SyncProvider>((resolve) => { releases.push(resolve); }));
    renderIdentity(A);
    await screen.findAllByText(PROXMOX_PROVIDER.name);

    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));
    fireEvent.click(await screen.findByRole("button", { name: /Proxmox VE/ }));
    await fillProxmoxCreate("canary-first");
    fireEvent.click(screen.getByRole("button", { name: en.cancel }));
    fireEvent.click(await screen.findByRole("button", { name: en.entityEditor.discard }));

    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));
    fireEvent.click(await screen.findByRole("button", { name: /Proxmox VE/ }));
    // A closed form never restores the previous draft or secret.
    const reopened = within(document.querySelector<HTMLElement>("[data-entity-editor-host]")!);
    expect(reopened.getByLabelText(new RegExp(sync.proxmoxUrl))).toHaveValue("");
    expect(reopened.getByLabelText(new RegExp(sync.proxmoxTokenSecret))).toHaveValue("");
    await fillProxmoxCreate("canary-second");
    expect(document.querySelector("[data-entity-editor-host]")).not.toBeNull();

    await act(async () => { releases[0]?.(PROXMOX_PROVIDER); await Promise.resolve(); });
    expect(document.querySelector("[data-entity-editor-host]")).not.toBeNull();
    expect(notifyMock).not.toHaveBeenCalledWith("success", expect.stringContaining("added"));

    await act(async () => { releases[1]?.(PROXMOX_PROVIDER); await Promise.resolve(); });
  });

  it("does not write a late edit response into another principal's cache", async () => {
    let release: ((provider: SyncProvider) => void) | undefined;
    apiMocks.updateProvider.mockImplementation(() => new Promise<SyncProvider>((resolve) => { release = resolve; }));
    const { client, show } = renderIdentity(A);
    await screen.findAllByText(PROXMOX_PROVIDER.name);

    fireEvent.change(screen.getByLabelText(new RegExp(sync.proxmoxPreflightVmid)), { target: { value: "200" } });
    fireEvent.click(screen.getByRole("button", { name: en.save }));
    await waitFor(() => expect(apiMocks.updateProvider).toHaveBeenCalledTimes(1));

    act(() => { show(B); });
    await act(async () => { release?.({ ...PROXMOX_PROVIDER, name: "Late A provider" }); await Promise.resolve(); });

    const dumped = JSON.stringify(client.getQueryCache().getAll().map((query) => query.state.data));
    expect(dumped).not.toContain("Late A provider");
    expect(notifyMock).not.toHaveBeenCalledWith("success", sync.configSaved);
  });

  it("keeps an addressed 403 in the new scope when a previous toggle resolves", async () => {
    let release: ((provider: SyncProvider) => void) | undefined;
    apiMocks.updateProvider.mockImplementation(() => new Promise<SyncProvider>((resolve) => { release = resolve; }));
    apiMocks.listProviders.mockResolvedValue({ items: [NETBOX_PROVIDER], total: 1, limit: 25, offset: 0 });
    mappingApiMocks.getSourceCatalogue.mockResolvedValue({
      coverage: "unknown", ruleApplied: false, resources: [], capabilities: [],
    });
    const { client, show } = renderIdentity(A);
    await screen.findAllByText(NETBOX_PROVIDER.name);

    fireEvent.click(screen.getByRole("switch", { name: sync.toggleProvider }));
    await waitFor(() => expect(apiMocks.updateProvider).toHaveBeenCalledTimes(1));
    act(() => { show(B); });

    await act(async () => { release?.({ ...PROXMOX_PROVIDER, name: "Late A toggle" }); await Promise.resolve(); });
    const dumped = JSON.stringify(client.getQueryCache().getAll().map((query) => ({ key: query.queryKey, data: query.state.data })));
    expect(dumped).not.toContain("Late A toggle");
  });
});

describe("SyncPage Proxmox preflight check", () => {
  const WITHOUT_PAIR: SyncProvider = {
    ...PROXMOX_PROVIDER,
    id: "03c0f419-0000-4000-8000-000000000031",
    config: { base_url: "https://pve.example.com:8006", token_identity: "pve@pam!ro", ssl_verify: true },
  };

  beforeEach(() => {
    apiMocks.validateProvider.mockResolvedValue({ ok: true });
    mappingApiMocks.getSourceCatalogue.mockResolvedValue({
      coverage: "unknown", ruleApplied: false,
      resources: [{ entity: "pve.qemu-vms", operations: [], unmappedOperations: [], fields: [] }],
      capabilities: [{ entity: "pve.qemu-vms", operations: [], fields: [] }],
    });
  });

  it("explains the missing preflight pair instead of sending a doomed check", async () => {
    apiMocks.listProviders.mockResolvedValue({ items: [WITHOUT_PAIR], total: 1, limit: 25, offset: 0 });
    renderPageWithLocation(`/inventory/sync?provider=${WITHOUT_PAIR.id}`);

    expect(await screen.findByText(sync.preflightRequiredForCheck)).toBeInTheDocument();
    const check = screen.getByRole("button", { name: sync.testConnection });
    expect(check).toBeDisabled();
    fireEvent.click(check);
    expect(apiMocks.validateProvider).not.toHaveBeenCalled();
  });

  it("runs the explicit check when the stored pair exists", async () => {
    apiMocks.listProviders.mockResolvedValue({ items: [PROXMOX_PROVIDER], total: 1, limit: 25, offset: 0 });
    renderPageWithLocation(`/inventory/sync?provider=${PROXMOX_PROVIDER.id}`);

    const check = await screen.findByRole("button", { name: sync.testConnection });
    expect(check).toBeEnabled();
    fireEvent.click(check);
    await waitFor(() => expect(apiMocks.validateProvider).toHaveBeenCalledWith(PROXMOX_PROVIDER.id));
  });
});

describe("SyncPage owner boundary revival", () => {
  const OWNER: PermissionsValue = {
    roles: ["admin"], isAdmin: true, userId: "user-a", scopeKey: "scope:a",
    can: () => true, canAny: () => true, hasRole: () => true,
  };
  const OTHER: PermissionsValue = { ...OWNER, userId: "user-b", scopeKey: "scope:b" };

  it("does not revive an abandoned create when the same principal returns", async () => {
    apiMocks.listProviders.mockResolvedValue({ items: [PROXMOX_PROVIDER], total: 1, limit: 25, offset: 0 });
    mappingApiMocks.getSourceCatalogue.mockResolvedValue({
      coverage: "unknown", ruleApplied: false,
      resources: [{ entity: "pve.qemu-vms", operations: [], unmappedOperations: [], fields: [] }],
      capabilities: [{ entity: "pve.qemu-vms", operations: [], fields: [] }],
    });
    const releases: Array<(provider: SyncProvider) => void> = [];
    apiMocks.createProvider.mockImplementation(() => new Promise<SyncProvider>((resolve) => { releases.push(resolve); }));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function LocationProbe() {
      const routerLocation = useLocation();
      return <output aria-label="Current URL">{routerLocation.pathname}{routerLocation.search}</output>;
    }
    function view(value: PermissionsValue) {
      return (
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <PermissionsContext.Provider value={value}><SyncPage /><LocationProbe /></PermissionsContext.Provider>
          </MemoryRouter>
        </QueryClientProvider>
      );
    }
    const utils = render(view(OWNER));
    await screen.findAllByText(PROXMOX_PROVIDER.name);
    const url = () => screen.getByLabelText("Current URL").textContent ?? "";

    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));
    fireEvent.click(await screen.findByRole("button", { name: /Proxmox VE/ }));
    const editor = within(document.querySelector<HTMLElement>("[data-entity-editor-host]")!);
    fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxUrl)), { target: { value: "https://pve.example.com:8006" } });
    fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxTokenIdentity)), { target: { value: "pve@pam!ro" } });
    fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxTokenSecret)), { target: { value: "canary-revival" } });
    fireEvent.click(editor.getByRole("button", { name: sync.addProvider }));
    await waitFor(() => expect(apiMocks.createProvider).toHaveBeenCalledTimes(1));

    act(() => { utils.rerender(view(OTHER)); });
    act(() => { utils.rerender(view(OWNER)); });

    await act(async () => { releases[0]?.(PROXMOX_PROVIDER); await Promise.resolve(); });

    // The returning instance is a new owner: no dialog, no navigation, no toast.
    expect(document.querySelector("[data-entity-editor-host]")).toBeNull();
    expect(notifyMock).not.toHaveBeenCalledWith("success", expect.stringContaining("added"));
    expect(url()).not.toContain("03c0f419-0000-4000-8000-000000000003");
  });
});

describe("SyncPage single-source owner boundaries", () => {
  it("keeps a normal submit working after the StrictMode setup/cleanup/setup cycle", async () => {
    apiMocks.createProvider.mockResolvedValue(PROXMOX_PROVIDER);
    mappingApiMocks.getSourceCatalogue.mockResolvedValue({
      coverage: "unknown", ruleApplied: false, resources: [], capabilities: [],
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <StrictMode>
        <QueryClientProvider client={client}>
          <MemoryRouter>
            <AllPermissions><SyncPage /></AllPermissions>
          </MemoryRouter>
        </QueryClientProvider>
      </StrictMode>,
    );
    await screen.findAllByText(NETBOX_PROVIDER.name);

    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));
    fireEvent.click(await screen.findByRole("button", { name: /Proxmox VE/ }));
    const editor = within(document.querySelector<HTMLElement>("[data-entity-editor-host]")!);
    fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxUrl)), { target: { value: "https://pve.example.com:8006" } });
    fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxTokenIdentity)), { target: { value: "pve@pam!ro" } });
    fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxTokenSecret)), { target: { value: "strict-secret" } });
    fireEvent.click(editor.getByRole("button", { name: sync.addProvider }));

    await waitFor(() => expect(apiMocks.createProvider).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(notifyMock).toHaveBeenCalledWith(
      "success",
      sync.providerAdded.replace("{{name}}", PROXMOX_PROVIDER.name),
    ));
  });

  it("cancel of an empty add does not revoke an in-flight inspector save", async () => {
    let release: ((provider: SyncProvider) => void) | undefined;
    apiMocks.updateProvider.mockImplementation(() => new Promise<SyncProvider>((resolve) => { release = resolve; }));
    await renderLoaded();

    fireEvent.change(urlInput(), { target: { value: "http://new.example.com" } });
    fireEvent.click(screen.getByRole("button", { name: en.save }));
    await waitFor(() => expect(apiMocks.updateProvider).toHaveBeenCalledTimes(1));

    fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));
    fireEvent.click(await screen.findByRole("button", { name: en.cancel }));

    await act(async () => {
      release?.({ ...NETBOX_PROVIDER, config: { base_url: "http://new.example.com" } });
      await Promise.resolve();
    });

    expect(notifyMock).toHaveBeenCalledWith("success", sync.configSaved);
  });
});

describe("SyncPage pending finalization", () => {
  it("lets the next create submit after a successful create", async () => {
    apiMocks.listProviders.mockResolvedValue({ items: [NETBOX_PROVIDER], total: 1, limit: 25, offset: 0 });
    apiMocks.createProvider.mockResolvedValue(PROXMOX_PROVIDER);
    mappingApiMocks.getSourceCatalogue.mockResolvedValue({ coverage: "unknown", ruleApplied: false, resources: [], capabilities: [] });
    renderPage();
    await screen.findAllByText(NETBOX_PROVIDER.name);

    const submitCreate = async () => {
      fireEvent.click(screen.getByRole("button", { name: sync.addProvider }));
      fireEvent.click(await screen.findByRole("button", { name: /Proxmox VE/ }));
      const editor = within(document.querySelector<HTMLElement>("[data-entity-editor-host]")!);
      fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxUrl)), { target: { value: "https://pve.example.com:8006" } });
      fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxTokenIdentity)), { target: { value: "pve@pam!ro" } });
      fireEvent.change(editor.getByLabelText(new RegExp(sync.proxmoxTokenSecret)), { target: { value: "secret-one" } });
      fireEvent.click(editor.getByRole("button", { name: sync.addProvider }));
      await waitFor(() => expect(apiMocks.createProvider).toHaveBeenCalled());
    };

    await submitCreate();
    await waitFor(() => expect(document.querySelector("[data-entity-editor-host]")).toBeNull());
    await submitCreate();

    expect(apiMocks.createProvider).toHaveBeenCalledTimes(2);
  });

  it("keeps a second provider's toggle locked until its own terminal", async () => {
    const OTHER: SyncProvider = {
      ...NETBOX_PROVIDER,
      id: "02b0f419-0000-4000-8000-000000000077",
      name: "Second source",
    };
    apiMocks.listProviders.mockResolvedValue({ items: [NETBOX_PROVIDER, OTHER], total: 2, limit: 25, offset: 0 });
    mappingApiMocks.getSourceCatalogue.mockResolvedValue({ coverage: "unknown", ruleApplied: false, resources: [], capabilities: [] });
    const pending = new Map<string, (provider: SyncProvider) => void>();
    apiMocks.updateProvider.mockImplementation((id: string) => new Promise<SyncProvider>((resolve) => {
      pending.set(id, resolve);
    }));
    renderPage();
    await screen.findAllByText(OTHER.name);

    fireEvent.click(screen.getByRole("switch", { name: sync.toggleProvider }));
    await waitFor(() => expect(apiMocks.updateProvider).toHaveBeenCalledWith(NETBOX_PROVIDER.id, { enabled: false }, expect.any(AbortSignal)));
    expect(screen.getByRole("switch", { name: sync.toggleProvider })).toBeDisabled();

    fireEvent.click(screen.getByText(OTHER.name).closest("tr")!);
    const otherSwitch = await screen.findByRole("switch", { name: sync.toggleProvider });
    expect(otherSwitch).toBeEnabled();
    fireEvent.click(otherSwitch);
    await waitFor(() => expect(apiMocks.updateProvider).toHaveBeenCalledWith(OTHER.id, { enabled: false }, expect.any(AbortSignal)));

    await act(async () => {
      pending.get(NETBOX_PROVIDER.id)?.({ ...NETBOX_PROVIDER, enabled: false });
      await Promise.resolve();
    });
    // The first terminal must not release the second provider's lock.
    expect(screen.getByRole("switch", { name: sync.toggleProvider })).toBeDisabled();

    await act(async () => {
      pending.get(OTHER.id)?.({ ...OTHER, enabled: false });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByRole("switch", { name: sync.toggleProvider })).toBeEnabled());
  });
});
