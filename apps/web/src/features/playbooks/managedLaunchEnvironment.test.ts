import { describe, expect, it } from "vitest";
import { isInstallationEnvironment, resolveLaunchEnvironment } from "./managedLaunchEnvironment";

const deliberate = { id: "chosen", name: "Chosen environment" };
const pinned = { id: "pinned", name: "Pinned repeat environment" };
const serverDefault = { id: "default", name: "Packaged Ansible" };

describe("resolveLaunchEnvironment", () => {
  it("prefers a deliberate choice over the repeat pin and the server default", () => {
    expect(resolveLaunchEnvironment({ chosen: deliberate, pinned, serverDefault })).toBe(deliberate);
  });

  it("keeps the repeat draft's pinned environment over the server default", () => {
    expect(resolveLaunchEnvironment({ pinned, serverDefault })).toBe(pinned);
    expect(resolveLaunchEnvironment({ chosen: null, pinned, serverDefault })).toBe(pinned);
  });

  it("uses the server default when nothing was chosen or pinned", () => {
    expect(resolveLaunchEnvironment({ serverDefault })).toBe(serverDefault);
    expect(resolveLaunchEnvironment({ chosen: null, pinned: null, serverDefault })).toBe(serverDefault);
  });

  it("returns null when no source of truth exists", () => {
    expect(resolveLaunchEnvironment({})).toBeNull();
    expect(resolveLaunchEnvironment({ chosen: null, pinned: null, serverDefault: null })).toBeNull();
  });
});

describe("isInstallationEnvironment", () => {
  it("accepts the exact packaged runner marker", () => {
    expect(isInstallationEnvironment({ metadata: { system: true, owner: "packaged_runner" } })).toBe(true);
  });

  it("rejects a missing or malformed marker", () => {
    expect(isInstallationEnvironment({ metadata: {} })).toBe(false);
    expect(isInstallationEnvironment({ metadata: null })).toBe(false);
    expect(isInstallationEnvironment({ metadata: "system" })).toBe(false);
    expect(isInstallationEnvironment({ metadata: [] })).toBe(false);
    expect(isInstallationEnvironment({ metadata: { system: false, owner: "packaged_runner" } })).toBe(false);
    expect(isInstallationEnvironment({ metadata: { system: true, owner: "someone_else" } })).toBe(false);
    expect(isInstallationEnvironment({ metadata: { owner: "packaged_runner" } })).toBe(false);
  });
});
