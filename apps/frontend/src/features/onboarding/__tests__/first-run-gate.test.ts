/**
 * `app.onboarded` decides which of the two apps mounts — 03-onboarding.md §3.0, §3.8.
 *
 * This is the consumer test task 6.6's registry rule asks for: the key is written by
 * {@link useOnboarding.finish} and read by `App.tsx`, and what makes it more than a stored boolean is
 * that reading `true` is what releases the shell. Asserted against {@link showsOnboarding} rather than
 * a render of `App`, because the gate is the whole claim and mounting the shell to see it would drag
 * every screen's store into a test about one setting.
 */
import { afterEach, describe, expect, it } from "vitest";

import { resetSetting, setSetting } from "@/lib/settings";

import { showsOnboarding } from "../store";

afterEach(() => {
  resetSetting("user", "app.onboarded");
});

describe("Feature: zoc-onboarding, §3.0: the first-run gate", () => {
  it("shows the flow until app.onboarded is true, then gets out of the way", () => {
    expect(showsOnboarding("/")).toBe(true);
    setSetting("user", "app.onboarded", true);
    expect(showsOnboarding("/")).toBe(false);
  });

  it("still opens the flow by URL on a machine that is already set up", () => {
    // §3.8's "rerun this setup" and §3.0's "every step is reachable by URL" both depend on this: the
    // setting decides the *default*, not whether the route works.
    setSetting("user", "app.onboarded", true);
    expect(showsOnboarding("/onboarding/ready")).toBe(true);
    expect(showsOnboarding("/onboarding")).toBe(true);
    // Not a step, so not the flow — a typo must not swallow the app.
    expect(showsOnboarding("/onboarding/hardwear")).toBe(false);
  });

  it("does not treat a dev route as onboarding", () => {
    setSetting("user", "app.onboarded", true);
    expect(showsOnboarding("/dev/primitives")).toBe(false);
  });
});
