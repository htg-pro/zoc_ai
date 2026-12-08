/**
 * The workspace's own permission policy crosses the run boundary.
 *
 * Feature: zoc-agent-chat-rebuild, production-plan P2 task 16 (real permission policy).
 */
/**
 * The run request carries the workspace's permission policy — P2 item 16.
 *
 * The gap this closes: `composition.ts` composed every session with `DEFAULT_PERMISSION_CONFIG`, so
 * Settings → Permissions governed the in-process `checkAction` surfaces and *not* the agent's tool gate.
 * A workspace the user marked trusted, with commands allowlisted, still had every tool call gated as
 * though nothing had been configured.
 *
 * These assert the wire, which is where the fix lives: the field is optional so an older surface keeps
 * its behaviour, and it is a trust boundary so a hostile body cannot widen the gate or exhaust memory.
 */
import { describe, expect, it } from "vitest";

import { runBodySchema } from "../run-routes.ts";

const BASE = {
  sessionId: "s1",
  prompt: "go",
  mode: "agent" as const,
  permissionMode: "ask" as const,
  // `modelId`, not `model` — the wire name, taken from `modelRefSchema` rather than guessed.
  modelRef: { provider: "local", modelId: "m" },
};

const POLICY = {
  trust: "trusted" as const,
  runMode: "allowlist" as const,
  commandAllowlist: ["npm test"],
  mcpAllowlist: [],
  networkAllowlist: [],
  protectDeletions: true,
  protectDotfiles: true,
  protectExternal: false,
};

describe("the run request's policy field", () => {
  it("is optional, so a surface that predates it still submits", () => {
    const parsed = runBodySchema.safeParse(BASE);
    expect(parsed.success).toBe(true);
    // Absent, not defaulted here: the runtime reads absence as DEFAULT_PERMISSION_CONFIG, and a default
    // invented at the route would be a second source of truth for the policy.
    expect(parsed.success && parsed.data.policy).toBeUndefined();
  });

  it("carries a full policy through unchanged", () => {
    const parsed = runBodySchema.safeParse({ ...BASE, policy: POLICY });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.policy).toEqual(POLICY);
  });

  it("refuses a policy with an unknown trust or run mode", () => {
    // The enum is the gate's vocabulary; a value outside it would reach `evaluatePermission` as a
    // string it has no branch for.
    for (const bad of [
      { ...POLICY, trust: "totally-trusted" },
      { ...POLICY, runMode: "yolo" },
    ]) {
      expect(runBodySchema.safeParse({ ...BASE, policy: bad }).success).toBe(false);
    }
  });

  it("caps every allowlist so a hostile body cannot exhaust memory", () => {
    const huge = Array.from({ length: 501 }, (_, i) => `cmd-${String(i)}`);
    expect(
      runBodySchema.safeParse({ ...BASE, policy: { ...POLICY, commandAllowlist: huge } }).success,
    ).toBe(false);
    const long = ["x".repeat(513)];
    expect(
      runBodySchema.safeParse({ ...BASE, policy: { ...POLICY, mcpAllowlist: long } }).success,
    ).toBe(false);
  });

  it("strips a policy field neither side declared, rather than failing the run", () => {
    // Forward compatibility, deliberately different from the enclosing request: a newer surface sending
    // a policy field this runtime does not implement must not fail every run. The key is dropped, so
    // skew costs a feature that does not apply yet instead of a session that cannot start.
    const parsed = runBodySchema.safeParse({
      ...BASE,
      policy: { ...POLICY, allowEverything: true },
    });
    expect(parsed.success).toBe(true);
    expect(parsed.success && parsed.data.policy).not.toHaveProperty("allowEverything");
  });

  it("requires the protections to be stated rather than assumed", () => {
    // Omitting `protectDeletions` and having it default to `false` would silently widen the gate; the
    // schema makes the caller say so.
    const { protectDeletions, ...missing } = POLICY;
    void protectDeletions;
    expect(runBodySchema.safeParse({ ...BASE, policy: missing }).success).toBe(false);
  });
});
