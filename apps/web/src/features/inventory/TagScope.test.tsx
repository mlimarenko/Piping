import { useState } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { render } from "@/test/pageChrome";
import { AllPermissions } from "@/test/permissions";
import i18n from "@/shared/i18n";
import EntityFormBody from "@/shared/forms/EntityFormBody";
import { buildEntityDraft, draftToResourceUpdate } from "@/shared/forms/entityForm";
import { ContentTypeScopeField } from "./components/inventory/ContentTypeScopeField";
import { inventoryResourceOption, tagAllowsAttachment } from "./resourceOptions";
import type { ContentType } from "./custom-fields-api";

const tagId = "00000000-0000-4000-8000-000000009401";
const contentTypes: [ContentType, ContentType, ContentType] = [
  { id: "00000000-0000-4000-8000-000000000001", app_label: "dcim", model: "device", token: "dcim.device", label: "Device", supported_for_custom_fields: true, capabilities: { tags: true, custom_fields: true, change_dates: true } },
  { id: "00000000-0000-4000-8000-000000000002", app_label: "dcim", model: "site", token: "dcim.site", label: "Site", supported_for_custom_fields: true, capabilities: { tags: true, custom_fields: true, change_dates: true } },
  { id: "00000000-0000-4000-8000-000000000003", app_label: "dcim", model: "modulebaytemplate", token: "dcim.modulebaytemplate", label: "Module bay template", supported_for_custom_fields: false, capabilities: { tags: false, custom_fields: false, change_dates: false } },
];

function TagScopeForm() {
  const resource = { id: tagId, name: "Core", type: "tag", slug: "core", color: "155dfc", weight: "0", objectTypes: ["dcim.device"] };
  const initial = buildEntityDraft("Tags", resource);
  const [draft, setDraft] = useState(initial);
  return <><EntityFormBody entity="Tags" draft={draft} loadOptions={() => []} onRequestCreate={() => undefined}
    onField={(key, value) => setDraft(previous => ({ ...previous, [key]: value }))} />
    <output data-testid="scope-payload">{JSON.stringify(draftToResourceUpdate("Tags", draft, "Tag", resource, initial))}</output></>;
}

beforeEach(async () => { await i18n.changeLanguage("en"); });

describe("native Tag scope controls", () => {
  it("uses the shared registry picker, preserves omission and clears explicitly to []", () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity } } });
    client.setQueryData(["inventory-content-types"], contentTypes);
    render(<QueryClientProvider client={client}><AllPermissions><TagScopeForm /></AllPermissions></QueryClientProvider>);
    expect(JSON.parse(screen.getByTestId("scope-payload").textContent)).not.toHaveProperty("objectTypes");
    fireEvent.click(screen.getByRole("button", { name: "Remove Device · dcim.device" }));
    expect(JSON.parse(screen.getByTestId("scope-payload").textContent)).toHaveProperty("objectTypes", []);
    fireEvent.click(screen.getByRole("combobox", { name: "Object types" }));
    expect(screen.queryByRole("option", { name: /Module bay template/ })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "Site · dcim.site" }));
    expect(JSON.parse(screen.getByTestId("scope-payload").textContent)).toHaveProperty("objectTypes", ["dcim.site"]);
  });

  it("shares the same control with CFs while CF values remain content-type IDs", () => {
    const onValueChange = vi.fn();
    render(<ContentTypeScopeField contentTypes={contentTypes} value={[]} onValueChange={onValueChange}
      label="Applies to" valueKind="id" capability="custom-fields" />);
    fireEvent.click(screen.getByRole("combobox", { name: "Applies to" }));
    fireEvent.click(screen.getByRole("option", { name: "Device · dcim.device" }));
    expect(onValueChange).toHaveBeenCalledWith([contentTypes[0].id]);
  });

  it.each([
    ["Wireless LAN Groups", "wireless.wirelesslangroup"],
    ["Devices", "dcim.device"],
    ["Virtual Machines", "virtualization.virtualmachine"],
  ] as const)("offers only compatible Tags for %s and keeps hidden membership out of the edit", (entity, targetType) => {
    const onField = vi.fn();
    const host = entity === "Devices" || entity === "Virtual Machines";
    const options = [
      { id: "any", name: "Any target", objectTypes: [] },
      { id: "match", name: "Applies here", objectTypes: [targetType] },
      { id: "site", name: "Site only", objectTypes: ["dcim.site"] },
      { id: "unknown", name: "Missing metadata" },
    ];
    render(<AllPermissions><EntityFormBody entity={entity} draft={{ tags: "site" }}
      visibleKeys={new Set(["tags"])} onField={onField} loadOptions={() => options} onRequestCreate={() => undefined} /></AllPermissions>);
    if (host) expect(screen.queryByText("site")).not.toBeInTheDocument();
    else expect(screen.getByRole("button", { name: "Remove site" })).toBeInTheDocument();
    expect(onField).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("combobox", { name: "Tags" }));
    expect(screen.getByRole("option", { name: "Any target" })).toBeInTheDocument();
    expect(screen.getByRole("option", { name: "Applies here" })).toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Site only" })).not.toBeInTheDocument();
    expect(screen.queryByRole("option", { name: "Missing metadata" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("option", { name: "Applies here" }));
    expect(onField).toHaveBeenCalledWith("tags", host ? "match" : "site,match");
  });

  it.each(["Devices", "Virtual Machines"] as const)("replaces only readable %s tags while the server keeps hidden membership", (entity) => {
    const hiddenId = "99999999-9999-4999-8999-999999999999";
    const savedId = "00000000-0000-4000-8000-000000000801";
    const addedId = "00000000-0000-4000-8000-000000000802";
    const targetType = entity === "Devices" ? "dcim.device" : "virtualization.virtualmachine";
    const resource = { id: "host", name: "Host", type: entity.toLowerCase(), tags: [hiddenId, savedId] };
    const initial = buildEntityDraft(entity, resource);
    function HostTags() {
      const [draft, setDraft] = useState(initial);
      return <><EntityFormBody entity={entity} draft={draft} visibleKeys={new Set(["tags"])}
        onField={(key, value) => setDraft(current => ({ ...current, [key]: value }))}
        loadOptions={() => [
          { id: savedId, name: "Saved", objectTypes: [targetType] },
          { id: addedId, name: "Added", objectTypes: [targetType] },
        ]} onRequestCreate={() => undefined} />
        <output data-testid="payload">{JSON.stringify(draftToResourceUpdate(entity, draft, "Host", resource, initial))}</output></>;
    }
    render(<AllPermissions><HostTags /></AllPermissions>);
    expect(screen.queryByText(hiddenId)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Remove Saved" })).toBeInTheDocument();
    expect(JSON.parse(screen.getByTestId("payload").textContent)).not.toHaveProperty("tags");
    fireEvent.click(screen.getByRole("combobox", { name: "Tags" }));
    fireEvent.click(screen.getByRole("option", { name: "Added" }));
    expect(JSON.parse(screen.getByTestId("payload").textContent)).toHaveProperty("tags", [savedId, addedId]);
    fireEvent.click(screen.getByRole("button", { name: "Remove Saved" }));
    fireEvent.click(screen.getByRole("button", { name: "Remove Added" }));
    expect(JSON.parse(screen.getByTestId("payload").textContent)).toHaveProperty("tags", []);
  });

  it("keeps scoped metadata on shared catalogue options and fails closed for unknown attachment types", () => {
    const option = inventoryResourceOption("Tags", { id: tagId, name: "Core", type: "tag", objectTypes: ["dcim.device"] });
    expect(option.objectTypes).toEqual(["dcim.device"]);
    expect(tagAllowsAttachment(option, "dcim.device")).toBe(true);
    expect(tagAllowsAttachment(option, "dcim.site")).toBe(false);
    expect(tagAllowsAttachment(option, null)).toBe(false);
    expect(tagAllowsAttachment({ objectTypes: [] }, null)).toBe(true);
    expect(tagAllowsAttachment({}, "dcim.device")).toBe(false);
  });
});
