/**
 * Settings that are honest about what they do — ui-rebuild UR4.6, UR4.7, UR4.8.
 *
 * The audit (task 6.1) found exactly one section with controls behind nothing: Appearance held
 * theme, density and reduce-motion in `useState`, so two of the three did nothing at all. These are
 * the assertions that keep that from coming back — a registry entry has a consumer, the consumer
 * obeys it, and the section renders no control the registry does not back.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { AppearanceSection } from "@/features/settings/sections/Appearance";
import { useReducedMotion } from "@/lib/reduced-motion";
import {
  REDUCE_MOTION_KEY,
  SETTINGS_REGISTRY,
  getReduceMotion,
  resetSetting,
  resolveReducedMotion,
  setSetting,
  specFor,
} from "@/lib/settings";

beforeEach(() => {
  resetSetting("user", REDUCE_MOTION_KEY);
  resetSetting("workspace", REDUCE_MOTION_KEY);
});

afterEach(() => {
  cleanup();
  resetSetting("user", REDUCE_MOTION_KEY);
  resetSetting("workspace", REDUCE_MOTION_KEY);
});

describe("the reduced-motion preference (UR4.6)", () => {
  it("is in the registry with the three values the hook resolves", () => {
    const spec = specFor(REDUCE_MOTION_KEY);
    expect(spec?.type).toBe("enum");
    expect((spec?.options ?? []).map((option) => option.value)).toEqual([
      "system",
      "always",
      "never",
    ]);
    expect(spec?.default).toBe("system");
  });

  it("lets the user override the OS in both directions", () => {
    // The case a boolean cannot express, and the reason there are three values: a system asking for
    // reduced motion, and a user who wants the animation anyway.
    expect(resolveReducedMotion("never", true)).toBe(false);
    expect(resolveReducedMotion("always", false)).toBe(true);
    expect(resolveReducedMotion("system", true)).toBe(true);
    expect(resolveReducedMotion("system", false)).toBe(false);
  });

  it("round-trips through the registry, and the workspace scope wins", () => {
    setSetting("user", REDUCE_MOTION_KEY, "always");
    expect(getReduceMotion()).toBe("always");
    setSetting("workspace", REDUCE_MOTION_KEY, "never");
    expect(getReduceMotion()).toBe("never");
    resetSetting("workspace", REDUCE_MOTION_KEY);
    expect(getReduceMotion()).toBe("always");
  });

  it("falls back to following the system for a value it does not recognise", () => {
    // The value comes off disk. `coerce` refuses an unknown enum member, so the write is a no-op and
    // the reader stays on the default rather than passing a bad string to the resolver.
    setSetting("user", REDUCE_MOTION_KEY, "sometimes");
    expect(getReduceMotion()).toBe("system");
  });
});

describe("the Appearance section renders nothing that is not wired (UR4.7, UR4.8)", () => {
  /**
   * The consumer, not just the resolver.
   *
   * `resolveReducedMotion` being correct proves nothing about whether the hook calls it — that is the
   * exact shape of a test that passes while asserting nothing, and a mutation check confirmed it:
   * making `useReducedMotion` ignore the setting entirely left every other assertion here green.
   * jsdom's `matchMedia` shim reports `matches: false`, so "always" → true is only reachable through
   * the setting.
   */
  function Probe() {
    return <span data-testid="reduced">{String(useReducedMotion())}</span>;
  }

  it("is obeyed by every animated surface, through useReducedMotion", () => {
    setSetting("user", REDUCE_MOTION_KEY, "always");
    render(<Probe />);
    expect(screen.getByTestId("reduced").textContent).toBe("true");

    cleanup();
    setSetting("user", REDUCE_MOTION_KEY, "never");
    render(<Probe />);
    expect(screen.getByTestId("reduced").textContent).toBe("false");

    cleanup();
    resetSetting("user", REDUCE_MOTION_KEY);
    render(<Probe />);
    // Default is "system", and the shim's system preference is false.
    expect(screen.getByTestId("reduced").textContent).toBe("false");
  });

  it("shows the motion control with its registry label, and its scope", () => {
    setSetting("user", REDUCE_MOTION_KEY, "always");
    render(<AppearanceSection />);

    expect(screen.getByTestId("reduce-motion")).toBeInTheDocument();
    expect(screen.getByTestId("reduce-motion-source").textContent).toContain("user");
    // The label comes from the registry, so the control and the search index cannot disagree.
    expect(screen.getByText(specFor(REDUCE_MOTION_KEY)?.label ?? "—")).toBeInTheDocument();
  });

  it("offers no theme picker and no density switch", () => {
    render(<AppearanceSection />);
    // Both were controls with nothing behind them. A light theme is out of scope for this release
    // (the token set is dark-only and its contrast pairs are asserted against those values), and no
    // code reads a density value — so the honest rendering is their absence plus a stated reason.
    expect(screen.queryByRole("switch")).toBeNull();
    expect(screen.queryByText(/compact density/i)).toBeNull();
    expect(screen.getByText(/ships one theme/i)).toBeInTheDocument();
  });

  it("keeps every Appearance registry entry visible in the section", () => {
    // The direction that catches the omission rather than the divergence: a setting added to the
    // Appearance category with no control here would be invisible to the user.
    render(<AppearanceSection />);
    const appearance = SETTINGS_REGISTRY.filter((spec) => spec.category === "Appearance");
    expect(appearance.length).toBeGreaterThan(0);
    for (const spec of appearance) {
      expect(screen.getByText(spec.label), spec.key).toBeInTheDocument();
    }
  });
});
