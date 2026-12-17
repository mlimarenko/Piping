import { describe, expect, it } from "vitest";

import { ApiError } from "@/shared/api/client";
import { endpointRunnerDisabled, launchFailureKey } from "./launchErrors";

function failure(status: number, reasonCode?: string): ApiError {
  return new ApiError({ status, message: "Synthetic refusal", reasonCode });
}

describe("managed launch failure copy", () => {
  it("maps only the disabled-runner validation reason to its own explanation", () => {
    const error = failure(400, "endpoint_runner_disabled");
    expect(endpointRunnerDisabled(error)).toBe(true);
    expect(launchFailureKey(error, "review")).toBe("playbooks.managedLaunch.runnerDisabled");
    expect(launchFailureKey(error, "confirm")).toBe("playbooks.managedLaunch.runnerDisabled");
  });

  it("keeps other validation reasons, 502 failures and untyped errors generic", () => {
    expect(endpointRunnerDisabled(failure(400, "image_not_resolved"))).toBe(false);
    expect(launchFailureKey(failure(400, "image_not_resolved"), "review")).toBe("playbooks.managedLaunch.previewFailed");
    expect(launchFailureKey(failure(400), "confirm")).toBe("playbooks.managedLaunch.confirmFailed");
    expect(launchFailureKey(failure(502, "endpoint_runner_disabled"), "review")).toBe("playbooks.managedLaunch.previewFailed");
    expect(launchFailureKey(failure(502), "confirm")).toBe("playbooks.managedLaunch.confirmFailed");
    expect(launchFailureKey(new Error("network"), "review")).toBe("playbooks.managedLaunch.previewFailed");
  });

  it("keeps the existing conflict and denial buckets", () => {
    expect(launchFailureKey(failure(409), "confirm")).toBe("playbooks.managedLaunch.changed");
    expect(launchFailureKey(failure(403), "review")).toBe("playbooks.managedLaunch.denied");
    expect(launchFailureKey(failure(404), "confirm")).toBe("playbooks.managedLaunch.denied");
  });
});
