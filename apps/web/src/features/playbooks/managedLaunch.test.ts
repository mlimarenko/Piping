import { describe, expect, it } from "vitest";

import type { ManagedLaunchInput, ManagedLaunchPreview } from "./api";
import type { SelectableSiteRunner } from "@/shared/site-runners";
import {
  matchesManagedLaunchPreview,
  outboundRunnerSelection,
} from "./managedLaunch";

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

function launch(outbound: ManagedLaunchInput["outbound_runner"]): ManagedLaunchInput {
  return {
    source: { kind: "project", project_id: "p", revision_id: "r", playbook_path: "site.yml", execution_environment_id: "e" },
    target_ids: ["t1", "t2"],
    ...(outbound && { outbound_runner: outbound }),
  } as unknown as ManagedLaunchInput;
}

function preview(recipient: ManagedLaunchPreview["outbound_recipient"]): ManagedLaunchPreview {
  return {
    launch_digest: "digest",
    revision_id: "r",
    execution_environment_id: "e",
    playbook_paths: ["site.yml"],
    targets: [{ target_id: "t1" }, { target_id: "t2" }],
    outbound_recipient: recipient,
  } as unknown as ManagedLaunchPreview;
}

describe("managed launch outbound runner selection", () => {
  it("carries only the authoritative runner id and generation, never a site override", () => {
    expect(outboundRunnerSelection(runner)).toEqual({
      runner_id: runner.runner_id,
      generation: runner.generation,
    });
    expect(outboundRunnerSelection(null)).toBeNull();
  });

  it("accepts a preview whose explicit recipient matches the selected generation", () => {
    const selected = outboundRunnerSelection(runner);
    expect(
      matchesManagedLaunchPreview(
        launch(selected),
        preview({ runner_id: runner.runner_id, site_id: runner.site_id, generation: runner.generation }),
        "e",
        ["site.yml"],
      ),
    ).toBe(true);
  });

  it("rejects a preview that drops or changes the explicit recipient", () => {
    expect(
      matchesManagedLaunchPreview(
        launch(outboundRunnerSelection(runner)),
        preview(null),
        "e",
        ["site.yml"],
      ),
    ).toBe(false);
    expect(
      matchesManagedLaunchPreview(
        launch(outboundRunnerSelection(runner)),
        preview({ runner_id: runner.runner_id, site_id: runner.site_id, generation: runner.generation + 1 }),
        "e",
        ["site.yml"],
      ),
    ).toBe(false);
  });

  it("keeps the bundled path only when neither side names a recipient", () => {
    expect(
      matchesManagedLaunchPreview(launch(undefined), preview(null), "e", ["site.yml"]),
    ).toBe(true);
    expect(
      matchesManagedLaunchPreview(
        launch(undefined),
        preview({ runner_id: runner.runner_id, site_id: runner.site_id, generation: runner.generation }),
        "e",
        ["site.yml"],
      ),
    ).toBe(false);
  });
});
