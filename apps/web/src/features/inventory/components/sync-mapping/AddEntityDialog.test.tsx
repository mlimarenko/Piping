import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { beforeEach, describe, expect, it, vi } from "vitest";

import "@/shared/i18n";
import { changeAppLanguage } from "@/shared/i18n";
import en from "@/shared/i18n/locales/en";
import ru from "@/shared/i18n/locales/ru";
import { ApiError } from "@/shared/api/client";
import type { EntityMapping, MappingTarget } from "@/shared/api/types";
import { AllPermissions } from "@/test/permissions";

import AddEntityDialog from "./AddEntityDialog";

const mappingApiMocks = vi.hoisted(() => ({
  listLocalInventoryResources: vi.fn(),
  getSourceCatalogue: vi.fn(),
}));
vi.mock("@/features/inventory/sync-mapping-api", async (importOriginal) => {
  const actual = await importOriginal<Record<string, unknown>>();
  return {
    ...actual,
    listLocalInventoryResources: mappingApiMocks.listLocalInventoryResources,
    getSourceCatalogue: mappingApiMocks.getSourceCatalogue,
  };
});

const LOCAL_TARGET: MappingTarget = { kind: "local_inventory" };
const retrySource = `${en.retry}: ${en.sync.mapping.sourceEntityLabel}`;
const PROVIDER_TARGET: MappingTarget = {
  kind: "provider",
  provider_id: "11111111-1111-4111-8111-111111111111",
};

const textField = (name: string) => ({
  name,
  value: { kind: "scalar", scalar: "text" },
  required: true,
  nullable: false,
  readOnly: false,
  description: "",
});

/** A provider that declares one entity the native catalogue also knows and one it does not. */
function sourceCatalogue(overrides: Record<string, unknown> = {}) {
  return {
    coverage: "complete",
    resources: [
      {
        entity: "dcim.devices",
        operations: ["read_page", "read_one", "create"],
        unmappedOperations: [],
        fields: [textField("name"), textField("status.value")],
      },
      {
        entity: "dcim.cables",
        operations: ["read_page"],
        unmappedOperations: ["trace"],
        fields: [textField("label")],
      },
      {
        // The adapter declares a page read, but the server granted nothing:
        // the effective capability must win over the declaration.
        entity: "ipam.vlan-groups",
        operations: ["read_page"],
        unmappedOperations: [],
        fields: [],
      },
    ],
    capabilities: [
      { entity: "dcim.devices", operations: ["read_page", "read_one"], fields: ["name", "status.value"] },
      { entity: "dcim.cables", operations: ["read_page"], fields: ["label"] },
      { entity: "ipam.vlan-groups", operations: [], fields: [] },
    ],
    ruleApplied: false,
    ...overrides,
  };
}

function renderDialog(
  target: MappingTarget,
  onAdded: (em: EntityMapping) => boolean,
  providerId = "provider-1",
  direction: "pull" | "push" | "bidirectional" = "pull",
): QueryClient {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={client}>
      <AllPermissions>
        <AddEntityDialog
          open
          onOpenChange={() => {}}
          providerId={providerId}
          target={target}
          direction={direction}
          onAdded={onAdded}
        />
      </AllPermissions>
    </QueryClientProvider>,
  );
  return client;
}

beforeEach(async () => {
  vi.clearAllMocks();
  await changeAppLanguage("en");
  mappingApiMocks.getSourceCatalogue.mockResolvedValue(sourceCatalogue());
  mappingApiMocks.listLocalInventoryResources.mockResolvedValue({
    resources: [
      { sourceEntity: "dcim.devices", targetEntity: "devices", fields: [] },
      { sourceEntity: "dcim.sites", targetEntity: "sites", fields: [] },
    ],
    providerEnabled: true,
  });
});

describe("AddEntityDialog source catalogue", () => {
  it("offers the provider's source entities and only the native models as targets", async () => {
    const onAdded = vi.fn(() => true);
    renderDialog(LOCAL_TARGET, onAdded);

    // A source entity the native catalogue does not know is still offered.
    expect(await screen.findByText("dcim.cables")).toBeInTheDocument();
    expect(screen.getByText("dcim.devices")).toBeInTheDocument();
    // A native-only entry is never presented as a source entity.
    expect(screen.queryByText("dcim.sites")).not.toBeInTheDocument();

    // No native hint for dcim.cables, so the model stays unset and Add is blocked.
    fireEvent.click(screen.getByRole("radio", { name: /dcim\.cables/ }));
    expect(screen.getByRole("button", { name: en.add })).toBeDisabled();
    expect(screen.getByText(en.sync.mapping.targetModelHelp)).toBeInTheDocument();

    // The explicit model list is the native one.
    fireEvent.click(screen.getByRole("combobox", { name: /target entity/i }));
    const options = screen
      .getAllByRole("option", { name: /^(devices|sites)$/ })
      .map((option) => option.textContent);
    expect(options).toEqual(["devices", "sites"]);
    fireEvent.click(screen.getByRole("option", { name: "devices" }));
    fireEvent.click(screen.getByRole("button", { name: en.add }));

    expect(onAdded).toHaveBeenCalledWith(
      expect.objectContaining({ source_entity: "dcim.cables", target_entity: "devices" }),
    );
  });

  it("fills the native model only where the native catalogue declares the pair", async () => {
    const onAdded = vi.fn(() => true);
    renderDialog(LOCAL_TARGET, onAdded);

    fireEvent.click(await screen.findByRole("radio", { name: /dcim\.devices/ }));
    expect(screen.getByRole("combobox", { name: /target entity/i })).toHaveTextContent("devices");
    fireEvent.click(screen.getByRole("button", { name: en.add }));
    expect(onAdded).toHaveBeenCalledWith(
      expect.objectContaining({ source_entity: "dcim.devices", target_entity: "devices" }),
    );
  });

  it("keeps the hand-picked model and names the selection while a filter hides its row", async () => {
    const onAdded = vi.fn(() => true);
    renderDialog(LOCAL_TARGET, onAdded);

    fireEvent.click(await screen.findByRole("radio", { name: /dcim\.cables/ }));
    fireEvent.click(screen.getByRole("combobox", { name: /target entity/i }));
    fireEvent.click(screen.getByRole("option", { name: "devices" }));
    expect(screen.getByRole("button", { name: en.add })).toBeEnabled();

    fireEvent.change(
      screen.getByRole("textbox", { name: en.sync.mapping.searchEntityPlaceholder }),
      { target: { value: "dcim.dev" } },
    );
    // The row is filtered out, but the chosen source entity stays named and Add
    // keeps its subject instead of becoming available without one.
    expect(screen.queryByRole("radio", { name: /dcim\.cables/ })).not.toBeInTheDocument();
    expect(screen.getByText(en.sync.mapping.selectedSourceEntity)).toBeInTheDocument();
    expect(screen.getByText("dcim.cables")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.add })).toBeEnabled();

    fireEvent.click(screen.getByRole("button", { name: en.sync.mapping.clearEntitySearch }));
    // Clicking the already chosen entity again must not reset the manual model.
    const selected = screen.getByRole("radio", { name: /dcim\.cables/ });
    expect(selected).toBeChecked();
    fireEvent.click(selected);
    expect(screen.getByRole("combobox", { name: /target entity/i })).toHaveTextContent("devices");
    fireEvent.click(screen.getByRole("button", { name: en.add }));
    expect(onAdded).toHaveBeenCalledWith(
      expect.objectContaining({ source_entity: "dcim.cables", target_entity: "devices" }),
    );
  });

  it("never lets a declared operation outvote the effective capability", async () => {
    renderDialog(LOCAL_TARGET, vi.fn());

    const unsupported = await screen.findByRole("radio", { name: /ipam\.vlan-groups/ });
    expect(unsupported).toBeDisabled();
    expect(screen.getByText(en.sync.mapping.sourceEntityNoRead)).toBeInTheDocument();
  });

  it("shows the effective operations and the translated coverage of the selected resource", async () => {
    mappingApiMocks.getSourceCatalogue.mockResolvedValue(sourceCatalogue({ coverage: "partial" }));
    await changeAppLanguage("ru");
    renderDialog(LOCAL_TARGET, vi.fn());

    fireEvent.click(await screen.findByRole("radio", { name: /dcim\.cables/ }));
    expect(
      screen.getByText(
        ru.sync.mapping.sourceEffectiveOperations.replace("{{operations}}", "чтение страницы"),
      ),
    ).toBeInTheDocument();
    // The coverage value comes from the shared inventory vocabulary, not a raw
    // catalogue token such as the English "partial".
    expect(
      screen.getByText(
        ru.sync.mapping.sourceCoverage.replace(
          "{{coverage}}",
          ru.inventory.sync.sourceCoverage.partial,
        ),
        { exact: false },
      ),
    ).toBeInTheDocument();
    // An adapter-only token is surfaced as evidence, never as a granted verb.
    expect(
      screen.getByText(
        ru.sync.mapping.sourceUnmappedOperations.replace("{{operations}}", "trace"),
      ),
    ).toBeInTheDocument();
  });

  it("reports a forbidden catalogue without falling back to the native one", async () => {
    mappingApiMocks.getSourceCatalogue.mockRejectedValue(
      new ApiError({ status: 403, message: "forbidden" }),
    );
    renderDialog(LOCAL_TARGET, vi.fn());

    expect(await screen.findByText(en.sync.mapping.sourceCatalogueForbidden)).toBeInTheDocument();
    expect(screen.queryByText("dcim.sites")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: retrySource })).toBeEnabled();
  });

  it("reports a failed catalogue with a retry", async () => {
    mappingApiMocks.getSourceCatalogue.mockRejectedValue(
      new ApiError({ status: 500, message: "boom" }),
    );
    renderDialog(LOCAL_TARGET, vi.fn());

    expect(await screen.findByText(en.sync.mapping.sourceCatalogueLoadFailed)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: retrySource })).toBeEnabled();
  });

  it("returns focus to the entity search after a successful retry", async () => {
    mappingApiMocks.getSourceCatalogue.mockRejectedValueOnce(
      new ApiError({ status: 500, message: "boom" }),
    );
    renderDialog(LOCAL_TARGET, vi.fn());

    const retry = await screen.findByRole("button", { name: retrySource });
    retry.focus();
    fireEvent.click(retry);
    expect(await screen.findByRole("radio", { name: /dcim\.devices/ })).toBeInTheDocument();
    await waitFor(() =>
      expect(
        screen.getByRole("textbox", { name: en.sync.mapping.searchEntityPlaceholder }),
      ).toHaveFocus(),
    );
  });

  it("does not steal focus from Cancel while the target catalogue recovers", async () => {
    mappingApiMocks.listLocalInventoryResources.mockRejectedValueOnce(new ApiError({ status: 403, message: "denied" }));
    renderDialog(LOCAL_TARGET, vi.fn());
    const retry = await screen.findByRole("button", { name: `${en.retry}: ${en.sync.mapping.targetEntityLabel}` });
    retry.focus();
    fireEvent.click(retry);
    const cancel = screen.getByRole("button", { name: en.cancel });
    cancel.focus();
    await waitFor(() => expect(screen.getByRole("combobox")).toBeEnabled());
    expect(cancel).toHaveFocus();
  });

  it("states an empty catalogue with its coverage instead of inventing entities", async () => {
    mappingApiMocks.getSourceCatalogue.mockResolvedValue(
      sourceCatalogue({ resources: [], capabilities: [], coverage: "unknown" }),
    );
    renderDialog(LOCAL_TARGET, vi.fn());

    expect(
      await screen.findByText(
        en.sync.mapping.sourceCatalogueEmpty.replace("{{coverage}}", "unknown"),
      ),
    ).toBeInTheDocument();
    expect(screen.queryByText("dcim.sites")).not.toBeInTheDocument();
  });

  it("explains an empty target catalogue instead of offering a dead picker", async () => {
    mappingApiMocks.listLocalInventoryResources.mockResolvedValue({ resources: [] });
    renderDialog(LOCAL_TARGET, vi.fn());
    expect(await screen.findByText(en.sync.mapping.targetModelsEmpty)).toBeVisible();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.add })).toBeDisabled();
  });

  it("requests the capability for the mapping's own direction", async () => {
    renderDialog(LOCAL_TARGET, vi.fn(), "provider-1", "push");
    await waitFor(() =>
      expect(mappingApiMocks.getSourceCatalogue).toHaveBeenCalledWith("provider-1", "push"),
    );
  });


  it("does not present a retained grant after a failed refetch", async () => {
    const client = renderDialog(LOCAL_TARGET, vi.fn());
    fireEvent.click(await screen.findByText("dcim.devices"));
    expect(screen.getByRole("button", { name: en.add })).toBeEnabled();
    expect(screen.getByText(/Permitted operations: read page, read one/)).toBeInTheDocument();

    // React Query keeps the previous data on a failed refetch; it must not be
    // presented as the current grant, and Add must close again.
    mappingApiMocks.getSourceCatalogue.mockRejectedValue(
      new ApiError({ status: 403, message: "forbidden" }),
    );
    await client.refetchQueries({ queryKey: ["sync", "source-catalogue"] });

    expect(await screen.findByText(en.sync.mapping.sourceCatalogueForbidden)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: en.add })).toBeDisabled();
    expect(screen.queryByText(/Permitted operations:/)).not.toBeInTheDocument();
    // The chosen strings stay available for a retry.
    expect(screen.queryByText("dcim.devices")).not.toBeInTheDocument();
  });

  it("refuses an Add whose target model left the current metadata", async () => {
    const client = renderDialog(LOCAL_TARGET, vi.fn());
    fireEvent.click(await screen.findByText("dcim.cables"));
    fireEvent.click(screen.getByRole("combobox", { name: /target entity/i }));
    fireEvent.click(screen.getByRole("option", { name: "devices" }));
    const addButton = screen.getByRole("button", { name: en.add });
    expect(addButton).toBeEnabled();

    mappingApiMocks.listLocalInventoryResources.mockResolvedValue({
      resources: [{ sourceEntity: "dcim.sites", targetEntity: "sites", fields: [] }],
      providerEnabled: true,
    });
    await client.refetchQueries({ queryKey: ["sync", "local-inventory-resources"] });

    await waitFor(() => expect(screen.getByRole("button", { name: en.add })).toBeDisabled());
    expect(screen.getByText(en.sync.mapping.targetModelUnavailable)).toBeInTheDocument();
  });

  it("does not offer a fake registry for a remote provider target", async () => {
    renderDialog(PROVIDER_TARGET, vi.fn());

    expect(
      await screen.findByText(en.sync.mapping.localTargetRequired),
    ).toBeInTheDocument();
    expect(mappingApiMocks.getSourceCatalogue).not.toHaveBeenCalled();
    expect(mappingApiMocks.listLocalInventoryResources).not.toHaveBeenCalled();
  });
});
