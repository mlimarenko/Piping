import { describe, expect, it } from "vitest";
import { DEFAULT_HOST_CARD_LAYOUT, hostCardFieldsInSection, normalizeHostCardLayout } from "./hostCardLayout";

describe("host card layouts", () => {
  it("uses the built-in layout only when no override is stored", () => {
    expect(normalizeHostCardLayout(undefined)).toEqual(DEFAULT_HOST_CARD_LAYOUT);
    const layout = normalizeHostCardLayout({
      sections: [{ id: "contacts", enabled: false }, { id: "unknown", enabled: true }],
      actions: [],
    });
    expect(layout.sections[0]).toEqual({ id: "contacts", enabled: false, fields: [] });
    expect(layout.sections).toHaveLength(DEFAULT_HOST_CARD_LAYOUT.sections.length);
    expect(layout.actions).toEqual([]);
  });

  it("moves each field once, keeping the following implicit fields in their default order", () => {
    const custom = "custom:00000000-0000-4000-8000-000000000001";
    const layout = normalizeHostCardLayout({
      sections: [
        { id: custom, title: "Workplace", fields: [{ id: "site", visibility: "always" }, { id: "inaccessible", visibility: "always" }] },
        { id: "overview", fields: [{ id: "site", visibility: "if-set" }, { id: "region", visibility: "hidden" }] },
      ],
      actions: ["contacts", "other", "contacts", "comment"],
    });
    const fields = ["role", "region", "site", "tenant"].map((id) => ({ id, section: "overview" as const }));
    expect(layout.actions).toEqual(["contacts", "comment"]);
    expect(hostCardFieldsInSection(layout, layout.sections[0]!, fields)).toEqual([
      { field: fields[2], visibility: "always" },
    ]);
    expect(hostCardFieldsInSection(layout, layout.sections[1]!, fields).map(({ field }) => field.id)).toEqual(["role", "tenant"]);
  });
});
