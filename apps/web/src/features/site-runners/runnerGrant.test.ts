import { describe, expect, it } from "vitest";
import {
  buildEnrollmentInvocation,
  generateGrant,
  sha256Hex,
} from "./runnerGrant";

describe("site runner enrollment grant", () => {
  it("generates a 64-character lowercase hex grant", () => {
    const grant = generateGrant();
    expect(grant).toMatch(/^[0-9a-f]{64}$/);
    expect(generateGrant()).not.toBe(grant);
  });

  it("derives the persisted SHA-256 verifier", async () => {
    await expect(sha256Hex("abc")).resolves.toBe(
      "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad",
    );
  });

  it("pipes the grant on stdin instead of putting it in argv", () => {
    const grant = "a".repeat(64);
    expect(
      buildEnrollmentInvocation(
        "piping-ansible-runner --enroll-outbound 'https://runner.example' 00000000-0000-4000-8000-000000000001",
        grant,
      ),
    ).toBe(
      `printf '%s\\n' '${grant}' | piping-ansible-runner --enroll-outbound 'https://runner.example' 00000000-0000-4000-8000-000000000001`,
    );
  });
});
