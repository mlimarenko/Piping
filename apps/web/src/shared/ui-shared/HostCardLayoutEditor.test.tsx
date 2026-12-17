import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import HostCardLayoutEditor from "./HostCardLayoutEditor";
import { DEFAULT_HOST_CARD_LAYOUT, type HostCardFieldDefinition } from "@/shared/settings/hostCardLayout";

const fields: HostCardFieldDefinition[] = [
  { id: "site", label: "Site", section: "overview" },
  { id: "role", label: "Role", section: "overview" },
];

describe("HostCardLayoutEditor", () => {
  it("reorders implicit fields without losing their default rules", () => {
    const onChange = vi.fn();
    render(<HostCardLayoutEditor value={DEFAULT_HOST_CARD_LAYOUT} fields={fields} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Fields Placement and role" }));
    fireEvent.click(screen.getByRole("button", { name: "Move up Role" }));
    expect(onChange.mock.lastCall?.[0].sections.find((section: { id: string }) => section.id === "overview").fields).toEqual([
      { id: "role", visibility: "if-set" },
      { id: "site", visibility: "if-set" },
    ]);
  });

  it("disables edits when the caller has no write access", () => {
    render(<HostCardLayoutEditor value={DEFAULT_HOST_CARD_LAYOUT} fields={fields} onChange={vi.fn()} disabled />);
    fireEvent.click(screen.getByRole("button", { name: "Fields Placement and role" }));
    expect(screen.getByRole("button", { name: "Move up Role" })).toBeDisabled();
    expect(screen.getByRole("combobox", { name: "Visibility Site" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Add section" })).toBeDisabled();
  });

  it("moves a field to another section and changes its visibility", () => {
    const onChange = vi.fn();
    const { rerender } = render(<HostCardLayoutEditor value={DEFAULT_HOST_CARD_LAYOUT} fields={fields} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Fields Placement and role" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Section Site" }));
    fireEvent.click(screen.getByRole("option", { name: "Properties" }));
    const moved = onChange.mock.lastCall?.[0];
    expect(moved.sections.find((section: { id: string }) => section.id === "overview").fields).toEqual([{ id: "role", visibility: "if-set" }]);
    expect(moved.sections.find((section: { id: string }) => section.id === "details").fields).toEqual([{ id: "site", visibility: "if-set" }]);
    rerender(<HostCardLayoutEditor value={moved} fields={fields} onChange={onChange} />);
    fireEvent.click(screen.getByRole("button", { name: "Fields Properties" }));
    fireEvent.click(screen.getByRole("combobox", { name: "Visibility Site" }));
    fireEvent.click(screen.getByRole("option", { name: "Always" }));
    expect(onChange.mock.lastCall?.[0].sections.find((section: { id: string }) => section.id === "details").fields).toEqual([{ id: "site", visibility: "always" }]);
  });

  it("uses keyboard focus to navigate tabs and disclose field controls", async () => {
    render(<HostCardLayoutEditor value={DEFAULT_HOST_CARD_LAYOUT} fields={fields} onChange={vi.fn()} />);
    const sections = screen.getByRole("tab", { name: "Sections and fields" });
    const actions = screen.getByRole("tab", { name: "Quick actions" });
    expect(screen.queryByRole("combobox", { name: "Visibility Site" })).not.toBeInTheDocument();
    const disclosure = screen.getByRole("button", { name: "Fields Placement and role" });
    act(() => disclosure.focus());
    expect(disclosure).toHaveFocus();
    fireEvent.click(disclosure);
    expect(disclosure).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByRole("combobox", { name: "Visibility Site" })).toBeVisible();
    expect(screen.getByRole("button", { name: "Move up Role" })).toBeVisible();
    act(() => sections.focus());
    fireEvent.keyDown(sections, { key: "ArrowRight" });
    await waitFor(() => expect(actions).toHaveFocus());
    expect(actions).toHaveAttribute("aria-selected", "true");
    expect(screen.queryByRole("combobox", { name: "Visibility Site" })).not.toBeInTheDocument();
    expect(screen.getAllByRole("switch").length).toBeGreaterThan(0);
  });
});
