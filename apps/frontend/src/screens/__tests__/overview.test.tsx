import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { EMPTY_OVERVIEW, OVERVIEW } from "@/fixtures/overview";
import { Overview } from "@/screens/Overview";
import {
  publishOverview,
  resetOverview,
  type RunState,
  type SettingsPage,
} from "@/screens/overview-store";

/* 02-main-screens.md §2.1 acceptance, which is two claims: "empty state for a fresh
 * workspace (no runs) with a 'Start a session' primary Button" and "all deep links
 * open the correct settings page".
 *
 * The second one is the reason this file loops over all seven rows rather than
 * spot-checking one. A `page → icon` / `page → row` mapping is exactly the kind of
 * table where a copy-paste sends Hooks to the MCP Servers page, and a single-row
 * test passes with six of the seven wrong. Nothing here asserts geometry: `css:
 * false` in vitest.config.ts means every `getComputedStyle` is "", so a measured
 * assertion would pass for any stylesheet.
 */

/* Wrapped in `act` because vitest runs `afterEach` hooks in reverse registration
 * order: this one fires *before* RTL's auto-cleanup, so the store write lands on a
 * still-mounted tree. Unwrapped it is four "not wrapped in act(...)" warnings on
 * stderr from a suite that otherwise passes — the kind of noise that trains you to
 * stop reading the output. */
afterEach(() => {
  act(resetOverview);
});

/** The store is module state, so a test that changes it must `act` around the write. */
function publish(data: typeof OVERVIEW): void {
  act(() => publishOverview(data));
}

/** A run row, found by its title. Escaped because "Bump tauri to 2.4" contains a dot. */
function rowFor(title: string): HTMLElement {
  return screen.getByRole("button", {
    name: new RegExp(title.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
  });
}

describe("Overview", () => {
  it("draws every row from the store rather than from a prop", () => {
    render(<Overview />);

    for (const stat of OVERVIEW.stats) {
      expect(screen.getByText(stat.label)).toBeInTheDocument();
      expect(screen.getByText(stat.delta)).toBeInTheDocument();
    }
    for (const run of OVERVIEW.runs) {
      expect(screen.getByText(run.title)).toBeInTheDocument();
    }
    expect(screen.getAllByRole("button", { name: /qwen3-coder-30b/ })).toHaveLength(5);

    // The store is the source, not the initial render: a live update has to land.
    publish({ ...OVERVIEW, runs: OVERVIEW.runs.slice(0, 2) });
    expect(screen.getAllByRole("button", { name: /qwen3-coder-30b/ })).toHaveLength(2);
  });

  it("draws the model and duration as one meta line, which is the only meta the export has", () => {
    render(<Overview />);
    within(rowFor("Rewrite stream parser")).getByText("qwen3-coder-30b · 4m 12s");
  });

  /* The four text nodes in a row concatenate with no separator, so without an explicit
   * label this announces "Rewrite stream parserqwen3-coder-30b · 4m 12smerged" and the
   * interpunct is read as a word. Asserted as the exact name because that is the only
   * form in which the defect is visible. */
  it("announces each row's fields as separate values", () => {
    render(<Overview />);
    screen.getByRole("button", {
      name: "Rewrite stream parser, qwen3-coder-30b, 4m 12s, merged",
    });
    screen.getByRole("button", { name: "Tools, 18 enabled" });
  });

  it("opens the run a row names", () => {
    const onOpenRun = vi.fn();
    render(<Overview onOpenRun={onOpenRun} />);

    fireEvent.click(rowFor("Bump tauri to 2.4"));
    expect(onOpenRun).toHaveBeenCalledWith("4180");
  });

  it("tones each run row's dot and label from its state", () => {
    render(<Overview />);
    const tones: Record<RunState, string> = {
      merged: "add",
      review: "warn",
      running: "accent",
      failed: "del",
      // A run the user stopped is drawn grey, not red — see `RUN_STATE`.
      cancelled: "text-3",
    };

    for (const run of OVERVIEW.runs) {
      const tone = tones[run.state];
      const row = rowFor(run.title);
      expect(within(row).getByText(run.state).className).toContain(`text-${tone}`);
      // The dot repeats the tone as a fill, so a state that lost its colour is caught
      // whichever of the two carries it.
      expect(row.querySelector("span[aria-hidden]")?.getAttribute("class")).toContain(`bg-${tone}`);
    }
  });

  it("sends each customization row to its own settings page", () => {
    const onOpenSettings = vi.fn();
    render(<Overview onOpenSettings={onOpenSettings} />);

    const expected: Record<string, SettingsPage> = {
      "Agents, 4": "agents",
      "Skills, 12": "skills",
      "Instructions, 3": "instructions",
      "Hooks, 2": "hooks",
      "MCP Servers, 5": "mcp-servers",
      // The design pack calls this Plugins; UR6.9 and lib/commands.ts call it
      // Extensions, and the deep link has to agree with the palette command.
      "Extensions, 3": "extensions",
      "Tools, 18 enabled": "tools",
    };

    for (const [name, page] of Object.entries(expected)) {
      onOpenSettings.mockClear();
      fireEvent.click(screen.getByRole("button", { name }));
      expect(onOpenSettings).toHaveBeenCalledWith(page, expect.any(HTMLButtonElement));
    }
  });

  it("opens Settings with no page from the card head, which is the index", () => {
    const onOpenSettings = vi.fn();
    render(<Overview onOpenSettings={onOpenSettings} />);

    fireEvent.click(screen.getByRole("button", { name: "Open Settings" }));
    expect(onOpenSettings).toHaveBeenCalledWith(undefined, expect.any(HTMLButtonElement));
  });

  it("reaches Activity from the Recent runs head", () => {
    const onViewAllRuns = vi.fn();
    render(<Overview onViewAllRuns={onViewAllRuns} />);

    fireEvent.click(screen.getByRole("button", { name: "View all" }));
    expect(onViewAllRuns).toHaveBeenCalledTimes(1);
  });

  describe("a fresh workspace", () => {
    it("offers 'Start a session' where the runs would be", () => {
      const onStartSession = vi.fn();
      publish(EMPTY_OVERVIEW);
      render(<Overview onStartSession={onStartSession} />);

      expect(screen.queryByRole("button", { name: /qwen3-coder-30b/ })).toBeNull();
      screen.getByText("No runs yet");

      fireEvent.click(screen.getByRole("button", { name: "Start a session" }));
      expect(onStartSession).toHaveBeenCalledTimes(1);
    });

    it("keeps its four tiles, reading zero with no delta line", () => {
      publish(EMPTY_OVERVIEW);
      render(<Overview />);

      // Scoped to each tile: the seven zeroed customization counts also read "0".
      for (const stat of EMPTY_OVERVIEW.stats) {
        const tile = screen.getByText(stat.label).parentElement;
        expect(tile).not.toBeNull();
        within(tile as HTMLElement).getByText("0");
      }
      // A zeroed workspace must not keep yesterday's "+1 today" beside a 0.
      for (const stat of OVERVIEW.stats) {
        expect(screen.queryByText(stat.delta)).toBeNull();
      }
    });

    it("still lists all seven customization pages, so Settings stays reachable", () => {
      const onOpenSettings = vi.fn();
      publish(EMPTY_OVERVIEW);
      render(<Overview onOpenSettings={onOpenSettings} />);

      fireEvent.click(screen.getByRole("button", { name: "Hooks, 0" }));
      expect(onOpenSettings).toHaveBeenCalledWith("hooks", expect.any(HTMLButtonElement));
    });
  });

  it("names both cards, so the two lists are distinguishable to a screen reader", () => {
    render(<Overview />);
    screen.getByRole("region", { name: "Recent runs" });
    screen.getByRole("region", { name: "Customizations" });
  });
});
