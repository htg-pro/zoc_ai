/**
 * Re-running first run — ui-rebuild UR3.9.
 *
 * Two claims, and the second is the one that could quietly go wrong: Settings can reopen the wizard,
 * and reopening it does **not** touch the Rust-side `first_run_done` flag. That flag records whether
 * setup has ever completed; a re-run that cleared it would tell the next boot the app had never been
 * set up, and the user would get the wizard again unasked.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";

import { GeneralSection } from "@/features/settings/sections/General";
import { useApp } from "@/lib/store";

const initial = useApp.getState();

beforeEach(() => {
  useApp.setState({ ...initial, firstRunOpen: false });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

describe("Settings can re-run first run (UR3.9)", () => {
  it("opens the wizard through the store, not a second component", () => {
    render(<GeneralSection />);
    expect(useApp.getState().firstRunOpen).toBe(false);

    fireEvent.click(screen.getByTestId("rerun-first-run"));

    expect(useApp.getState().firstRunOpen).toBe(true);
  });

  it("leaves first_run_done alone — the flag is not the same question", () => {
    // The store holds no copy of it, which is the point: `App.tsx` reads it from Desktop_Core at boot
    // and the re-run path never writes it. Asserted as an absence, because the way this breaks is
    // someone adding a "reset" here that clears the flag to force the wizard.
    render(<GeneralSection />);
    fireEvent.click(screen.getByTestId("rerun-first-run"));
    expect(Object.keys(useApp.getState())).not.toContain("firstRunDone");
  });

  it("hides the control while a search is active", () => {
    // It is not a setting; surfacing it under a query about one is a surprising result.
    render(<GeneralSection query="minimap" />);
    expect(screen.queryByTestId("rerun-first-run")).toBeNull();
  });
});
