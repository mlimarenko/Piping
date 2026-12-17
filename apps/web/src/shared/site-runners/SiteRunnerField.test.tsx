import { fireEvent, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { render } from "@/test/pageChrome";
import { AllPermissions } from "@/test/permissions";
import { ApiError } from "@/shared/api/client";
import { SiteRunnerField } from "./SiteRunnerField";
import type { SelectableSiteRunner } from "./selectableSiteRunners";

const state = vi.hoisted(() => ({
  query: {} as {
    data?: SelectableSiteRunner[];
    isPending: boolean;
    isError: boolean;
    error?: unknown;
    refetch: () => void;
  },
}));

vi.mock("./selectableSiteRunners", () => ({
  useSelectableSiteRunners: () => state.query,
}));

const runner: SelectableSiteRunner = {
  runner_id: "00000000-0000-4000-8000-000000000042",
  name: "Clinic primary",
  site_id: "00000000-0000-4000-8000-000000000007",
  site_name: "Clinic",
  site_slug: "clinic",
  generation: 3,
  status: "online",
  last_seen_at: "2026-12-11T00:00:00Z",
};

const backup: SelectableSiteRunner = {
  ...runner,
  runner_id: "00000000-0000-4000-8000-000000000043",
  name: "Clinic backup",
};

function renderField(value: { runner_id: string; generation: number } | null = null) {
  const onChange = vi.fn();
  render(
    <AllPermissions>
      <SiteRunnerField value={value} onChange={onChange} />
    </AllPermissions>,
  );
  return onChange;
}

afterEach(() => {
  state.query = {
    data: [],
    isPending: false,
    isError: false,
    refetch: vi.fn(),
  };
});

describe("SiteRunnerField", () => {
  it("offers the explicit bundled option and authorized site names without UUIDs", async () => {
    state.query = {
      data: [runner, backup],
      isPending: false,
      isError: false,
      refetch: vi.fn(),
    };
    const onChange = renderField();

    const trigger = screen.getByRole("combobox");
    expect(trigger).toHaveTextContent("Bundled runner");
    expect(screen.queryByText(runner.runner_id)).toBeNull();

    fireEvent.click(trigger);
    expect(screen.getByRole("option", { name: /Clinic primary · Clinic \(clinic\) · Online/ })).toBeVisible();
    expect(screen.getByRole("option", { name: /Clinic backup · Clinic \(clinic\) · Online/ })).toBeVisible();
    fireEvent.click(screen.getByRole("option", { name: /Clinic primary · Clinic \(clinic\) · Online/ }));
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(runner));
  });

  it("shows a stale saved generation and lets the current generation be chosen", async () => {
    state.query = {
      data: [runner],
      isPending: false,
      isError: false,
      refetch: vi.fn(),
    };
    const onChange = renderField({ runner_id: runner.runner_id, generation: 2 });

    expect(screen.getAllByText(/Saved site runner generation is stale/).length).toBeGreaterThan(0);
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByText(runner.runner_id)).toBeNull();

    fireEvent.click(screen.getByRole("combobox"));
    const currentOptions = screen.getAllByRole("option", {
      name: /Clinic primary · Clinic \(clinic\) · Online/,
    });
    expect(currentOptions).toHaveLength(1);
    fireEvent.click(currentOptions[0]!);
    await waitFor(() => expect(onChange).toHaveBeenCalledWith(runner));
  });

  it("keeps the bundled choice explicit when the choices read is denied, empty or loading", () => {
    state.query = {
      data: [],
      isPending: false,
      isError: true,
      error: new ApiError({ status: 403, message: "denied" }),
      refetch: vi.fn(),
    };
    const { unmount } = render(
      <AllPermissions>
        <SiteRunnerField value={null} onChange={vi.fn()} />
      </AllPermissions>,
    );
    expect(screen.getByRole("alert")).toHaveTextContent("You do not have permission");
    expect(screen.getByRole("combobox")).toHaveTextContent("Bundled runner");
    unmount();

    state.query = { data: [], isPending: false, isError: false, refetch: vi.fn() };
    render(
      <AllPermissions>
        <SiteRunnerField value={null} onChange={vi.fn()} />
      </AllPermissions>,
    );
    expect(screen.getByText("No site runners are available to you.")).toBeVisible();
    expect(screen.getByRole("combobox")).toHaveTextContent("Bundled runner");
  });

  it("disables the field while choices load but keeps the saved reference visible", () => {
    state.query = { data: undefined, isPending: true, isError: false, refetch: vi.fn() };
    render(
      <AllPermissions>
        <SiteRunnerField
          value={{ runner_id: runner.runner_id, generation: runner.generation }}
          onChange={vi.fn()}
        />
      </AllPermissions>,
    );
    expect(screen.getByRole("combobox")).toBeDisabled();
    expect(screen.getByRole("status")).toHaveTextContent("Loading site runners");
    expect(screen.queryByText(runner.runner_id)).toBeNull();
  });
});
