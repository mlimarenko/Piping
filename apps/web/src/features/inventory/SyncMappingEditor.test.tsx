import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { useState } from "react";
import { render } from "@/test/pageChrome";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes, useLocation, useNavigate } from "react-router";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { AllPermissions } from "@/test/permissions";
import { buildPermissions, PermissionsContext, type PermissionsValue } from "@/shared/auth/permissionsContext";
import { changeAppLanguage } from "@/shared/i18n";
import en from "@/shared/i18n/locales/en";
import type { CurrentUser } from "@/features/auth/api";
import type { MappingConfiguration } from "@/shared/api/types";
import { ApiError } from "@/shared/api/client";
import { notify } from "@/shared/lib/notifications";
import { mappingConfigurationQueryKey } from "./sync-mapping-api";
import { syncProviderQueryKey } from "./syncSections";
import SyncMappingEditor from "./SyncMappingEditor";

const api = vi.hoisted(() => ({ get: vi.fn(), update: vi.fn(), create: vi.fn(), providers: vi.fn(), provider: vi.fn(), operators: vi.fn(), suggest: vi.fn(), nativeResource: vi.fn(), sourceResource: vi.fn(), sourceCatalogue: vi.fn(), sample: vi.fn(), preview: vi.fn(), boundPreview: vi.fn(), prospective: vi.fn() }));
vi.mock("./sync-api", async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  listProviders: api.providers,
  getProvider: api.provider,
}));
vi.mock("./sync-mapping-api", async importOriginal => ({
  ...await importOriginal<Record<string, unknown>>(),
  getMappingConfiguration: api.get, updateMappingConfiguration: api.update, createMappingConfiguration: api.create,
  listOperators: api.operators,
  suggestReverse: api.suggest,
  getSampleRecord: api.sample,
  previewMapping: api.preview,
  previewBoundSelection: api.boundPreview,
  previewProspectiveQemu: api.prospective,
  listLocalInventoryResources: api.nativeResource,
  getSourceCatalogue: api.sourceCatalogue,
}));
vi.mock("@/shared/lib/notifications", () => ({ notify: vi.fn() }));

const PROVIDER_ID = "01a0f419-0000-4000-8000-000000000001";
const RUN_ID = "01a0f419-0000-4000-8000-0000000000a1";
const OLD_RUN_ID = "01a0f419-0000-4000-8000-0000000000a2";

const config: MappingConfiguration = {
  id: "mapping-1", logical_id: "logical-1", name: "Inventory pull", version: 1,
  is_latest: true, provider_id: PROVIDER_ID, target: { kind: "local_inventory" }, status: "active",
  direction: "pull", conflict_mode: "source_wins", absence_policy: "retain_and_report", entity_mappings: [], created_at: "2026-01-01T00:00:00Z", in_flight_job_count: 0,
};

const configured: MappingConfiguration = { ...config, entity_mappings: [{
  id: "entity-1", source_entity: "dcim.devices", target_entity: "Devices", enabled: true,
  field_mappings: [{ id: "field-1", source_field: "name", target_field: "name", enabled: true,
    forward_transform: { operator: "trim", args: { field: "name" } }, reverse_transform: null }],
}] };

const savedQemuRule: MappingConfiguration = {
  ...config, id: `${PROVIDER_ID}:1`, logical_id: PROVIDER_ID, provider_id: PROVIDER_ID,
  selection: { filters: { "pve.qemu-vms": { include_ids: ["100"] } } },
  entity_mappings: [{
    id: "qemu", source_entity: "pve.qemu-vms", target_entity: "piping.inventory.virtualmachine",
    enabled: true, field_mappings: [],
  }],
};

function LocationProbe() {
  const location = useLocation();
  return <output aria-label="Current URL">{location.pathname}{location.search}{location.hash}</output>;
}

function renderEditor(
  path = "/inventory/sync/mappings/mapping-1/edit",
  permissions?: PermissionsValue,
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } }),
) {
  const withPermissions = (value?: PermissionsValue) => <QueryClientProvider client={client}><AllPermissions>
    <MemoryRouter initialEntries={["/inventory/sync/mappings", path]} initialIndex={1}>
      <PermissionsContext.Provider value={value ?? { can: () => true, canAny: () => true, hasRole: () => true, roles: [], userId: null, scopeKey: "test:allow", isAdmin: true }}>
      <Routes>
        <Route path="/inventory/sync/mappings" element={<h1>Mapping list</h1>} />
        <Route path="/inventory/sync/:providerId/mappings" element={<h1>Mapping list</h1>} />
        <Route path="/inventory/sync/mappings/new" element={<SyncMappingEditor />} />
        <Route path="/inventory/sync/:providerId/mappings/new" element={<SyncMappingEditor />} />
        <Route path="/inventory/sync/mappings/:id/:mode" element={<><SyncMappingEditor /><LocationProbe /></>} />
      </Routes>
      </PermissionsContext.Provider>
    </MemoryRouter>
  </AllPermissions></QueryClientProvider>;
  const { rerender } = render(withPermissions(permissions));
  return { client, setPermissions: (value: PermissionsValue) => rerender(withPermissions(value)) };
}

beforeEach(async () => {
  vi.clearAllMocks();
  await changeAppLanguage("en");
  api.get.mockResolvedValue(config);
  api.providers.mockResolvedValue({ items: [], total: 0 });
  api.provider.mockResolvedValue({ id: PROVIDER_ID, name: "Inventory NetBox", providerId: "netbox" });
  api.update.mockResolvedValue({ ...config, id: "mapping-2", version: 2 });
  api.operators.mockResolvedValue([]);
  api.nativeResource.mockResolvedValue({ resources: [
    { sourceEntity: "dcim.devices", targetEntity: "Devices",
      fields: [{ name: "name", fieldType: "string", required: true }, { name: "status", fieldType: "string", required: false }] },
  ] });
  api.sourceCatalogue.mockResolvedValue(sourceCatalogueFixture());
});

describe("SyncMappingEditor workbench", () => {
  it.each(["success", "error"] as const)("ignores a late %s save after the actor changes", async outcome => {
    let resolve!: (value: MappingConfiguration) => void;
    let reject!: (error: Error) => void;
    api.get.mockResolvedValue(configured);
    api.update.mockReturnValue(new Promise<MappingConfiguration>((ok, fail) => { resolve = ok; reject = fail; }));
    const principal = (scopeKey: string): PermissionsValue => ({
      can: () => true, canAny: () => true, hasRole: () => true, roles: [],
      userId: scopeKey, scopeKey, isAdmin: true,
    });
    const { client, setPermissions } = renderEditor(undefined, principal("first"));
    fireEvent.change(await screen.findByRole("textbox", { name: /configuration name/i }), { target: { value: "First draft" } });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    setPermissions(principal("second"));
    const name = await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.change(name, { target: { value: "Second draft" } });
    const setCache = vi.spyOn(client, "setQueryData");
    const invalidate = vi.spyOn(client, "invalidateQueries");
    vi.mocked(notify).mockClear();
    await act(async () => {
      if (outcome === "success") resolve({ ...configured, id: "mapping-2", version: 2, name: "First draft" });
      else reject(new Error("save failed"));
      await Promise.resolve();
    });
    expect(setCache).not.toHaveBeenCalled();
    expect(invalidate).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox", { name: /configuration name/i })).toHaveValue("Second draft");
    expect(screen.getByLabelText("Current URL")).toHaveTextContent("/inventory/sync/mappings/mapping-1/edit");
  });

  it("applies one current save and navigates to its saved version", async () => {
    let resolve!: (value: MappingConfiguration) => void;
    api.get.mockResolvedValue(configured);
    api.update.mockReturnValue(new Promise<MappingConfiguration>((ok) => { resolve = ok; }));
    const { client } = renderEditor();
    fireEvent.change(await screen.findByRole("textbox", { name: /configuration name/i }), { target: { value: "Current draft" } });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    const invalidate = vi.spyOn(client, "invalidateQueries");
    const saved = { ...configured, id: "mapping-2", version: 2, name: "Current draft" };
    api.get.mockResolvedValue(saved);
    await act(async () => { resolve(saved); await Promise.resolve(); });
    expect(client.getQueryData(mappingConfigurationQueryKey(saved.id, "test:allow"))).toEqual(saved);
    expect(invalidate).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(screen.getByLabelText("Current URL")).toHaveTextContent("/inventory/sync/mappings/mapping-2/edit");
    expect(await screen.findByRole("heading", { name: "Current draft v2" })).toBeInTheDocument();
  });

  it("only observes bound VMs on demand from a fresh clean saved version and drops the old actor's result", async () => {
    const ruleId = `${PROVIDER_ID}:2`;
    const saved: MappingConfiguration = {
      ...configured,
      id: ruleId,
      logical_id: PROVIDER_ID,
      version: 2,
      selection: { filters: {} },
      entity_mappings: [{
        id: "vm-mapping", source_entity: "virtualization.virtual-machines",
        target_entity: "piping.inventory.virtualmachine", enabled: true,
        field_mappings: [{
          id: "vm-name", source_field: "name", target_field: "name", enabled: true,
          forward_transform: { operator: "identity", args: { field: "name" } }, reverse_transform: null,
        }],
      }],
    };
    const principal = (id: string, execute: boolean) => buildPermissions({
      id, username: id, email: `${id}@example.test`, roles: ["inventory-editor"],
      capabilities: [
        { action: "READ", resourceType: "INVENTORY" },
        { action: "UPDATE", resourceType: "INVENTORY" },
        { action: "EXECUTE", resourceType: "INVENTORY" },
      ],
      uiCapabilities: execute ? [{ action: "EXECUTE", resourceType: "INVENTORY" }] : [],
    });
    api.get.mockResolvedValueOnce(saved).mockResolvedValue({ ...saved, is_latest: false });
    let finish!: (page: unknown) => void;
    api.boundPreview.mockReturnValueOnce(new Promise<unknown>((resolve) => { finish = resolve; }));
    const { client, setPermissions } = renderEditor(
      `/inventory/sync/mappings/${PROVIDER_ID.toUpperCase()}:002/edit`,
      principal("first-editor", false),
    );
    const action = { name: /preview visible bound VMs/i };
    await screen.findByRole("textbox", { name: /configuration name/i });
    expect(screen.queryByRole("button", action)).not.toBeInTheDocument();
    setPermissions(principal("first-editor", true));
    await screen.findByRole("button", action);
    const name = screen.getByRole("textbox", { name: /configuration name/i });
    fireEvent.click(screen.getByRole("treeitem", { name: /name/ }));
    expect(api.boundPreview).not.toHaveBeenCalled();

    fireEvent.change(name, { target: { value: "Unsaved name" } });
    expect(screen.queryByRole("button", action)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as v3/i })).toBeEnabled();
    expect(api.boundPreview).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: saved.name } });
    fireEvent.click(await screen.findByRole("button", action));
    expect(api.boundPreview).toHaveBeenCalledExactlyOnceWith(
      ruleId, { limit: 25, offset: 0 }, expect.any(AbortSignal),
    );
    const signal: unknown = api.boundPreview.mock.calls[0]?.[2];
    if (!(signal instanceof AbortSignal)) throw new Error("Expected an AbortSignal");
    const second = principal("second-editor", true);
    setPermissions(second);
    expect(signal.aborted).toBe(true);
    act(() => finish({
      scope: "visible_bound_virtual_machines", mapping_version: ruleId, limit: 25, offset: 0,
      total: 1, items: [{
        local_id: "first-editors-visible-vm", outcome: "included", reason: { reason: "unfiltered" },
      }],
    }));
    await screen.findByRole("heading", { name: "Inventory pull v2" });
    expect(api.get).toHaveBeenCalledTimes(2);
    expect(api.get).toHaveBeenLastCalledWith(ruleId, expect.any(AbortSignal));
    expect(screen.queryByText("first-editors-visible-vm")).not.toBeInTheDocument();
    expect(api.boundPreview).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("button", { name: /save as/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /^edit$/i })).not.toBeInTheDocument();

    // A newer draft is the authoring head; the addressed v2 is still active.
    api.boundPreview.mockResolvedValueOnce({
      scope: "visible_bound_virtual_machines", mapping_version: ruleId, limit: 25, offset: 0,
      total: 0, items: [],
    });
    fireEvent.click(screen.getByRole("button", action));
    await screen.findByText(/0 visible bound virtual machines/i);
    expect(api.boundPreview).toHaveBeenCalledTimes(2);
    expect(api.boundPreview).toHaveBeenLastCalledWith(ruleId, { limit: 25, offset: 0 }, expect.any(AbortSignal));
    expect(api.update).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();

    act(() => client.setQueryData(mappingConfigurationQueryKey(ruleId, second.scopeKey), {
      ...saved, is_latest: false, status: "retired", retired_at: "2026-12-03T00:00:00Z",
    }));
    await waitFor(() => expect(screen.queryByText(/0 visible bound virtual machines/i)).not.toBeInTheDocument());
    expect(screen.queryByRole("button", action)).not.toBeInTheDocument();
    expect(api.boundPreview).toHaveBeenCalledTimes(2);
  });

  it("previews one new QEMU VM on demand and drops its result with the actor, grant or version", async () => {
    const saved = { ...savedQemuRule, is_latest: false };
    const ref = saved.id;
    const permission = (id: string, entryCreate: boolean) => buildPermissions({
      id, username: id, roles: [], email: `${id}@example.test`,
      capabilities: ["READ", "CREATE", "EXECUTE"].map(action => ({ action, resourceType: "INVENTORY" } as const)),
      uiCapabilities: (entryCreate ? ["READ", "CREATE", "EXECUTE"] : ["READ", "EXECUTE"])
        .map(action => ({ action, resourceType: "INVENTORY" } as const)),
    } as CurrentUser);
    api.get.mockResolvedValue(saved);
    api.provider.mockResolvedValue({ id: PROVIDER_ID, name: "Fixture source", providerId: "proxmox", enabled: false });
    const a = permission("first", true), b = permission("second", true);
    const { client, setPermissions } = renderEditor(`/inventory/sync/mappings/${ref}/readonly`, permission("first", false));
    const button = () => screen.queryByRole("button", { name: "Preview new VM" });
    await screen.findByRole("button", { name: /preview visible bound VMs/i });
    expect(button()).toBeNull();
    setPermissions(a);
    const first = await screen.findByRole("button", { name: "Preview new VM" });
    expect(api.prospective).not.toHaveBeenCalled();
    let finish!: (value: unknown) => void;
    api.prospective.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    fireEvent.click(first);
    expect(api.prospective).toHaveBeenCalledExactlyOnceWith(ref, "100", expect.any(AbortSignal));
    const signal: unknown = api.prospective.mock.calls[0]?.[2];
    if (!(signal instanceof AbortSignal)) throw new Error("Missing observation signal");
    setPermissions(b);
    expect(signal.aborted).toBe(true);
    act(() => finish({ action: "create", domainId: OLD_RUN_ID, fields: { name: "previous actor's guest" } }));
    const second = await screen.findByRole("button", { name: "Preview new VM" });
    expect(screen.queryByText("previous actor's guest")).toBeNull();
    expect(api.prospective).toHaveBeenCalledTimes(1);
    api.prospective.mockResolvedValueOnce({ action: "create", domainId: RUN_ID, fields: { name: "selected guest", vcpus: 0.25, memory: 0 } });
    fireEvent.click(second);
    const panel = screen.getByRole("region", { name: /QEMU 100/ });
    expect(await within(panel).findByText("selected guest")).toBeVisible();
    for (const text of [RUN_ID, "0.25", "0"]) expect(within(panel).getByText(text)).toBeVisible();
    api.prospective.mockResolvedValueOnce({ action: "blocked", domainId: RUN_ID, blockers: [{ code: "field_mapping_missing", field: "status" }] });
    fireEvent.click(second);
    expect(await within(panel).findByText("This rule cannot create the VM")).toBeVisible();
    expect(within(panel).getByText("status")).toBeVisible();
    expect(within(panel).queryByText("selected guest")).toBeNull();
    setPermissions(permission("second", false));
    expect(button()).toBeNull();
    expect(screen.queryByText("This rule cannot create the VM")).toBeNull();
    setPermissions(b);
    await screen.findByRole("button", { name: "Preview new VM" });
    act(() => client.setQueryData(mappingConfigurationQueryKey(ref, b.scopeKey), { ...saved, status: "retired" }));
    await waitFor(() => expect(button()).toBeNull());
    expect(api.prospective).toHaveBeenCalledTimes(3);
    for (const call of [api.boundPreview, api.create, api.update, api.sample]) expect(call).not.toHaveBeenCalled();
  });

  it("never previews a dirty or wider QEMU rule as one new VM", async () => {
    const saved = savedQemuRule;
    const ref = saved.id;
    api.get.mockResolvedValue(saved);
    api.provider.mockResolvedValue({ id: PROVIDER_ID, name: "Fixture source", providerId: "proxmox" });
    const { client } = renderEditor(`/inventory/sync/mappings/${ref}/edit`);
    const queryButton = () => screen.queryByRole("button", { name: "Preview new VM" });
    await screen.findByRole("button", { name: "Preview new VM" });
    const name = screen.getByRole("textbox", { name: /configuration name/i });
    fireEvent.change(name, { target: { value: "Not saved" } });
    expect(queryButton()).toBeNull();
    fireEvent.change(name, { target: { value: saved.name } });
    await screen.findByRole("button", { name: "Preview new VM" });
    for (const rule of [
      { include_ids: ["100", "101"] }, { include_ids: ["0100"] }, { include_ids: ["18446744073709551616"] },
      { include_ids: ["100"], exclude_ids: ["102"] }, { include: [{ field: "pool", equals: "prod" }] },
    ]) {
      act(() => client.setQueryData(mappingConfigurationQueryKey(ref, "test:allow"), {
        ...saved, selection: { filters: { "pve.qemu-vms": rule } },
      }));
      await waitFor(() => expect(queryButton()).toBeNull());
    }
    expect(api.prospective).not.toHaveBeenCalled();
  });

  it("keeps the reverse disclosure focusable in read-only mode without enabling edits", async () => {
    const entity = configured.entity_mappings[0];
    if (!entity || !entity.field_mappings[0]) throw new Error("Expected configured field mapping");
    api.get.mockResolvedValue({ ...configured, entity_mappings: [{ ...entity, field_mappings: [{
      ...entity.field_mappings[0],
      reverse_transform: { operator: "concat", canonical_json: '{"op":"concat","args":[1,2]}' },
    }] }] });
    renderEditor("/inventory/sync/mappings/mapping-1/readonly");
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    const disclosure = screen.getByRole("button", { name: /reverse transform/i });
    expect(disclosure).toBeEnabled();
    disclosure.focus();
    expect(disclosure).toHaveFocus();
    expect(screen.getByRole("combobox", { name: /operator.*forward/i })).toBeDisabled();
    expect(screen.getByRole("textbox", { name: /field path/i })).toBeDisabled();
    expect(screen.queryByRole("button", { name: en.sync.mapping.clearReverse })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: en.sync.mapping.suggestReverse })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save as/i })).not.toBeInTheDocument();
    expect(screen.getByText(en.sync.mapping.savedExpressionNotEditable)).toBeInTheDocument();
    fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText(en.sync.mapping.savedExpressionNotEditable)).not.toBeInTheDocument();
    fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText(en.sync.mapping.savedExpressionNotEditable)).toBeInTheDocument();
    fireEvent.keyDown(screen.getByRole("tab", { name: en.sync.mapping.tabSettings }), { key: "Enter" });
    expect(screen.getByRole("switch", { name: en.sync.mapping.entityEnabled })).toBeDisabled();
    expect(api.update).not.toHaveBeenCalled();
    expect(api.suggest).not.toHaveBeenCalled();
  });

  it("preserves opaque nested concat and its large integer through JSON wire steps and preview", async () => {
    const canonical = '{"op":"concat","args":[{"field":"name"},{"op":"upper","args":[{"field":"status"}]},{"literal":9007199254740993}]}';
    const expression = { operator: "concat" as const, canonical_json: canonical };
    const entity = configured.entity_mappings[0];
    if (!entity || !entity.field_mappings[0]) throw new Error("Expected configured field mapping");
    const saved: MappingConfiguration = { ...configured, entity_mappings: [{ ...entity, field_mappings: [
      { ...entity.field_mappings[0], forward_transform: expression, reverse_transform: expression },
      { id: "field-2", source_field: "status", target_field: "status", enabled: true, forward_transform: { operator: "trim", args: { field: "status" } }, reverse_transform: null },
    ] }] };
    api.get.mockResolvedValue(JSON.parse(JSON.stringify(saved)));
    api.sample.mockResolvedValue({ name: "old", status: " active " });
    api.preview.mockResolvedValue({ result: {}, errors: [], warnings: [] });
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    expect(screen.getAllByText("concat")).toHaveLength(2);
    expect(screen.getAllByText(en.sync.mapping.savedExpressionNotEditable)).toHaveLength(2);
    expect(screen.queryByText("identity")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("treeitem", { name: /status/ }));
    fireEvent.change(screen.getByRole("textbox", { name: /field path/i }), { target: { value: "name" } });
    fireEvent.keyDown(screen.getByRole("tab", { name: en.sync.mapping.tabPreview }), { key: "Enter" });
    await waitFor(() => expect(api.preview).toHaveBeenCalledWith(expect.objectContaining({
      entity_mappings: [expect.objectContaining({ field_mappings: [
        expect.objectContaining({ forward_transform: expression, reverse_transform: expression }),
        expect.objectContaining({ forward_transform: { operator: "trim", args: { field: "name" } } }),
      ] })],
    }), { name: "old", status: " active " }, expect.any(AbortSignal)));
    const sent = JSON.parse(JSON.stringify(api.preview.mock.calls[0]?.[0]));
    expect(sent.entity_mappings[0].field_mappings[0].forward_transform.canonical_json).toBe(canonical);
    expect(sent.entity_mappings[0].field_mappings[0].reverse_transform.canonical_json).toBe(canonical);
  });

  it("shows saved numeric lookup and literal expressions read-only and preserves them", async () => {
    const lookupCanonical = '{"op":"lookup","args":[{"k":9007199254740991.1},{"field":"status"}]}';
    const literalCanonical = '{"op":"literal","args":[9007199254740991.1]}';
    const entity = configured.entity_mappings[0];
    if (!entity || !entity.field_mappings[0]) throw new Error("Expected configured field mapping");
    const saved: MappingConfiguration = { ...configured, entity_mappings: [{ ...entity, field_mappings: [
      { ...entity.field_mappings[0], forward_transform: { operator: "lookup", canonical_json: lookupCanonical }, reverse_transform: null },
      { id: "field-2", source_field: "vcpus", target_field: "vcpus", enabled: true, forward_transform: { operator: "literal", canonical_json: literalCanonical }, reverse_transform: null },
      { id: "field-3", source_field: "status", target_field: "status", enabled: true, forward_transform: { operator: "trim", args: { field: "status" } }, reverse_transform: null },
    ] }] };
    api.get.mockResolvedValue(JSON.parse(JSON.stringify(saved)));
    api.sample.mockResolvedValue({ name: "old", status: "active", vcpus: 1 });
    api.preview.mockResolvedValue({ result: {}, errors: [], warnings: [] });
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    expect(screen.getByText("lookup")).toBeInTheDocument();
    expect(screen.getByText(en.sync.mapping.savedExpressionNotEditable)).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /key field/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("treeitem", { name: /vcpus/ }));
    expect(screen.getByText("literal")).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /^value/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("treeitem", { name: /status/ }));
    fireEvent.change(screen.getByRole("textbox", { name: /field path/i }), { target: { value: "name" } });
    fireEvent.keyDown(screen.getByRole("tab", { name: en.sync.mapping.tabPreview }), { key: "Enter" });
    await waitFor(() => expect(api.preview).toHaveBeenCalled());
    const sent = JSON.parse(JSON.stringify(api.preview.mock.calls[0]?.[0]));
    expect(sent.entity_mappings[0].field_mappings[0].forward_transform.canonical_json).toBe(lookupCanonical);
    expect(sent.entity_mappings[0].field_mappings[1].forward_transform.canonical_json).toBe(literalCanonical);
  });

  it("keeps an opaque computed date_format operand read-only while a neighbour changes", async () => {
    const canonical = '{"op":"date_format","args":[{"op":"trim","args":[{"field":"created"}]},"%Y-%m-%d","%d.%m.%Y"]}';
    const opaque = { operator: "date_format" as const, canonical_json: canonical };
    const entity = configured.entity_mappings[0];
    if (!entity || !entity.field_mappings[0]) throw new Error("Expected configured field mapping");
    const saved: MappingConfiguration = { ...configured, entity_mappings: [{ ...entity, field_mappings: [
      { ...entity.field_mappings[0], source_field: "created", target_field: "created", forward_transform: opaque, reverse_transform: opaque },
      { id: "field-2", source_field: "status", target_field: "status", enabled: true, forward_transform: { operator: "trim", args: { field: "status" } }, reverse_transform: null },
    ] }] };
    api.get.mockResolvedValue(JSON.parse(JSON.stringify(saved)));
    api.sample.mockResolvedValue({ created: "2026-01-01", status: " active " });
    api.preview.mockResolvedValue({ result: {}, errors: [], warnings: [] });
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /created/ }));
    expect(screen.getAllByText("date_format")).toHaveLength(2);
    expect(screen.getAllByText(en.sync.mapping.savedExpressionNotEditable)).toHaveLength(2);
    expect(screen.queryByRole("textbox", { name: /input format/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /output format/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("treeitem", { name: /status/ }));
    fireEvent.change(screen.getByRole("textbox", { name: /field path/i }), { target: { value: "name" } });
    fireEvent.keyDown(screen.getByRole("tab", { name: en.sync.mapping.tabPreview }), { key: "Enter" });
    await waitFor(() => expect(api.preview).toHaveBeenCalled());
    const sent = JSON.parse(JSON.stringify(api.preview.mock.calls[0]?.[0]));
    expect(sent.entity_mappings[0].field_mappings[0].forward_transform).toEqual(opaque);
    expect(typeof sent.entity_mappings[0].field_mappings[0].forward_transform.canonical_json).toBe("string");
    expect(sent.entity_mappings[0].field_mappings[0].forward_transform.args).toBeUndefined();
    expect(sent.entity_mappings[0].field_mappings[1].forward_transform).toEqual({ operator: "trim", args: { field: "name" } });
  });

  it("saves a newly authored literal with its real JSON number type", async () => {
    api.get.mockResolvedValue(configured);
    api.sample.mockResolvedValue({ name: "old", status: "active" });
    api.preview.mockResolvedValue({ result: {}, errors: [], warnings: [] });
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    fireEvent.click(screen.getByRole("combobox", { name: /forward transform/i }));
    fireEvent.click(await screen.findByRole("option", { name: /^literal/ }));
    fireEvent.change(screen.getByRole("textbox", { name: /value/i }), { target: { value: "43" } });
    fireEvent.click(screen.getByRole("combobox", { name: /type/i }));
    fireEvent.click(screen.getByRole("option", { name: "number" }));
    fireEvent.keyDown(screen.getByRole("tab", { name: en.sync.mapping.tabPreview }), { key: "Enter" });
    await waitFor(() => expect(api.preview).toHaveBeenCalled());
    const sent = JSON.parse(JSON.stringify(api.preview.mock.calls[0]?.[0]));
    const transform = sent.entity_mappings[0].field_mappings[0].forward_transform;
    expect(transform).toEqual({ operator: "literal", args: { value: 43, value_type: "number" } });
    expect(typeof transform.args.value).toBe("number");
  });

  it("previews the edited expression without saving a mapping version", async () => {
    api.get.mockResolvedValue(configured);
    api.sample.mockResolvedValue({ name: "old", status: "  active  " });
    api.preview.mockResolvedValue({ result: { Devices: { name: "active" } }, errors: [], warnings: [] });
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    expect(api.nativeResource).not.toHaveBeenCalled();
    fireEvent.change(screen.getByRole("textbox", { name: /field path/i }), { target: { value: "status" } });
    fireEvent.keyDown(screen.getByRole("tab", { name: en.sync.mapping.tabPreview }), { key: "Enter" });
    await waitFor(() => expect(api.preview).toHaveBeenCalledWith(expect.objectContaining({
      source_provider_id: configured.provider_id,
      entity_mappings: [expect.objectContaining({ field_mappings: [
        expect.objectContaining({ forward_transform: { operator: "trim", args: { field: "status" } } }),
      ] })],
    }), { name: "old", status: "  active  " }, expect.any(AbortSignal)));
    expect(screen.getByText(en.sync.mapping.samplePreviewScope)).toBeInTheDocument();
    expect(api.sourceCatalogue).toHaveBeenCalledWith(configured.provider_id, "pull");
    expect(api.nativeResource).toHaveBeenCalledWith();
    expect(api.update).not.toHaveBeenCalled();
    expect(api.create).not.toHaveBeenCalled();
  });

  it.each([false, true])("exposes only persisted entity settings (readonly: %s)", async readonly => {
    const saved: MappingConfiguration = { ...configured, id: "mapping-2", version: 2,
      entity_mappings: configured.entity_mappings.map(entity => ({ ...entity, enabled: false })) };
    api.get.mockResolvedValueOnce(configured).mockResolvedValue(saved);
    api.update.mockResolvedValue(saved);
    renderEditor(`/inventory/sync/mappings/mapping-1/${readonly ? "readonly" : "edit"}`);
    await screen.findByRole("heading", { name: "Inventory pull v1" });
    fireEvent.click(screen.getByRole("treeitem", { name: /name/ }));
    fireEvent.keyDown(screen.getByRole("tab", { name: en.sync.mapping.tabSettings }), { key: "Enter" });
    const enabled = screen.getByRole("switch", { name: en.sync.mapping.entityEnabled });
    expect(enabled).toBeChecked();
    expect(screen.getAllByRole("switch")).toHaveLength(1);
    if (readonly) {
      expect(enabled).toBeDisabled();
      expect(api.update).not.toHaveBeenCalled();
    } else {
      fireEvent.click(enabled);
      expect(enabled).not.toBeChecked();
      fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
      await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
      expect(api.update).toHaveBeenCalledWith(configured.id, {
        name: configured.name, direction: configured.direction, conflict_mode: configured.conflict_mode,
        entity_mappings: saved.entity_mappings,
      }, expect.anything());
      for (const entity of api.update.mock.calls[0]?.[1].entity_mappings ?? []) {
        for (const key of ["auto_sync_enabled", "dry_run_mode", "verbose_logging"]) expect(entity).not.toHaveProperty(key);
      }
      await screen.findByRole("heading", { name: "Inventory pull v2" });
      expect(screen.getByRole("switch", { name: en.sync.mapping.entityEnabled })).not.toBeChecked();
    }
  });

  it("authors include and exclude predicates while retaining other rule data", async () => {
    const selection = { filters: {
      "dcim.devices": { include_ids: ["a"], exclude_ids: ["b"], include: [{ field: "foreign", equals: { untouched: true } }] },
      "dcim.sites": { exclude: [{ field: "name", equals: "other" }] },
    } };
    const original = { ...configured, selection };
    const source = sourceCatalogueFixture();
    source.resources[0]!.fields.push({
      name: "tags", value: { kind: "array", items: { kind: "scalar", scalar: "text" } },
      required: false, nullable: false, readOnly: true, unit: undefined, description: "",
    } as never);
    source.capabilities[0]!.fields.push("tags");
    api.sourceCatalogue.mockResolvedValue(source);
    api.get.mockResolvedValue(original);
    api.update.mockImplementation((_id: string, body: { selection: typeof selection }) => Promise.resolve({ ...original, ...body, id: "mapping-2", version: 2 }));
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /dcim.devices/i }));
    const panel = screen.getByRole("region", { name: en.sync.mapping.selection.title });
    fireEvent.click(await within(panel).findByRole("button", { name: "Add condition" }));
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled();
    fireEvent.click(within(panel).getByRole("combobox", { name: "Source field" }));
    expect(screen.queryByRole("option", { name: /serial/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: /name \(text, equals\)/ }));
    expect(within(panel).getByRole("button", { name: "Add condition" })).toBeDisabled();
    fireEvent.change(within(panel).getByLabelText("Value"), { target: { value: "edge" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Add condition" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Add condition" }));
    fireEvent.click(within(panel).getByRole("combobox", { name: "Condition" }));
    fireEvent.click(screen.getByRole("option", { name: "Exclude" }));
    fireEvent.click(within(panel).getByRole("combobox", { name: "Source field" }));
    fireEvent.click(screen.getByRole("option", { name: /tags \(text, contains\)/ }));
    fireEvent.change(within(panel).getByLabelText("Value"), { target: { value: "decommissioned" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Add condition" }));
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(original.id, {
      name: original.name, direction: original.direction, conflict_mode: original.conflict_mode,
      selection: { filters: {
        ...selection.filters,
        "dcim.devices": { ...selection.filters["dcim.devices"], include: [
          ...selection.filters["dcim.devices"].include, { field: "name", equals: "edge" },
        ], exclude: [{ field: "tags", contains: "decommissioned" }] },
      } },
    }, expect.anything()));
    expect(api.update.mock.calls[0]?.[1]).not.toHaveProperty("entity_mappings");
  });

  it("removes a supported condition after a refetch with one selection-only PATCH", async () => {
    const rawJSON = (JSON as unknown as { rawJSON: (value: string) => unknown }).rawJSON;
    const stored = () => ({ ...configured, selection_numbers_exact: true, selection: { filters: {
      "dcim.devices": { exclude_ids: ["keep"], exclude: [{ field: "name", equals: "retired" }] },
      "dcim.sites": { include: [{ field: "weight", equals: rawJSON("1e3") }] },
    } } });
    api.get.mockResolvedValue(stored());
    const { client } = renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /dcim.devices/i }));
    const panel = screen.getByRole("region", { name: en.sync.mapping.selection.title });
    await within(panel).findByText(/name equals retired/);
    api.get.mockResolvedValue(stored());
    await act(async () => { await client.refetchQueries({ queryKey: mappingConfigurationQueryKey(configured.id, "test:allow") }); });
    fireEvent.click(within(panel).getByRole("button", { name: "Remove condition" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Confirm removal" }));
    api.update.mockResolvedValue({ ...stored(), id: "mapping-2", version: 2 });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    const body = api.update.mock.calls[0]?.[1] as Record<string, unknown>;
    expect(body).not.toHaveProperty("entity_mappings");
    expect(JSON.stringify(body.selection)).toContain('"equals":1e3');
    expect(body.selection).toEqual({ filters: {
      "dcim.devices": { exclude_ids: ["keep"], exclude: [] },
      "dcim.sites": { include: [{ field: "weight", equals: rawJSON("1e3") }] },
    } });
  });

  it.each([
    ["no effective operations", { operations: [], fields: ["name"] }],
    ["no field permission", { operations: ["read_page"], fields: [] }],
  ])("does not offer predicates with %s", async (_label, capability) => {
    api.get.mockResolvedValue(configured);
    api.sourceCatalogue.mockResolvedValue(sourceCatalogueFixture({ capabilities: [{ entity: "dcim.devices", ...capability }] }));
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /dcim.devices/i }));
    const panel = screen.getByRole("region", { name: en.sync.mapping.selection.title });
    expect(await within(panel).findByText(en.sync.mapping.selection.conditionsUnavailable)).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Add condition" })).not.toBeInTheDocument();
  });

  it("requires confirmation to remove a supported condition and can cancel", async () => {
    api.get.mockResolvedValue({ ...configured, selection: { filters: { "dcim.devices": { include: [{ field: "name", equals: "edge" }] } } } });
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /dcim.devices/i }));
    const panel = screen.getByRole("region", { name: en.sync.mapping.selection.title });
    fireEvent.click(await within(panel).findByRole("button", { name: "Remove condition" }));
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled();
    fireEvent.click(within(panel).getByRole("button", { name: "Cancel" }));
    expect(within(panel).getByText(/name equals edge/)).toBeInTheDocument();
    fireEvent.click(within(panel).getByRole("button", { name: "Remove condition" }));
    fireEvent.click(within(panel).getByRole("button", { name: "Confirm removal" }));
    expect(within(panel).queryByText(/name equals edge/)).not.toBeInTheDocument();
  });

  it("shows conditions without creation or removal to a reader", async () => {
    api.get.mockResolvedValue({ ...configured, selection: { filters: { "dcim.devices": { include: [{ field: "name", equals: "edge" }] } } } });
    renderEditor("/inventory/sync/mappings/mapping-1/readonly");
    fireEvent.click(await screen.findByRole("treeitem", { name: /dcim.devices/i }));
    const panel = screen.getByRole("region", { name: en.sync.mapping.selection.title });
    expect(within(panel).getByText(/name equals edge/)).toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Add condition" })).not.toBeInTheDocument();
    expect(within(panel).queryByRole("button", { name: "Remove condition" })).not.toBeInTheDocument();
  });

  it("resets a stale chosen field when the refreshed catalogue no longer grants it", async () => {
    api.get.mockResolvedValue(configured);
    const { client } = renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /dcim.devices/i }));
    const panel = screen.getByRole("region", { name: en.sync.mapping.selection.title });
    fireEvent.click(await within(panel).findByRole("button", { name: "Add condition" }));
    fireEvent.click(within(panel).getByRole("combobox", { name: "Source field" }));
    fireEvent.click(screen.getByRole("option", { name: /name \(text, equals\)/ }));
    fireEvent.change(within(panel).getByLabelText("Value"), { target: { value: "edge" } });
    expect(within(panel).getByRole("button", { name: "Add condition" })).toBeEnabled();
    api.sourceCatalogue.mockResolvedValue(sourceCatalogueFixture({ capabilities: [{ entity: "dcim.devices", operations: ["read_page"], fields: ["serial"] }] }));
    await act(async () => { await client.invalidateQueries({ queryKey: ["sync", "source-catalogue"] }); });
    await waitFor(() => expect(within(panel).getByRole("button", { name: "Add condition" })).toBeDisabled());
    expect(within(panel).queryByText(/equals · text/)).not.toBeInTheDocument();
  });

  it.each(["read grant", "field type"])("refuses to save a staged condition after its %s changes", async changed => {
    api.get.mockResolvedValue(configured);
    const { client } = renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /dcim.devices/i }));
    const panel = screen.getByRole("region", { name: en.sync.mapping.selection.title });
    fireEvent.click(await within(panel).findByRole("button", { name: "Add condition" }));
    fireEvent.click(within(panel).getByRole("combobox", { name: "Source field" }));
    fireEvent.click(screen.getByRole("option", { name: /name \(text, equals\)/ }));
    fireEvent.change(within(panel).getByLabelText("Value"), { target: { value: "edge" } });
    fireEvent.click(within(panel).getByRole("button", { name: "Add condition" }));
    const save = screen.getByRole("button", { name: /save as v2/i });
    expect(save).toBeEnabled();

    const narrowed = sourceCatalogueFixture();
    if (changed === "read grant") narrowed.capabilities[0]!.fields = ["status"];
    else narrowed.resources[0]!.fields.find(field => field.name === "name")!.value = { kind: "scalar", scalar: "integer" };
    api.sourceCatalogue.mockResolvedValue(narrowed);
    await act(async () => { await client.invalidateQueries({ queryKey: ["sync", "source-catalogue"] }); });
    await waitFor(() => expect(save).toBeDisabled());
    fireEvent.click(save);
    expect(api.update).not.toHaveBeenCalled();

    api.sourceCatalogue.mockResolvedValue(sourceCatalogueFixture());
    fireEvent.click(screen.getByRole("button", { name: en.sync.mapping.selection.refreshCatalogue }));
    await waitFor(() => expect(save).toBeEnabled());
    fireEvent.click(save);
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    expect(api.update.mock.calls[0]?.[1].selection.filters["dcim.devices"].include).toEqual([{ field: "name", equals: "edge" }]);
  });

  it("does not save a staged removal after losing read access to that condition", async () => {
    api.get.mockResolvedValue({ ...configured, selection: { filters: { "dcim.devices": { exclude: [{ field: "name", equals: "keep-out" }] } } } });
    const { client } = renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /dcim.devices/i }));
    fireEvent.click(await screen.findByRole("button", { name: "Remove condition" }));
    fireEvent.click(screen.getByRole("button", { name: "Confirm removal" }));
    const save = screen.getByRole("button", { name: /save as v2/i });
    expect(save).toBeEnabled();
    api.sourceCatalogue.mockResolvedValue(sourceCatalogueFixture({ capabilities: [] }));
    await act(async () => { await client.invalidateQueries({ queryKey: ["sync", "source-catalogue"] }); });
    await screen.findByText(en.sync.mapping.selection.changedConditionUnavailable);
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(api.update).not.toHaveBeenCalled();
  });

  it("does not use a retained source catalogue while its refetch fails", async () => {
    api.get.mockResolvedValue(configured);
    const { client } = renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /dcim.devices/i }));
    const panel = screen.getByRole("region", { name: en.sync.mapping.selection.title });
    expect(await within(panel).findByRole("button", { name: "Add condition" })).toBeInTheDocument();
    api.sourceCatalogue.mockRejectedValue(new Error("unavailable"));
    await act(async () => { await client.invalidateQueries({ queryKey: ["sync", "source-catalogue"] }); });
    await waitFor(() => expect(within(panel).queryByRole("button", { name: "Add condition" })).not.toBeInTheDocument());
    expect(within(panel).getByText(en.sync.mapping.selection.conditionsUnavailable)).toBeInTheDocument();
    api.sourceCatalogue.mockResolvedValue(sourceCatalogueFixture());
    fireEvent.click(within(panel).getByRole("button", { name: en.sync.mapping.selection.refreshCatalogue }));
    expect(await within(panel).findByRole("button", { name: "Add condition" })).toBeInTheDocument();
  });

  it("preserves every saved selector when renaming a version", async () => {
    const selection = { filters: {
      "virtual_machines": { include_ids: ["vm:101"], exclude_ids: ["vm:102"], include: [{ field: "pool", equals: "blue" }] },
      "hosts": { exclude: [{ field: "tags", contains: "test" }] },
    } };
    const original: MappingConfiguration = { ...configured, selection };
    api.get.mockResolvedValue(original);
    api.update.mockResolvedValue({ ...original, name: "Renamed", version: 2 });
    renderEditor();
    fireEvent.change(await screen.findByRole("textbox", { name: /configuration name/i }), { target: { value: "Renamed" } });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(original.id, expect.objectContaining({
      name: "Renamed",
    }), expect.anything()));
    expect(api.update.mock.calls[0]?.[1]).not.toHaveProperty("selection");
    expect(api.update.mock.calls[0]?.[1]).not.toHaveProperty("entity_mappings");
  });

  it("does not offer a save when the response ID differs from the addressed version", async () => {
    api.get.mockResolvedValue({ ...configured, id: `${PROVIDER_ID}:1`, logical_id: PROVIDER_ID });
    const alias = `${PROVIDER_ID.replaceAll("-", "")}:1`;
    const { client } = renderEditor(`/inventory/sync/mappings/${alias}/edit`);
    await waitFor(() => expect(client.getQueryState(mappingConfigurationQueryKey(alias, "test:allow"))?.status).toBe("success"));
    expect(screen.queryByRole("button", { name: /save as v2/i })).not.toBeInTheDocument();
    expect(screen.getByText(en.notFound.title)).toBeInTheDocument();
    expect(api.update).not.toHaveBeenCalled();
  });

  it("keeps an inexact numeric selection read-only and omits it from a rename after refetch", async () => {
    const saved: MappingConfiguration = { ...configured, selection_numbers_exact: false, selection: {
      filters: { "dcim.devices": { include: [{ field: "weight", equals: 9007199254740991 }] } },
    } };
    api.get.mockResolvedValue(saved);
    api.update.mockResolvedValue({ ...saved, name: "Renamed", version: 2 });
    const { client } = renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    expect(screen.getByText(en.sync.mapping.selection.precisionUnavailable)).toBeInTheDocument();
    expect(screen.getByText(/numeric value unavailable/)).toBeInTheDocument();
    expect(screen.queryByText(/9007199254740991/)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add include ID" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByRole("textbox", { name: /configuration name/i }), { target: { value: "Renamed" } });
    api.get.mockResolvedValue(structuredClone(saved));
    await act(async () => { await client.refetchQueries({ queryKey: mappingConfigurationQueryKey(saved.id, "test:allow") }); });
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    expect(api.update.mock.calls[0]?.[1]).not.toHaveProperty("selection");
  });

  it("keeps raw numeric operands when a saved version is refreshed in the query cache", async () => {
    const rawJSON = (JSON as unknown as { rawJSON: (value: string) => unknown }).rawJSON;
    const original = { ...configured, selection_numbers_exact: true, selection: {
      filters: { "dcim.devices": { include: [{ field: "weight", equals: rawJSON("9007199254740991.1") },
        { field: "metadata", equals: { rawJSON: "98765" } }] } },
    } };
    api.get.mockResolvedValue(original);
    const { client } = renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    expect(screen.getByText(/weight equals 9007199254740991\.1/)).toBeInTheDocument();
    expect(screen.queryByText(/metadata equals 98765/)).not.toBeInTheDocument();
    const updated = { ...original, selection: {
      filters: { "dcim.devices": { include: [{ field: "weight", equals: rawJSON("1e3") }] } },
    } };
    act(() => { client.setQueryData(mappingConfigurationQueryKey(configured.id, "test:allow"), updated); });
    const cached = client.getQueryData<MappingConfiguration>(mappingConfigurationQueryKey(configured.id, "test:allow"));
    expect(JSON.stringify(cached?.selection)).toContain('"equals":1e3');
  });

  it("edits one resource's IDs while retaining exclusions, predicates and other mappings", async () => {
    const selection = { filters: {
      "dcim.devices": { include_ids: ["a"], exclude_ids: ["b"], include: [{ field: "pool", equals: "blue" }] },
      "dcim.sites": { exclude: [{ field: "tags", contains: "test" }] },
    } };
    const original = { ...configured, selection };
    api.get.mockResolvedValue(original);
    api.update.mockResolvedValue({ ...original, version: 2 });
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    expect(screen.getByText(/pool equals blue/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Add include ID"), { target: { value: "c" } });
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Add include ID" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove a" }));
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(original.id, expect.objectContaining({
      selection: { filters: { ...selection.filters, "dcim.devices": { ...selection.filters["dcim.devices"], include_ids: ["c"] } } },
    }), expect.anything()));
  });

  it("does not reserialize untouched field expressions on a selection edit after a version refetch", async () => {
    const stored = () => {
      const version = structuredClone(configured);
      version.entity_mappings[0]!.field_mappings[0]!.forward_transform = {
        operator: "literal", args: { value: JSON.parse("9007199254740991.1") as number },
      };
      return version;
    };
    api.get.mockResolvedValue(stored());
    api.update.mockResolvedValue({ ...stored(), version: 2 });
    const { client } = renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    fireEvent.change(screen.getByLabelText("Add include ID"), { target: { value: "kept" } });
    fireEvent.click(screen.getByRole("button", { name: "Add include ID" }));
    act(() => { client.setQueryData(mappingConfigurationQueryKey(configured.id, "test:allow"), stored()); });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    const patch = api.update.mock.calls[0]?.[1];
    expect(patch.selection.filters["dcim.devices"].include_ids).toEqual(["kept"]);
    expect(patch).not.toHaveProperty("entity_mappings");
  });

  it("requires confirmation before removing the last include restriction", async () => {
    api.get.mockResolvedValue({ ...configured, selection: { filters: { "dcim.devices": { include_ids: ["a"], exclude_ids: ["b"] } } } });
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    expect(screen.queryByRole("button", { name: "Remove a" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Remove include restriction" }));
    expect(screen.getByRole("alert")).toHaveTextContent("all IDs");
    fireEvent.click(screen.getByRole("button", { name: "Confirm all IDs" }));
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(configured.id, expect.objectContaining({
      selection: { filters: { "dcim.devices": { include_ids: [], exclude_ids: ["b"] } } },
    }), expect.anything()));
  });

  it("shows saved IDs and predicates without editing controls in readonly mode", async () => {
    api.get.mockResolvedValue({ ...configured, selection: { filters: { "dcim.devices": { exclude_ids: ["b"], exclude: [{ field: "tags", contains: "test" }] } } } });
    renderEditor("/inventory/sync/mappings/mapping-1/readonly");
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    expect(screen.getByText("b")).toBeInTheDocument();
    expect(screen.getByText(/tags contains test/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add exclude ID" })).not.toBeInTheDocument();
  });

  it.each([
    ["destructive policy", { absence_policy: "delete_source_owned" as const }, en.sync.mapping.selection.requiresRetain],
    ["push", { direction: "push" as const }, en.sync.mapping.selection.requiresPull],
    ["unknown policy", { absence_policy: undefined }, en.sync.mapping.selection.unknownPolicy],
  ])("locks selection and save for %s without dropping saved filters", async (_label, patch, reason) => {
    const selection = { filters: { "dcim.devices": { include_ids: ["a"], exclude_ids: ["b"] } } };
    api.get.mockResolvedValue({ ...configured, ...patch, selection });
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    expect(screen.getByText(reason)).toBeInTheDocument();
    expect(screen.getByText("a")).toBeInTheDocument();
    expect(screen.getByText("b")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add include ID" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled();
    expect(api.update).not.toHaveBeenCalled();
  });

  it("blocks saving after switching a selected pull rule to push", async () => {
    const selection = { filters: { "dcim.devices": { include_ids: ["a"] } } };
    api.get.mockResolvedValue({ ...configured, selection });
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    expect(screen.getByRole("button", { name: "Add include ID" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("combobox", { name: "Direction" }));
    fireEvent.click(await screen.findByRole("option", { name: en.sync.mapping.directionPush }));
    expect(screen.getByText(en.sync.mapping.selection.requiresPull)).toBeInTheDocument();
    expect(screen.getByText("a")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled();
    expect(api.update).not.toHaveBeenCalled();
  });

  it("keeps a saved Proxmox write direction visible but cannot publish it", async () => {
    api.get.mockResolvedValue({ ...config, direction: "push" });
    api.provider.mockResolvedValue({ id: PROVIDER_ID, name: "PVE cluster", providerId: "proxmox" });
    renderEditor();
    await screen.findByText("PVE cluster");
    const direction = screen.getByRole("combobox", { name: en.sync.mapping.directionLabel });
    expect(direction).toHaveTextContent(en.sync.mapping.directionPush);
    expect(screen.getByText(en.sync.mapping.directionReadOnly)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled();

    fireEvent.click(direction);
    expect(screen.queryByRole("option", { name: en.sync.mapping.directionBidirectional })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: en.sync.mapping.directionPush })).toHaveAttribute("aria-disabled", "true");
    fireEvent.click(screen.getByRole("option", { name: en.sync.mapping.directionPull }));

    expect(screen.queryByText(en.sync.mapping.directionReadOnly)).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: /save as v2/i })).toBeEnabled());
    expect(api.update).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(
      config.id, expect.objectContaining({ direction: "pull" }), expect.anything(),
    ));
  });

  it("offers only Pull when the source type is not a known provider type", async () => {
    api.get.mockResolvedValue({ ...config, direction: "bidirectional" });
    api.provider.mockResolvedValue({ id: PROVIDER_ID, name: "Unknown source", providerId: "zabbix" });
    renderEditor();
    await screen.findByText("Unknown source");
    const direction = screen.getByRole("combobox", { name: en.sync.mapping.directionLabel });
    expect(direction).toHaveTextContent(en.sync.mapping.directionBidirectional);
    expect(screen.getByText(en.sync.mapping.directionTypeUnavailable)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled();

    fireEvent.click(direction);
    expect(screen.queryByRole("option", { name: en.sync.mapping.directionPush })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: en.sync.mapping.directionPull }));
    await waitFor(() => expect(screen.getByRole("button", { name: /save as v2/i })).toBeEnabled());
    expect(api.update).not.toHaveBeenCalled();
  });

  it("offers only Pull for a Custom source by its read-only contract", async () => {
    api.get.mockResolvedValue({ ...config, direction: "push" });
    api.provider.mockResolvedValue({ id: PROVIDER_ID, name: "Custom source", providerId: "custom" });
    renderEditor();
    await screen.findByText("Custom source");
    const direction = screen.getByRole("combobox", { name: en.sync.mapping.directionLabel });
    expect(direction).toHaveTextContent(en.sync.mapping.directionPush);
    expect(screen.getByText(en.sync.mapping.directionReadOnly)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled();
    fireEvent.click(direction);
    expect(screen.getByRole("option", { name: en.sync.mapping.directionPush })).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("option", { name: en.sync.mapping.directionBidirectional })).not.toBeInTheDocument();
  });

  it("shows a saved unsupported direction as-is in immutable history", async () => {
    api.get.mockResolvedValue({ ...config, direction: "bidirectional", is_latest: false });
    api.provider.mockResolvedValue({ id: PROVIDER_ID, name: "PVE cluster", providerId: "proxmox" });
    renderEditor("/inventory/sync/mappings/mapping-1/readonly");
    await screen.findByRole("heading", { level: 1, name: "Inventory pull v1" });
    expect(screen.getByText(en.sync.mapping.directionBidirectional, { selector: "dd" })).toBeInTheDocument();
    expect(screen.queryByRole("combobox", { name: en.sync.mapping.directionLabel })).not.toBeInTheDocument();
    expect(api.update).not.toHaveBeenCalled();
  });

  it("keeps the existing NetBox direction choices and publishes an explicit push rule", async () => {
    api.get.mockResolvedValue({ ...config, direction: "push" });
    renderEditor();
    await screen.findByText("Inventory NetBox");
    const direction = screen.getByRole("combobox", { name: en.sync.mapping.directionLabel });
    expect(direction).toHaveTextContent(en.sync.mapping.directionPush);
    expect(screen.queryByText(en.sync.mapping.directionReadOnly)).not.toBeInTheDocument();
    expect(screen.queryByText(en.sync.mapping.directionTypeUnavailable)).not.toBeInTheDocument();

    fireEvent.click(direction);
    expect(screen.getByRole("option", { name: en.sync.mapping.directionBidirectional })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: en.sync.mapping.directionPush }));
    const save = screen.getByRole("button", { name: /save as v2/i });
    expect(save).toBeEnabled();
    fireEvent.click(save);
    await waitFor(() => expect(api.update).toHaveBeenCalledWith(
      config.id, expect.objectContaining({ direction: "push" }), expect.anything(),
    ));
  });

  it("offers only Pull for a Proxmox source and excludes it as a target", async () => {
    api.providers.mockResolvedValue({ items: [
      { id: "provider-pve", providerId: "proxmox", name: "PVE cluster", config: {}, enabled: true, secretFields: [] },
      { id: "provider-nb", providerId: "netbox", name: "NetBox", config: {}, enabled: true, secretFields: [] },
    ], total: 2 });
    renderEditor("/inventory/sync/mappings/new");
    const providerSelect = screen.getByRole("combobox", { name: /provider/i });
    await waitFor(() => expect(providerSelect).toBeEnabled());

    const direction = screen.getByRole("combobox", { name: en.sync.mapping.directionLabel });
    fireEvent.click(direction);
    expect(screen.queryByRole("option", { name: en.sync.mapping.directionPush })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: en.sync.mapping.directionBidirectional })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: en.sync.mapping.directionPull }));

    const target = screen.getByRole("combobox", { name: en.sync.mapping.targetLabel });
    fireEvent.click(target);
    expect(screen.queryByRole("option", { name: /Provider: PVE cluster/ })).not.toBeInTheDocument();
    expect(screen.getByRole("option", { name: /Provider: NetBox/ })).toBeInTheDocument();
    expect(api.create).not.toHaveBeenCalled();
  });

  it("keeps a selected write direction when the draft source becomes read-only", async () => {
    api.providers.mockResolvedValue({ items: [
      { id: "provider-nb", providerId: "netbox", name: "NetBox", config: {}, enabled: true, secretFields: [] },
      { id: "provider-pve", providerId: "proxmox", name: "PVE cluster", config: {}, enabled: true, secretFields: [] },
    ], total: 2 });
    renderEditor("/inventory/sync/mappings/new");
    const providerSelect = screen.getByRole("combobox", { name: /provider/i });
    await waitFor(() => expect(providerSelect).toBeEnabled());

    const direction = screen.getByRole("combobox", { name: en.sync.mapping.directionLabel });
    fireEvent.click(direction);
    fireEvent.click(screen.getByRole("option", { name: en.sync.mapping.directionPush }));
    expect(direction).toHaveTextContent(en.sync.mapping.directionPush);

    fireEvent.click(providerSelect);
    fireEvent.click(await screen.findByRole("option", { name: /PVE cluster/ }));

    expect(screen.getByRole("combobox", { name: en.sync.mapping.directionLabel }))
      .toHaveTextContent(en.sync.mapping.directionPush);
    expect(screen.getByText(en.sync.mapping.directionReadOnly)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.save })).toBeDisabled();
    expect(api.create).not.toHaveBeenCalled();
  });

  it("blocks saving a NetBox rule whose saved target is a read-only provider", async () => {
    const targetId = "01a0f419-0000-4000-8000-000000000002";
    api.get.mockResolvedValue({ ...config, target: { kind: "provider", provider_id: targetId } });
    api.provider.mockImplementation((id: string) => Promise.resolve({
      id,
      name: id === targetId ? "PVE target" : "Inventory NetBox",
      providerId: id === targetId ? "proxmox" : "netbox",
    }));
    renderEditor();
    await screen.findByText("PVE target");
    fireEvent.change(screen.getByRole("textbox", { name: /configuration name/i }), {
      target: { value: "Renamed only" },
    });
    expect(screen.getByText(en.sync.mapping.targetWriteUnsupported)).toBeInTheDocument();
    const save = screen.getByRole("button", { name: /save as v2/i });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(api.update).not.toHaveBeenCalled();
  });

  it("does not trust a cached target type after the addressed request fails", async () => {
    const targetId = "01a0f419-0000-4000-8000-000000000002";
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(syncProviderQueryKey(targetId, "test:allow"), {
      id: targetId, name: "Cached target", providerId: "netbox", config: {}, enabled: true, secretFields: [],
    });
    api.get.mockResolvedValue({ ...config, target: { kind: "provider", provider_id: targetId } });
    api.provider.mockImplementation((id: string) => id === targetId
      ? Promise.reject(new ApiError({ status: 403, message: "private target" }))
      : Promise.resolve({ id, name: "Inventory NetBox", providerId: "netbox" }));
    renderEditor(undefined, undefined, client);
    await screen.findByText("Inventory NetBox");
    await waitFor(() => expect(screen.getByText(en.sync.mapping.targetWriteUnsupported)).toBeInTheDocument());
    expect(screen.queryByText("Cached target")).not.toBeInTheDocument();
    expect(screen.queryByText("private target")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled();
    expect(api.update).not.toHaveBeenCalled();
  });

  function expectPageOwner(editor = true) {
    expect(document.querySelectorAll('[data-slot="page-layout"]')).toHaveLength(0);
    expect(document.querySelectorAll('[data-slot="entity-editor-page"]')).toHaveLength(
      editor ? 1 : 0,
    );
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
  }

  it("discards the complete authoring draft on return to immutable detail and reopening edit", async () => {
    api.get.mockResolvedValue(configured);
    renderEditor("/inventory/sync/mappings/mapping-1/readonly");
    await screen.findByRole("heading", { name: "Inventory pull v1" });
    fireEvent.click(screen.getByRole("link", { name: en.edit }));
    fireEvent.change(await screen.findByRole("textbox", { name: /configuration name/i }), { target: { value: "Unsaved name" } });
    fireEvent.click(screen.getByRole("combobox", { name: /direction/i }));
    fireEvent.click(screen.getByRole("option", { name: en.sync.mapping.directionPush }));
    fireEvent.click(screen.getByRole("combobox", { name: /conflict mode/i }));
    fireEvent.click(screen.getByRole("option", { name: en.sync.mapping.conflictTargetWins }));
    fireEvent.click(screen.getByRole("treeitem", { name: /name/ }));
    fireEvent.change(screen.getByRole("textbox", { name: /field path/i }), { target: { value: "unsaved.field" } });
    fireEvent.click(screen.getByRole("button", { name: en.cancel }));
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: en.entityEditor.discard }));
    await screen.findByRole("link", { name: en.edit });
    expect(screen.getByRole("heading", { name: "Inventory pull v1" })).toBeInTheDocument();
    expect(screen.getByText(en.sync.mapping.directionPull, { selector: "dd" })).toBeInTheDocument();
    expect(screen.getByText(en.sync.mapping.conflictSourceWins, { selector: "dd" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("treeitem", { name: /name/ }));
    expect(screen.getByRole("textbox", { name: /field path/i })).toHaveValue("name");
    fireEvent.click(screen.getByRole("link", { name: en.edit }));
    expect(await screen.findByRole("textbox", { name: /configuration name/i })).toHaveValue("Inventory pull");
    expect(screen.getByRole("combobox", { name: /direction/i })).toHaveTextContent(en.sync.mapping.directionPull);
    expect(screen.getByRole("combobox", { name: /conflict mode/i })).toHaveTextContent(en.sync.mapping.conflictSourceWins);
    fireEvent.click(screen.getByRole("treeitem", { name: /name/ }));
    expect(screen.getByRole("textbox", { name: /field path/i })).toHaveValue("name");
    expect(api.update).not.toHaveBeenCalled();
  });

  it("does not expose an authoring draft after permission loss or restore it when permission returns", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    function PermissionHarness() {
      const [allowed, setAllowed] = useState(true);
      return <PermissionsContext.Provider value={{ can: () => allowed, canAny: () => allowed, hasRole: () => false, roles: [], userId: null, scopeKey: `test:allowed:${String(allowed)}`, isAdmin: allowed }}>
        <button onClick={() => setAllowed(value => !value)}>Toggle permission</button>
        <SyncMappingEditor />
      </PermissionsContext.Provider>;
    }
    render(<QueryClientProvider client={client}><MemoryRouter initialEntries={["/inventory/sync/mappings/mapping-1/edit"]}>
      <Routes><Route path="/inventory/sync/mappings/:id/:mode" element={<PermissionHarness />} /></Routes>
    </MemoryRouter></QueryClientProvider>);
    fireEvent.change(await screen.findByRole("textbox", { name: /configuration name/i }), { target: { value: "Unauthorized draft" } });
    fireEvent.click(screen.getByRole("button", { name: "Toggle permission" }));
    expect(await screen.findByRole("heading", { name: "Inventory pull v1" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /configuration name/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Toggle permission" }));
    expect(await screen.findByRole("textbox", { name: /configuration name/i })).toHaveValue("Inventory pull");
  });

  it("resets draft for another mapping id without wiping edits on a same-id query refresh", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    api.get.mockImplementation((id: string) => Promise.resolve(id === "mapping-2" ? { ...config, id, name: "Other mapping" } : config));
    function RouteHarness() {
      const navigate = useNavigate();
      return <><button onClick={() => navigate("/inventory/sync/mappings/mapping-2/edit")}>Other mapping</button><SyncMappingEditor /></>;
    }
    render(<QueryClientProvider client={client}><AllPermissions><MemoryRouter initialEntries={["/inventory/sync/mappings/mapping-1/edit"]}>
      <Routes><Route path="/inventory/sync/mappings/:id/:mode" element={<RouteHarness />} /></Routes>
    </MemoryRouter></AllPermissions></QueryClientProvider>);
    fireEvent.change(await screen.findByRole("textbox", { name: /configuration name/i }), { target: { value: "Keep valid edits" } });
    act(() => client.setQueryData(mappingConfigurationQueryKey("mapping-1", "test:allow-all"), { ...config, name: "Refreshed server name" }));
    expect(screen.getByRole("textbox", { name: /configuration name/i })).toHaveValue("Keep valid edits");
    fireEvent.click(screen.getByRole("button", { name: "Other mapping" }));
    expect(await screen.findByRole("heading", { name: "Other mapping v1" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /configuration name/i })).toHaveValue("Other mapping");
    expect(api.update).not.toHaveBeenCalled();
  });

  it("clears a discarded draft even when history returns to the same authoring identity", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><AllPermissions>
      <MemoryRouter initialEntries={["/inventory/sync/mappings/mapping-1/edit?context=list", "/inventory/sync/mappings/mapping-1/edit?context=detail"]} initialIndex={1}>
        <Routes><Route path="/inventory/sync/mappings/:id/:mode" element={<SyncMappingEditor />} /></Routes>
      </MemoryRouter>
    </AllPermissions></QueryClientProvider>);
    fireEvent.change(await screen.findByRole("textbox", { name: /configuration name/i }), { target: { value: "Discard this draft" } });
    fireEvent.click(screen.getByRole("button", { name: en.cancel }));
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: en.entityEditor.discard }));
    await waitFor(() => expect(screen.getByRole("textbox", { name: /configuration name/i })).toHaveValue("Inventory pull"));
    expect(api.update).not.toHaveBeenCalled();
  });

  it("owns editor chrome and back navigation while configuration is pending", () => {
    api.get.mockReturnValue(new Promise(() => {}));
    renderEditor();
    expectPageOwner();
    expect(screen.queryByRole("button", { name: /save as/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en.sync.mapping.backToList }));
    expect(screen.getByRole("heading", { name: "Mapping list" })).toBeInTheDocument();
  });

  it("retains one editor owner through load failure, retry and loaded editor", async () => {
    api.get.mockRejectedValueOnce(new Error("private backend detail")).mockResolvedValue(config);
    renderEditor();
    await screen.findByText(en.sync.mapping.loadConfigError);
    expectPageOwner();
    expect(screen.queryByText("private backend detail")).not.toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: en.sync.mapping.backToList })).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await screen.findByRole("textbox", { name: /configuration name/i });
    expectPageOwner();
  });

  it.each(["404", "empty"])("owns editor chrome for a missing configuration (%s)", async (kind) => {
    if (kind === "404") api.get.mockRejectedValue(new ApiError({ status: 404, message: "private missing detail" }));
    else api.get.mockResolvedValue(null);
    renderEditor();
    await screen.findByRole("alert");
    expectPageOwner();
    expect(screen.getByText(en.notFound.title)).toBeInTheDocument();
    expect(screen.queryByText(/returned an object instead of string/)).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /configuration name/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save as/i })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en.sync.mapping.backToList }));
    expect(screen.getByRole("heading", { name: "Mapping list" })).toBeInTheDocument();
  });

  it("shows immutable mapping identity as definitions, with a read-only field tree", async () => {
    api.get.mockResolvedValue({ ...configured, provider_id: PROVIDER_ID, is_latest: false });
    renderEditor("/inventory/sync/mappings/mapping-1/readonly?context=inventory#fields");
    await screen.findByRole("heading", { level: 1, name: "Inventory pull v1" });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expectPageOwner(false);
    const reference = (await screen.findByText("Inventory NetBox")).closest("dd")!;
    expect(within(reference).getByText(PROVIDER_ID)).toBeInTheDocument();
    expect(within(reference).getByRole("button", { name: /copy/i })).toBeInTheDocument();
    expect(within(reference).queryByRole("link")).not.toBeInTheDocument();
    expect(api.provider).toHaveBeenCalledWith(PROVIDER_ID);
    expect(screen.getByText(en.sync.mapping.targetLocalInventory, { selector: "dd" })).toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /configuration name/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save as/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /edit/i })).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: en.sync.mapping.backToList })).toHaveAttribute("href", "/inventory/sync/mappings?context=inventory#fields");
    fireEvent.click(screen.getByRole("treeitem", { name: /name/ }));
    expect(await screen.findByRole("tab", { name: en.sync.mapping.tabPreview })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: en.sync.mapping.addEntity })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("link", { name: en.sync.mapping.backToList }));
    expect(await screen.findByRole("heading", { name: "Mapping list" })).toBeInTheDocument();
    expect(api.update).not.toHaveBeenCalled();
  });

  it("uses read-only detail for an edit URL without update permission", async () => {
    api.get.mockResolvedValue({ ...config, provider_id: PROVIDER_ID });
    const { setPermissions } = renderEditor();
    await screen.findByText("Inventory NetBox");
    api.provider.mockRejectedValueOnce(new ApiError({ status: 403, message: "private source failure" }));
    setPermissions({ can: () => false, canAny: () => false, hasRole: () => false, roles: [], userId: null, scopeKey: "test:deny", isAdmin: false });
    await screen.findByRole("heading", { level: 1, name: "Inventory pull v1" });
    expect(await screen.findByText(en.inventory.sync.sourceDetail.readForbidden)).toBeInTheDocument();
    expect(screen.queryByText("private source failure")).not.toBeInTheDocument();
    expect(screen.queryByText("Inventory NetBox")).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /configuration name/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: en.sync.mapping.addEntity })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /edit/i })).not.toBeInTheDocument();
    expect(api.update).not.toHaveBeenCalled();
  });

  it("exposes configuration and field sections with one page heading", async () => {
    renderEditor();
    await screen.findByRole("heading", { level: 1, name: "Inventory pull v1" });
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.getByRole("heading", { level: 2, name: en.sync.mapping.stepConfig })).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 2, name: en.sync.mapping.stepFields })).toBeInTheDocument();
  });

  it("allows cancel on a clean editor and confirms discard on a dirty editor", async () => {
    renderEditor();
    const name = await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.change(name, { target: { value: "Changed mapping" } });
    fireEvent.click(screen.getByRole("button", { name: en.cancel }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Mapping list" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en.entityEditor.continueEditing }));
    expect(name).toHaveValue("Changed mapping");
    fireEvent.change(name, { target: { value: config.name } });
    fireEvent.click(screen.getByRole("button", { name: en.cancel }));
    expect(await screen.findByRole("heading", { name: "Mapping list" })).toBeInTheDocument();
    expect(api.update).not.toHaveBeenCalled();
  });

  it("disables invalid saves and submits the versioned payload once", async () => {
    renderEditor();
    const name = await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.change(name, { target: { value: " " } });
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    expect(api.update).not.toHaveBeenCalled();
    fireEvent.change(name, { target: { value: "Updated mapping" } });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    expect(api.update).toHaveBeenCalledWith(config.id, {
      name: "Updated mapping", direction: "pull", conflict_mode: "source_wins",
    }, expect.anything());
  });

  it("requires a provider on the create route", () => {
    renderEditor("/inventory/sync/mappings/new");
    expect(screen.getByRole("button", { name: en.save })).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: en.save }));
    expect(api.create).not.toHaveBeenCalled();
  });

  it("guards non-name changes on the create route", async () => {
    api.providers.mockResolvedValue({ items: [{ id: "provider-1", providerId: "netbox", name: "Provider", config: {}, enabled: true, secretFields: [] }], total: 1 });
    renderEditor("/inventory/sync/mappings/new");
    await waitFor(() => expect(screen.getByRole("combobox", { name: /provider/i })).toBeEnabled());
    fireEvent.click(screen.getByRole("combobox", { name: /direction/i }));
    fireEvent.click(screen.getByRole("option", { name: en.sync.mapping.directionPush }));
    fireEvent.click(screen.getByRole("button", { name: en.cancel }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    expect(api.create).not.toHaveBeenCalled();
  });

  it("keeps the pending save disabled and does not submit twice", async () => {
    const saved = { ...config, name: "Pending mapping", id: "mapping-2", version: 2 };
    api.get.mockResolvedValueOnce(config).mockResolvedValue(saved);
    let resolveSave!: (saved: MappingConfiguration) => void;
    api.update.mockReturnValue(new Promise<MappingConfiguration>(resolve => { resolveSave = resolve; }));
    renderEditor();
    const name = await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.change(name, { target: { value: "Pending mapping" } });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled());
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    expect(api.update).toHaveBeenCalledTimes(1);
    act(() => { resolveSave(saved); });
    expect(await screen.findByRole("heading", { level: 1, name: "Pending mapping v2" }, { timeout: 1000 })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as v3/i })).toBeEnabled();
    fireEvent.change(screen.getByRole("textbox", { name: /configuration name/i }), { target: { value: "Next edit" } });
    fireEvent.click(screen.getByRole("button", { name: en.cancel }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
  });

  it("locks every draft editing surface before a deferred save resolves and unlocks the saved version", async () => {
    const current = configured;
    const saved = { ...current, name: "Snapshot A", id: "mapping-2", version: 2 };
    api.get.mockResolvedValueOnce(current).mockResolvedValue(saved);
    let resolveSave!: (saved: MappingConfiguration) => void;
    api.update.mockReturnValue(new Promise<MappingConfiguration>(resolve => { resolveSave = resolve; }));
    renderEditor();
    const name = await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.click(screen.getByRole("treeitem", { name: /name/ }));
    const operator = screen.getByRole("combobox", { name: /operator.*forward/i });
    const field = screen.getByRole("textbox", { name: /field path/i });
    fireEvent.change(name, { target: { value: "Snapshot A" } });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    expect(name).toBeDisabled();
    expect(operator).toBeDisabled();
    expect(field).toBeDisabled();
    expect(screen.getByRole("combobox", { name: /direction/i })).toBeDisabled();
    expect(screen.queryByRole("button", { name: /add entity/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /add field/i })).not.toBeInTheDocument();
    fireEvent.change(name, { target: { value: "Discarded B" } });
    fireEvent.change(field, { target: { value: "discarded.field" } });
    fireEvent.click(operator);
    expect(name).toHaveValue("Snapshot A");
    expect(field).toHaveValue("name");
    expect(operator).toHaveAttribute("aria-expanded", "false");
    const settingsTab = screen.getByRole("tab", { name: en.sync.mapping.tabSettings });
    fireEvent.keyDown(settingsTab, { key: "Enter" });
    for (const control of screen.getAllByRole("switch")) expect(control).toBeDisabled();
    expect(api.update).toHaveBeenCalledWith(current.id, {
      name: "Snapshot A", direction: "pull", conflict_mode: "source_wins",
    }, expect.anything());
    act(() => { resolveSave(saved); });
    await screen.findByRole("heading", { name: "Snapshot A v2" });
    const savedName = screen.getByRole("textbox", { name: /configuration name/i });
    expect(savedName).toBeEnabled();
    for (const control of screen.getAllByRole("switch")) expect(control).toBeEnabled();
    expect(screen.getByRole("button", { name: /add entity/i })).toBeEnabled();
    expect(screen.getByRole("button", { name: /save as v3/i })).toBeEnabled();
    fireEvent.change(savedName, { target: { value: "Next edit" } });
    fireEvent.click(screen.getByRole("button", { name: en.cancel }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
  });

  it("unlocks after a rejected save without discarding the dirty draft or bypassing validation", async () => {
    let rejectSave!: (error: Error) => void;
    api.update.mockReturnValue(new Promise<MappingConfiguration>((_resolve, reject) => { rejectSave = reject; }));
    renderEditor();
    const name = await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.change(name, { target: { value: "Retained draft" } });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    expect(name).toBeDisabled();
    act(() => { rejectSave(new Error("Save rejected")); });
    await waitFor(() => expect(name).toBeEnabled());
    expect(name).toHaveValue("Retained draft");
    fireEvent.click(screen.getByRole("button", { name: en.cancel }));
    expect(await screen.findByRole("alertdialog")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: en.entityEditor.continueEditing }));
    fireEvent.change(name, { target: { value: " " } });
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled();
    expect(api.update).toHaveBeenCalledTimes(1);
  });

  it("fences an operator suggestion callback started before the pending save", async () => {
    const saved = { ...configured, id: "mapping-2", version: 2 };
    api.get.mockResolvedValueOnce(configured).mockResolvedValue(saved);
    let resolveSave!: (saved: MappingConfiguration) => void;
    let resolveSuggestion!: (result: { reverse_transform: { operator: "identity"; args: { field: string } } }) => void;
    api.update.mockReturnValue(new Promise<MappingConfiguration>(resolve => { resolveSave = resolve; }));
    api.suggest.mockReturnValue(new Promise(resolve => { resolveSuggestion = resolve; }));
    renderEditor();
    await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.click(screen.getByRole("treeitem", { name: /name/ }));
    fireEvent.click(screen.getByRole("button", { name: en.sync.mapping.suggestReverse }));
    await waitFor(() => expect(api.suggest).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    await act(async () => {
      resolveSuggestion({ reverse_transform: { operator: "identity", args: { field: "late.field" } } });
      await api.suggest.mock.results[0]?.value;
    });
    expect(screen.queryByRole("combobox", { name: /operator.*reverse/i })).not.toBeInTheDocument();
    expect(api.update).toHaveBeenCalledWith(configured.id, {
      name: configured.name, direction: "pull", conflict_mode: "source_wins",
    }, expect.anything());
    act(() => { resolveSave(saved); });
    await screen.findByRole("heading", { name: "Inventory pull v2" });
    expect(screen.queryByRole("button", { name: en.sync.mapping.clearReverse })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.sync.mapping.suggestReverse })).toBeEnabled();
    fireEvent.click(screen.getByRole("button", { name: en.cancel }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
  });

  it.each([false, true])("rejects a deferred reverse suggestion after same-identity discard (expression unmounted: %s)", async unmountExpression => {
    api.get.mockResolvedValue(configured);
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(<QueryClientProvider client={client}><AllPermissions>
      <MemoryRouter initialEntries={["/inventory/sync/mappings/mapping-1/edit?context=list", "/inventory/sync/mappings/mapping-1/edit?context=detail"]} initialIndex={1}>
        <Routes><Route path="/inventory/sync/mappings/:id/:mode" element={<SyncMappingEditor />} /></Routes>
      </MemoryRouter>
    </AllPermissions></QueryClientProvider>);
    let resolveSuggestion!: (result: { reverse_transform: { operator: "identity"; args: { field: string } } }) => void;
    const suggestion = new Promise(resolve => { resolveSuggestion = resolve; });
    api.suggest.mockReturnValueOnce(suggestion);
    const name = await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.click(screen.getByRole("treeitem", { name: /name/ }));
    fireEvent.click(screen.getByRole("button", { name: en.sync.mapping.suggestReverse }));
    await waitFor(() => expect(api.suggest).toHaveBeenCalledTimes(1));
    if (unmountExpression) fireEvent.keyDown(screen.getByRole("tab", { name: en.sync.mapping.tabSettings }), { key: "Enter" });
    fireEvent.change(name, { target: { value: "Discarded edit" } });
    fireEvent.click(screen.getByRole("button", { name: en.cancel }));
    await screen.findByRole("alertdialog");
    fireEvent.click(screen.getByRole("button", { name: en.entityEditor.discard }));
    expect(screen.getByRole("textbox", { name: /configuration name/i })).toHaveValue(configured.name);
    await act(async () => {
      resolveSuggestion({ reverse_transform: { operator: "identity", args: { field: "discarded.result" } } });
      await suggestion;
    });
    if (unmountExpression) fireEvent.keyDown(screen.getByRole("tab", { name: en.sync.mapping.tabExpression }), { key: "Enter" });
    expect(screen.queryByRole("button", { name: en.sync.mapping.clearReverse })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: en.sync.mapping.suggestReverse })).toBeEnabled());
    fireEvent.click(screen.getByRole("button", { name: en.cancel }));
    expect(screen.queryByRole("alertdialog")).not.toBeInTheDocument();
    api.suggest.mockResolvedValue({ reverse_transform: { operator: "identity", args: { field: "fresh.result" } } });
    fireEvent.click(screen.getByRole("button", { name: en.sync.mapping.suggestReverse }));
    await screen.findByRole("button", { name: en.sync.mapping.clearReverse });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    expect(api.update.mock.calls[0]?.[1]).toMatchObject({ name: configured.name, entity_mappings: [{
      field_mappings: [{ reverse_transform: { operator: "identity", args: { field: "fresh.result" } } }],
    }] });
  });

  it.each([["success", false], ["success", true], ["failure", false], ["failure", true]] as const)("rejects a stale authoring callback after save %s (expression unmounted: %s)", async (outcome, unmountExpression) => {
    const saved = { ...configured, name: "Saved A", id: "mapping-2", version: 2 };
    api.get.mockResolvedValueOnce(configured).mockResolvedValue(outcome === "success" ? saved : configured);
    let resolveSave!: (saved: MappingConfiguration) => void;
    let rejectSave!: (error: Error) => void;
    let resolveSuggestion!: (result: { reverse_transform: { operator: "identity"; args: { field: string } } }) => void;
    api.update.mockReturnValueOnce(new Promise<MappingConfiguration>((resolve, reject) => { resolveSave = resolve; rejectSave = reject; }));
    const suggestion = new Promise(resolve => { resolveSuggestion = resolve; });
    api.suggest.mockReturnValue(suggestion);
    renderEditor();
    const name = await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.click(screen.getByRole("treeitem", { name: /name/ }));
    fireEvent.click(screen.getByRole("button", { name: en.sync.mapping.suggestReverse }));
    await waitFor(() => expect(api.suggest).toHaveBeenCalledTimes(1));
    if (unmountExpression) {
      fireEvent.keyDown(screen.getByRole("tab", { name: en.sync.mapping.tabSettings }), { key: "Enter" });
      expect(screen.queryByRole("combobox", { name: /operator.*forward/i })).not.toBeInTheDocument();
    }
    fireEvent.change(name, { target: { value: "Saved A" } });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    if (outcome === "success") {
      act(() => { resolveSave(saved); });
      await screen.findByRole("heading", { name: "Saved A v2" });
    } else {
      act(() => { rejectSave(new Error("Save rejected")); });
    }
    await waitFor(() => expect(name).toBeEnabled());
    await act(async () => {
      resolveSuggestion({ reverse_transform: { operator: "identity", args: { field: "stale.field" } } });
      await suggestion;
    });
    expect(screen.getByRole("heading", { name: outcome === "success" ? "Saved A v2" : "Saved A v1" })).toBeInTheDocument();
    expect(screen.getByRole("textbox", { name: /configuration name/i })).toHaveValue("Saved A");
    fireEvent.keyDown(screen.getByRole("tab", { name: en.sync.mapping.tabExpression }), { key: "Enter" });
    expect(screen.queryByRole("button", { name: en.sync.mapping.clearReverse })).not.toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole("button", { name: en.sync.mapping.suggestReverse })).toBeEnabled());
    api.suggest.mockResolvedValue({ reverse_transform: { operator: "identity", args: { field: "current.field" } } });
    fireEvent.click(screen.getByRole("button", { name: en.sync.mapping.suggestReverse }));
    fireEvent.click(await screen.findByRole("button", { name: en.sync.mapping.clearReverse }));
    expect(screen.getByRole("textbox", { name: /configuration name/i })).toHaveValue("Saved A");
    const nextVersion = outcome === "success" ? 3 : 2;
    const next = { ...saved, id: "mapping-next", version: nextVersion };
    api.update.mockResolvedValue(next);
    api.get.mockResolvedValue(next);
    fireEvent.click(screen.getByRole("button", { name: new RegExp(`save as v${nextVersion}`, "i") }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(2));
    expect(api.update).toHaveBeenLastCalledWith(outcome === "success" ? saved.id : configured.id, {
      name: "Saved A", direction: "pull", conflict_mode: "source_wins", entity_mappings: configured.entity_mappings,
    }, expect.anything());
    await screen.findByRole("heading", { name: `Saved A v${nextVersion}` });
  });

  it("uses the same pending lock for creation and unlocks the created version", async () => {
    api.providers.mockResolvedValue({ items: [{ id: "provider-1", providerId: "netbox", name: "Provider", config: {}, enabled: true, secretFields: [] }], total: 1 });
    const saved = { ...config, name: "Created A" };
    api.get.mockResolvedValue(saved);
    let resolveSave!: (saved: MappingConfiguration) => void;
    api.create.mockReturnValue(new Promise<MappingConfiguration>(resolve => { resolveSave = resolve; }));
    renderEditor("/inventory/sync/mappings/new");
    const name = screen.getByRole("textbox", { name: /configuration name/i });
    await waitFor(() => expect(screen.getByRole("button", { name: en.save })).toBeEnabled());
    fireEvent.change(name, { target: { value: "Created A" } });
    fireEvent.click(screen.getByRole("button", { name: en.save }));
    await waitFor(() => expect(api.create).toHaveBeenCalledTimes(1));
    expect(name).toBeDisabled();
    expect(screen.getByRole("combobox", { name: /provider/i })).toBeDisabled();
    fireEvent.change(name, { target: { value: "Attempted B" } });
    expect(name).toHaveValue("Created A");
    expect(api.create).toHaveBeenCalledWith({ logical_id: expect.any(String), name: "Created A", provider_id: "provider-1",
      target: { kind: "local_inventory" }, direction: "pull", conflict_mode: "source_wins", absence_policy: "retain_and_report", entity_mappings: [] });
    act(() => { resolveSave(saved); });
    await screen.findByRole("heading", { name: "Created A v1" });
    expect(name).toBeEnabled();
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeEnabled();
  });

  it.each(["identity", "lookup", "trim"] as const)("locks the already-open %s argument/picker surface during saving", async operator => {
    const current: MappingConfiguration = { ...configured, entity_mappings: configured.entity_mappings.map(entity => ({
      ...entity, field_mappings: entity.field_mappings.map(field => ({ ...field,
        forward_transform: { operator, args: operator === "lookup" ? { key_field: "name", table: [] } : { field: "name" } },
      })),
    })) };
    const saved = { ...current, id: "mapping-2", version: 2 };
    api.get.mockResolvedValueOnce(current).mockResolvedValue(saved);
    let resolveSave!: (saved: MappingConfiguration) => void;
    api.update.mockReturnValue(new Promise<MappingConfiguration>(resolve => { resolveSave = resolve; }));
    renderEditor();
    await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.click(screen.getByRole("treeitem", { name: /name/ }));
    if (operator === "lookup") {
      fireEvent.click(screen.getByRole("button", { name: en.sync.mapping.args.pasteCsv }));
      expect(screen.getByPlaceholderText(/active,active/)).toBeEnabled();
    } else {
      fireEvent.click(screen.getByRole("combobox", { name: operator === "identity" ? /field path/i : /operator.*forward/i }));
      expect(screen.getByPlaceholderText(operator === "identity" ? en.sync.mapping.args.fieldSuggestions : en.sync.mapping.operatorPickerPlaceholder)).toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    if (operator === "lookup") {
      expect(screen.getByPlaceholderText(/active,active/)).toBeDisabled();
      expect(screen.getByRole("button", { name: en.sync.mapping.args.applyCSV })).toBeDisabled();
    } else {
      expect(screen.queryByPlaceholderText(operator === "identity" ? en.sync.mapping.args.fieldSuggestions : en.sync.mapping.operatorPickerPlaceholder)).not.toBeInTheDocument();
      expect(screen.getByRole("combobox", { name: operator === "identity" ? /field path/i : /operator.*forward/i })).toBeDisabled();
    }
    act(() => { resolveSave(saved); });
    await screen.findByRole("heading", { name: "Inventory pull v2" });
    if (operator === "lookup") {
      fireEvent.click(screen.getByRole("button", { name: en.sync.mapping.args.pasteCsv }));
      expect(screen.getByPlaceholderText(/active,active/)).toBeEnabled();
      expect(screen.getByRole("button", { name: en.sync.mapping.args.applyCSV })).toBeEnabled();
    } else {
      expect(screen.getByRole("combobox", { name: operator === "identity" ? /field path/i : /operator.*forward/i })).toBeEnabled();
    }
  });

  it("shows a superseded version as read-only even at its edit URL", async () => {
    const targetId = "01a0f419-0000-4000-8000-000000000002";
    api.get.mockResolvedValue({
      ...config, provider_id: PROVIDER_ID, target: { kind: "provider", provider_id: targetId }, is_latest: false, entity_mappings: [],
    });
    api.provider.mockImplementation((id: string) => Promise.resolve({
      id, name: id === targetId ? "Archive NetBox" : "Inventory NetBox",
    }));
    renderEditor("/inventory/sync/mappings/mapping-1/edit");
    await screen.findByRole("heading", { level: 1, name: "Inventory pull v1" });
    expect(await screen.findByText("Inventory NetBox")).toBeInTheDocument();
    const target = (await screen.findByText("Archive NetBox")).closest("dd")!;
    expect(within(target).getByText(targetId)).toBeInTheDocument();
    expect(within(target).getByRole("button", { name: /copy target/i })).toBeInTheDocument();
    expect(screen.getByText(en.sync.mapping.noEntitiesYet)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: en.sync.mapping.addEntity })).not.toBeInTheDocument();
    expect(screen.queryByRole("textbox", { name: /configuration name/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save as/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /edit/i })).not.toBeInTheDocument();
    expect(api.update).not.toHaveBeenCalled();
  });

  it("drops the editable view of a draft when its addressed version is retired", async () => {
    api.get.mockResolvedValue(configured);
    const { client } = renderEditor();
    fireEvent.change(await screen.findByRole("textbox", { name: /configuration name/i }), { target: { value: "Unsaved name" } });
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeEnabled();
    act(() => client.setQueryData(mappingConfigurationQueryKey(configured.id, "test:allow"), {
      ...configured, is_latest: true, status: "retired", retired_at: "2026-11-16T09:30:00Z",
    }));
    await screen.findByText("Version 1 is read-only.");
    expect(screen.getByRole("heading", { name: "Inventory pull v1", level: 1 })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /save as/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("link", { name: /edit/i })).not.toBeInTheDocument();
    expect(screen.queryByDisplayValue("Unsaved name")).not.toBeInTheDocument();
    expect(api.update).not.toHaveBeenCalled();
  });

  it("opens the version-conflict dialog from the API conflict payload", async () => {
    api.get.mockResolvedValue(configured);
    api.update.mockRejectedValue(new ApiError({
      status: 409,
      message: "Value already exists",
      details: { latest_version: 4, latest_id: "mapping-4", saved_by: "operator", saved_at: "2026-11-16T09:30:00Z" },
    }));
    renderEditor();
    await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await screen.findByRole("heading", { name: en.sync.mapping.conflictTitle });
    expect(screen.getByRole("button", { name: /view changes in v4/i })).toBeInTheDocument();
    expect(notify).not.toHaveBeenCalledWith("error", en.sync.mapping.saveFailed);
  });

  it("passes the loaded version to the save owner so untouched transforms stay exact", async () => {
    api.get.mockResolvedValue(configured);
    api.update.mockResolvedValue(configured);
    renderEditor();
    await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalled());
    expect(api.update.mock.calls[0]?.[2]).toBe(configured);
  });

  it("explains a transform precision block instead of a generic save failure", async () => {
    const blocked = new Error("precision");
    blocked.name = "MappingTransformPrecisionError";
    api.get.mockResolvedValue(configured);
    api.update.mockRejectedValue(blocked);
    renderEditor();
    await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("error", en.sync.mapping.transformPrecisionUnavailable));
    expect(notify).not.toHaveBeenCalledWith("error", en.sync.mapping.saveFailed);
  });

  it("reports a conflict without a version payload as a failed save instead of throwing", async () => {
    api.get.mockResolvedValue(configured);
    api.update.mockRejectedValue(new ApiError({ status: 409, message: "Value already exists" }));
    renderEditor();
    await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(notify).toHaveBeenCalledWith("error", en.sync.mapping.saveFailed));
    expect(screen.queryByRole("heading", { name: en.sync.mapping.conflictTitle })).not.toBeInTheDocument();
  });
});

function sourceCatalogueFixture(overrides: Record<string, unknown> = {}) {
  return {
    coverage: "complete",
    ruleApplied: false,
    resources: [{ entity: "dcim.devices", operations: ["read_page"], unmappedOperations: [], fields: [
      { name: "name", value: { kind: "scalar", scalar: "text" }, required: true, nullable: false, readOnly: false, unit: undefined, description: "" },
      { name: "status.value", value: { kind: "scalar", scalar: "text" }, required: false, nullable: true, readOnly: false, unit: undefined, description: "" },
      { name: "primary_ip4.address", value: { kind: "relation", target: "ipam.ip-addresses", cardinality: "one" }, required: false, nullable: true, readOnly: true, unit: undefined, description: "" },
      { name: "serial", value: { kind: "scalar", scalar: "text" }, required: false, nullable: true, readOnly: false, unit: undefined, description: "" },
    ] }],
    capabilities: [{ entity: "dcim.devices", operations: ["read_page"], fields: ["name", "status", "primary_ip4"] }],
    ...overrides,
  };
}

describe("SyncMappingEditor source catalogue consumer", () => {
  it("updates the create mapping hint from the current forward draft without gating Save", async () => {
    const target = "piping.inventory.site";
    const field = configured.entity_mappings[0]!.field_mappings[0]!;
    api.get.mockResolvedValue({
      ...config,
      entity_mappings: [{
        id: "site", source_entity: "dcim.sites", target_entity: target, enabled: true,
        field_mappings: [{
          ...field, source_field: "shipping_address", target_field: "physical_address",
          forward_transform: { operator: "literal", args: { value: "Address" } },
        }],
      }, {
        id: "disabled-other-site", source_entity: "other.sites", target_entity: target, enabled: false,
        field_mappings: [{ ...field, id: "other-field", target_field: "shipping_address" }],
      }],
    });
    api.nativeResource.mockResolvedValue({
      resources: [{
        sourceEntity: "dcim.sites", targetEntity: target,
        fields: [
          { name: "physical_address", fieldType: "text", required: true },
          { name: "shipping_address", fieldType: "text", required: true },
          { name: "tags", fieldType: "textarray", required: false },
          { name: "region", fieldType: "uuid", required: false },
        ],
      }],
    });
    const source = sourceCatalogueFixture();
    api.sourceCatalogue.mockResolvedValue({
      ...source,
      resources: [{ ...source.resources[0], entity: "dcim.sites" }],
      capabilities: [{ entity: "dcim.sites", operations: ["read_page"], fields: ["name"] }],
    });
    renderEditor();
    const name = await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.change(name, { target: { value: "Site rule draft" } });
    const hint = `Cannot create a new object of type ${target} until these fields are mapped: shipping_address.`;
    expect(await screen.findByText(hint)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeEnabled();

    const direction = screen.getByRole("combobox", { name: en.sync.mapping.directionLabel });
    fireEvent.click(direction);
    fireEvent.click(screen.getByRole("option", { name: en.sync.mapping.directionPush }));
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    fireEvent.click(direction);
    fireEvent.click(screen.getByRole("option", { name: en.sync.mapping.directionBidirectional }));
    expect(await screen.findByText(hint)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("treeitem", { name: "dcim.sites" }));
    fireEvent.change(screen.getByLabelText(/source field/i), {
      target: { value: "name" },
    });
    fireEvent.change(screen.getByLabelText(/target field/i), {
      target: { value: "shipping_address" },
    });
    const addField = screen.getAllByRole("button", { name: en.sync.mapping.addField })
      .find((button) => button.textContent?.includes(en.sync.mapping.addField))!;
    await waitFor(() => expect(addField).toBeEnabled());
    fireEvent.click(addField);
    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeEnabled();
    expect(api.update).not.toHaveBeenCalled();
  });

  it("does not count a disabled field or retain the create mapping hint after a denied refresh", async () => {
    const entity = configured.entity_mappings[0]!;
    api.get.mockResolvedValue({
      ...configured, entity_mappings: [{
        ...entity, field_mappings: [{ ...entity.field_mappings[0]!, enabled: false }],
      }],
    });
    const { client } = renderEditor();
    fireEvent.change(await screen.findByRole("textbox", { name: /configuration name/i }), {
      target: { value: "Rule with unknown requirements" },
    });
    expect(await screen.findByText(
      "Cannot create a new object of type Devices until these fields are mapped: name.",
    )).toBeInTheDocument();
    api.nativeResource.mockRejectedValue(new ApiError({ status: 403, message: "forbidden" }));
    await client.refetchQueries({ queryKey: ["sync", "local-inventory-resources"] });
    expect(await screen.findByText(
      "Could not check which fields are required to create a new object of type Devices.",
    )).toBeInTheDocument();
    expect(screen.queryByText(/Cannot create a new object/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
  });

  it("hides cached native fields and models when only object read remains", async () => {
    api.get.mockResolvedValue({
      ...configured, entity_mappings: [{ ...configured.entity_mappings[0]!, field_mappings: [] }],
    });
    const principal: CurrentUser = {
      id: "editor", username: "editor", email: "editor@example.test", roles: ["inventory-editor"],
      capabilities: [
        { action: "READ", resourceType: "INVENTORY" },
        { action: "UPDATE", resourceType: "INVENTORY" },
      ],
    };
    const collectionRead = { action: "READ", resourceType: "INVENTORY" } as const;
    const canReadCollection = buildPermissions({
      ...principal, uiCapabilities: [collectionRead],
    });
    const canReadObject = buildPermissions({
      ...principal, uiCapabilities: [],
    });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: 30_000 } } });
    const { setPermissions } = renderEditor(undefined, canReadCollection, client);
    const name = await screen.findByRole("textbox", { name: /configuration name/i });
    fireEvent.change(name, { target: { value: "Unsaved rule" } });
    const hint = /Cannot create a new object of type Devices.*name/;
    expect(await screen.findByText(hint)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: en.sync.mapping.addEntity }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByRole("combobox", { name: /target entity/i })).toBeEnabled();
    setPermissions(canReadObject);

    expect(screen.queryByText(hint)).not.toBeInTheDocument();
    expect(screen.getByText(/Could not check which fields are required/)).toBeInTheDocument();
    expect(within(dialog).getByText(en.sync.mapping.catalogLoadFailed)).toBeInTheDocument();
    expect(within(dialog).queryByRole("combobox", { name: /target entity/i })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: en.add })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: en.cancel }));
    expect(name).toHaveValue("Unsaved rule");
    expect(await screen.findByRole("button", { name: /save as v2/i })).toBeEnabled();
  });

  it("proposes source fields from the provider catalogue and target fields from the native one", async () => {
    api.get.mockResolvedValue(configured);
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: "dcim.devices" }));
    const source = document.getElementById("sync-mapping-source-field-suggestions");
    const target = document.getElementById("sync-mapping-target-field-suggestions");
    await waitFor(() => {
      // Only granted roots are proposed; the declared-but-ungranted field is not.
      expect(Array.from(source?.querySelectorAll("option") ?? []).map(option => option.value))
        .toEqual(["name", "status.value", "primary_ip4.address"]);
    });
    expect(Array.from(target?.querySelectorAll("option") ?? []).map(option => option.value))
      .toEqual(["name", "status"]);
    // The declared source field facts are shown as text, not as a colour or a guess.
    fireEvent.change(document.getElementById("sync-mapping-source-field") as HTMLInputElement, {
      target: { value: "primary_ip4.address" },
    });
    expect(
      screen.getByText(
        /relation → ipam\.ip-addresses \(one\) · nullable · read-only/,
      ),
    ).toBeInTheDocument();
  });

  it("never derives the target path from the source path", async () => {
    api.get.mockResolvedValue(configured);
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: "dcim.devices" }));
    const source = document.getElementById("sync-mapping-source-field") as HTMLInputElement;
    const target = document.getElementById("sync-mapping-target-field") as HTMLInputElement;
    fireEvent.change(source, { target: { value: "primary_ip4.address" } });
    expect(target).toHaveValue("");
    const addField = screen
      .getAllByRole("button", { name: en.sync.mapping.addField })
      .find((button) => button.textContent?.includes(en.sync.mapping.addField))!;
    expect(addField).toBeDisabled();
    fireEvent.change(target, { target: { value: "primary_ip4_address" } });
    await waitFor(() => expect(addField).toBeEnabled());
  });


  it("resolves target fields from the saved target model, not from the source entity", async () => {
    // dcim.cables is not in the native catalogue; its target model is devices.
    const mapping: MappingConfiguration = { ...config, entity_mappings: [{
      id: "entity-cables", source_entity: "dcim.cables", target_entity: "Devices", enabled: true, field_mappings: [],
    }] };
    api.get.mockResolvedValue(mapping);
    api.nativeResource.mockResolvedValue({ resources: [
      { sourceEntity: "dcim.cables", targetEntity: "cables",
        fields: [{ name: "label", fieldType: "string", required: true }] },
      { sourceEntity: "dcim.devices", targetEntity: "Devices",
        fields: [{ name: "name", fieldType: "string", required: true }, { name: "status", fieldType: "string", required: false }] },
    ] });
    api.sourceCatalogue.mockResolvedValue({
      coverage: "complete", ruleApplied: false,
      resources: [{ entity: "dcim.cables", operations: ["read_page"], unmappedOperations: [], fields: [
        { name: "label", value: { kind: "scalar", scalar: "text" }, required: true, nullable: false, readOnly: false, unit: undefined, description: "" },
      ] }],
      capabilities: [{ entity: "dcim.cables", operations: ["read_page"], fields: ["label"] }],
    });

    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: "dcim.cables" }));
    const target = document.getElementById("sync-mapping-target-field-suggestions");
    await waitFor(() => {
      expect(Array.from(target?.querySelectorAll("option") ?? []).map(option => option.value))
        .toEqual(["name", "status"]);
    });
    const source = document.getElementById("sync-mapping-source-field-suggestions");
    expect(Array.from(source?.querySelectorAll("option") ?? []).map(option => option.value))
      .toEqual(["label"]);
  });

  it("states unknown target metadata instead of falling back to the source catalogue", async () => {
    const mapping: MappingConfiguration = { ...config, entity_mappings: [{
      id: "entity-unknown", source_entity: "dcim.devices", target_entity: "not_a_native_model", enabled: true, field_mappings: [],
    }] };
    api.get.mockResolvedValue(mapping);

    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: "dcim.devices" }));
    expect(await screen.findByText(en.sync.mapping.targetMetadataUnknown)).toBeInTheDocument();
    const target = document.getElementById("sync-mapping-target-field-suggestions");
    expect(Array.from(target?.querySelectorAll("option") ?? [])).toHaveLength(0);
  });

  it("refuses a declared field that the effective capability does not grant", async () => {
    api.get.mockResolvedValue(configured);
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: "dcim.devices" }));

    // "serial" is declared in metadata but not in the granted roots.
    fireEvent.change(document.getElementById("sync-mapping-source-field") as HTMLInputElement, {
      target: { value: "serial" },
    });
    fireEvent.change(document.getElementById("sync-mapping-target-field") as HTMLInputElement, {
      target: { value: "serial" },
    });
    expect(
      await screen.findByText(en.sync.mapping.sourceFieldNotPermitted.replace("{{field}}", "serial")),
    ).toBeInTheDocument();
    const addField = screen
      .getAllByRole("button", { name: en.sync.mapping.addField })
      .find((button) => button.textContent?.includes(en.sync.mapping.addField))!;
    expect(addField).toBeDisabled();
  });

  it("authorises a nested path whose root the capability grants", async () => {
    api.get.mockResolvedValue(configured);
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: "dcim.devices" }));

    fireEvent.change(document.getElementById("sync-mapping-source-field") as HTMLInputElement, {
      target: { value: "primary_ip4.address" },
    });
    fireEvent.change(document.getElementById("sync-mapping-target-field") as HTMLInputElement, {
      target: { value: "primary_ip4_address" },
    });
    const addField = screen
      .getAllByRole("button", { name: en.sync.mapping.addField })
      .find((button) => button.textContent?.includes(en.sync.mapping.addField))!;
    await waitFor(() => expect(addField).toBeEnabled());
    expect(screen.queryByText(en.sync.mapping.sourceFieldNotPermitted.replace("{{field}}", "primary_ip4")))
      .not.toBeInTheDocument();
  });

  it("does not treat a failed capability read as permission to author", async () => {
    api.get.mockResolvedValue(configured);
    api.sourceCatalogue.mockRejectedValue(new ApiError({ status: 403, message: "forbidden" }));
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: "dcim.devices" }));

    expect(await screen.findByText(en.sync.mapping.sourceCapabilityUnavailable)).toBeInTheDocument();
    fireEvent.change(document.getElementById("sync-mapping-source-field") as HTMLInputElement, {
      target: { value: "name" },
    });
    fireEvent.change(document.getElementById("sync-mapping-target-field") as HTMLInputElement, {
      target: { value: "name" },
    });
    const addField = screen
      .getAllByRole("button", { name: en.sync.mapping.addField })
      .find((button) => button.textContent?.includes(en.sync.mapping.addField))!;
    expect(addField).toBeDisabled();
  });

  it("shows the observed count and explains version pinning when editing", async () => {
    api.get.mockResolvedValue({ ...configured, in_flight_job_count: 1 });
    renderEditor();
    expect(await screen.findByText("Queued or running sync jobs on v1: 1.")).toBeInTheDocument();
    expect(screen.getByText(en.sync.mapping.inFlightSaveHint.replace("{{version}}", "1"))).toBeInTheDocument();
  });

  it("does not promise a save in a read-only in-flight banner", async () => {
    api.get.mockResolvedValue({ ...configured, in_flight_job_count: 2 });
    renderEditor("/inventory/sync/mappings/mapping-1/readonly");
    expect(await screen.findByText("Queued or running sync jobs on v1: 2."))
      .toBeInTheDocument();
    expect(screen.queryByText(en.sync.mapping.inFlightSaveHint.replace("{{version}}", "1"))).not.toBeInTheDocument();
  });
});

describe("SyncMappingEditor list origin", () => {
  it("returns to the scoped rules list that opened the editor, keeping filters and hash", async () => {
    renderEditor(
      `/inventory/sync/mappings/mapping-1/readonly?provider=${PROVIDER_ID}&ruleSearch=inv&ruleDirection=pull#fields`,
    );
    await screen.findByRole("heading", { level: 1, name: "Inventory pull v1" });

    const back = screen.getByRole("link", { name: en.sync.mapping.backToList });
    expect(back).toHaveAttribute(
      "href",
      `/inventory/sync/${PROVIDER_ID}/mappings?ruleSearch=inv&ruleDirection=pull#fields`,
    );
    expect(screen.getByRole("link", { name: /^edit$/i })).toHaveAttribute(
      "href",
      `/inventory/sync/mappings/mapping-1/edit?provider=${PROVIDER_ID}&ruleSearch=inv&ruleDirection=pull#fields`,
    );
    fireEvent.click(back);
    expect(screen.getByRole("heading", { name: "Mapping list" })).toBeInTheDocument();
  });

  it("does not build a list path from a provider value that is not a sync id", async () => {
    renderEditor("/inventory/sync/mappings/mapping-1/readonly?provider=..%2F..%2Fevil&context=list");
    await screen.findByRole("heading", { level: 1, name: "Inventory pull v1" });

    const back = screen.getByRole("link", { name: en.sync.mapping.backToList });
    expect(back).toHaveAttribute("href", "/inventory/sync/mappings?provider=..%2F..%2Fevil&context=list");
    expect(back.getAttribute("href")).not.toContain("/inventory/sync/../");
  });

  it("keeps the originating list query when a new version is saved", async () => {
    renderEditor(`/inventory/sync/mappings/mapping-1/edit?provider=${PROVIDER_ID}&ruleSearch=inv`);
    await screen.findByRole("textbox", { name: /configuration name/i });

    fireEvent.click(screen.getByRole("button", { name: /save as v2/i }));

    await waitFor(() =>
      expect(screen.getByLabelText("Current URL")).toHaveTextContent(
        `/inventory/sync/mappings/mapping-2/edit?provider=${PROVIDER_ID}&ruleSearch=inv`,
      ),
    );
  });

  it("carries the source scope from the scoped create route into the saved version", async () => {
    const created = { ...config, id: "mapping-2", version: 1, name: "Created from source" };
    api.create.mockResolvedValue(created);
    renderEditor(`/inventory/sync/${PROVIDER_ID}/mappings/new`);

    fireEvent.change(screen.getByRole("textbox", { name: /configuration name/i }), {
      target: { value: "Created from source" },
    });
    fireEvent.click(screen.getByRole("button", { name: en.save }));

    await waitFor(() =>
      expect(screen.getByLabelText("Current URL")).toHaveTextContent(
        `/inventory/sync/mappings/mapping-2/edit?provider=${PROVIDER_ID}`,
      ),
    );
  });

  it("links the in-flight banner to the exact run of the displayed version, keeping origin context", async () => {
    api.get.mockResolvedValue({
      ...config,
      provider_id: PROVIDER_ID,
      in_flight_job_count: 2,
      in_flight_job_id: RUN_ID,
    });
    renderEditor(`/inventory/sync/mappings/mapping-1/readonly?provider=${PROVIDER_ID}&ruleSearch=inv`);
    await screen.findByText("Queued or running sync jobs on v1: 2.");

    const run = screen.getByRole("link", { name: "View run" });
    expect(run).toHaveAttribute(
      "href",
      `/inventory/sync/${PROVIDER_ID}/runs/${RUN_ID}?ruleSearch=inv`,
    );
    expect(run.getAttribute("href")).not.toContain("/jobs");
  });

  it("links an archived version to its own run, not to the newest version", async () => {
    api.get.mockResolvedValue({
      ...config,
      version: 1,
      is_latest: false,
      provider_id: PROVIDER_ID,
      in_flight_job_count: 1,
      in_flight_job_id: OLD_RUN_ID,
    });
    renderEditor(`/inventory/sync/mappings/mapping-1/readonly?provider=${PROVIDER_ID}`);
    await screen.findByText("Queued or running sync jobs on v1: 1.");

    const run = screen.getByRole("link", { name: "View run" });
    expect(run.getAttribute("href")).toContain(`/runs/${OLD_RUN_ID}`);
  });

  it("keeps the in-flight count without a link when the run id is missing or unusable", async () => {
    api.get.mockResolvedValue({
      ...config,
      provider_id: PROVIDER_ID,
      in_flight_job_count: 2,
      in_flight_job_id: "job-1",
    });
    renderEditor(`/inventory/sync/mappings/mapping-1/readonly?provider=${PROVIDER_ID}`);
    await screen.findByText("Queued or running sync jobs on v1: 2.");

    expect(screen.queryByRole("link", { name: "View run" })).not.toBeInTheDocument();
    expect(screen.queryByText(/no runs/i)).not.toBeInTheDocument();
  });
});

describe("SyncMappingEditor provider-scoped catalogue", () => {
  it("drops the previous provider's catalogue when the provider changes", async () => {
    api.providers.mockResolvedValue({ items: [
      { id: "provider-a", providerId: "netbox", name: "Provider A", config: {}, enabled: true, secretFields: [] },
      { id: "provider-b", providerId: "custom", name: "Provider B", config: {}, enabled: true, secretFields: [] },
    ], total: 2 });
    api.sourceCatalogue.mockImplementation((providerId: string) => Promise.resolve(
      providerId === "provider-a"
        ? { coverage: "complete", ruleApplied: false,
            resources: [{ entity: "dcim.cables", operations: ["read_page"], unmappedOperations: [], fields: [] }],
            capabilities: [{ entity: "dcim.cables", operations: ["read_page"], fields: [] }] }
        : { coverage: "unknown", ruleApplied: false, resources: [], capabilities: [] }));
    renderEditor("/inventory/sync/mappings/new");

    const providerSelect = screen.getByRole("combobox", { name: /provider/i });
    await waitFor(() => expect(providerSelect).toBeEnabled());
    fireEvent.click(providerSelect);
    fireEvent.click(await screen.findByRole("option", { name: /Provider A/ }));
    fireEvent.click(screen.getAllByRole("button", { name: en.sync.mapping.addEntity })[0]!);
    expect(await screen.findByText("dcim.cables")).toBeInTheDocument();
    fireEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: en.cancel }));

    fireEvent.click(providerSelect);
    fireEvent.click(await screen.findByRole("option", { name: /Provider B/ }));
    fireEvent.click(screen.getAllByRole("button", { name: en.sync.mapping.addEntity })[0]!);
    expect(
      await screen.findByText(
        en.sync.mapping.sourceCatalogueEmpty.replace("{{coverage}}", "unknown"),
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("dcim.cables")).not.toBeInTheDocument();
    await waitFor(() => expect(api.sourceCatalogue).toHaveBeenCalledWith("provider-b", "pull"));
  });
});

describe("SyncMappingEditor literal save gating", () => {
  const typeInto = (input: HTMLElement, text: string) => {
    // Feed the input the way a real edit arrives: one prefix at a time.
    for (let index = 1; index <= text.length; index += 1) {
      fireEvent.change(input, { target: { value: text.slice(0, index) } });
    }
  };

  it("keeps Save disabled for inexact typed number, then sends a corrected number once", async () => {
    const twoFields: MappingConfiguration = { ...configured, entity_mappings: [{
      ...configured.entity_mappings[0]!,
      field_mappings: [
        configured.entity_mappings[0]!.field_mappings[0]!,
        { id: "field-2", source_field: "status", target_field: "status", enabled: true,
          forward_transform: { operator: "trim", args: { field: "status" } }, reverse_transform: null },
      ],
    }] };
    api.get.mockResolvedValue(twoFields);
    api.update.mockResolvedValue({ ...twoFields, version: 2 });
    renderEditor();
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    fireEvent.click(screen.getByRole("combobox", { name: /forward transform/i }));
    fireEvent.click(await screen.findByRole("option", { name: /^literal/ }));
    const value = screen.getByRole("textbox", { name: /value/i });
    typeInto(value, "43");
    fireEvent.click(screen.getByRole("combobox", { name: /type/i }));
    fireEvent.click(screen.getByRole("option", { name: "number" }));
    typeInto(value, "9007199254740991.1");

    expect(screen.getByText(en.sync.mapping.args.numberExactRequired)).toBeInTheDocument();
    const save = screen.getByRole("button", { name: /save as v2/i });
    expect(save).toBeDisabled();
    fireEvent.click(save);
    expect(api.update).not.toHaveBeenCalled();

    // Switching fields preserves the visible invalid draft, not a stale number.
    fireEvent.click(screen.getByRole("treeitem", { name: /status/ }));
    fireEvent.click(screen.getByRole("treeitem", { name: /name/ }));
    expect(screen.getByRole("textbox", { name: /value/i })).toHaveValue("9007199254740991.1");
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeDisabled();
    expect(api.update).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole("textbox", { name: /value/i }), { target: { value: "43" } });
    const corrected = screen.getByRole("button", { name: /save as v2/i });
    expect(corrected).toBeEnabled();
    fireEvent.click(corrected);
    await waitFor(() => expect(api.update).toHaveBeenCalledTimes(1));
    const patch = api.update.mock.calls[0]?.[1];
    const transform = patch.entity_mappings[0].field_mappings[0].forward_transform;
    expect(transform).toEqual({ operator: "literal", args: { value: 43, value_type: "number" } });
    expect(typeof transform.args.value).toBe("number");
  });

  it("starts another saved mapping without the previous invalid draft or error", async () => {
    const other: MappingConfiguration = { ...configured, id: "mapping-2", logical_id: "mapping-2", version: 1 };
    api.get.mockImplementation((id: string) => Promise.resolve(id.startsWith("mapping-2") ? other : configured));
    api.update.mockResolvedValue({ ...other, version: 2 });
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const view = (path: string) => (
      <QueryClientProvider client={client}>
        <AllPermissions>
          <MemoryRouter key={path} initialEntries={["/inventory/sync/mappings", path]} initialIndex={1}>
            <Routes>
              <Route path="/inventory/sync/mappings" element={<h1>Mapping list</h1>} />
              <Route path="/inventory/sync/mappings/:id/:mode" element={<SyncMappingEditor />} />
            </Routes>
          </MemoryRouter>
        </AllPermissions>
      </QueryClientProvider>
    );
    const utils = render(view("/inventory/sync/mappings/mapping-1/edit"));
    fireEvent.click(await screen.findByRole("treeitem", { name: /name/ }));
    fireEvent.click(screen.getByRole("combobox", { name: /forward transform/i }));
    fireEvent.click(await screen.findByRole("option", { name: /^literal/ }));
    typeInto(screen.getByRole("textbox", { name: /value/i }), "abc");
    fireEvent.click(screen.getByRole("combobox", { name: /type/i }));
    fireEvent.click(screen.getByRole("option", { name: "number" }));
    expect(screen.getByText(en.sync.mapping.args.numberExactRequired)).toBeInTheDocument();

    utils.rerender(view("/inventory/sync/mappings/mapping-2/edit"));
    await screen.findByRole("treeitem", { name: /name/ });
    expect(screen.queryByText(en.sync.mapping.args.numberExactRequired)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: /save as v2/i })).toBeEnabled();
  });
});
