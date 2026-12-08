import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* Activity's surface — 02-main-screens.md §2.5.
 *
 * The actions are mocked: what a read or an export *does* is real code checked in
 * activity-actions.test.ts, and what is left for this file is whether the drawn control reaches it
 * at all. Nothing here asserts geometry or contrast — `css: false` in vitest.config.ts leaves every
 * computed style empty, so such an assertion would pass against any stylesheet.
 *
 * The cases that carry weight:
 *   - the three states of one read, which share a boundary on purpose: a failed read must not draw
 *     a flat chart under an error card, and an empty workspace must not look like a broken one;
 *   - the FILES cell on a run that never committed, which is the one number on this screen the
 *     wire reports as a confident zero;
 *   - `aria-rowcount` under virtualization, which is the only thing telling a screen-reader user
 *     how long the table actually is;
 *   - the inert chevron, which must stay inert and say why.
 */

import type { AgentRunSummary } from "@/lib/workspace-services-client";

const actions = {
  cycleRange: vi.fn(),
  exportCsv: vi.fn<(now?: number) => Promise<string | null>>(),
  loadActivity: vi.fn<() => Promise<void>>(),
  setFilter: vi.fn(),
  toggleSort: vi.fn(),
};

vi.mock("@/screens/activity-actions", () => actions);

const { Activity } = await import("@/screens/Activity");
const { patchActivity, resetActivity } = await import("@/screens/activity-store");
const { MISSING } = await import("@/lib/format-elapsed");

const NOW = new Date(2026, 7, 20, 15, 30, 0).getTime();
const MINUTE = 60_000;

let seq = 0;

function run(over: Partial<AgentRunSummary> = {}): AgentRunSummary {
  seq += 1;
  return {
    runId: `4e7c1a0${String(seq)}-9f3b-4c1e-a1b2-c3d4e5f60718`,
    title: `Rewrite stream parser ${String(seq)}`,
    state: "merged",
    filesChanged: 3,
    startedAt: new Date(NOW - 4 * MINUTE).toISOString(),
    endedAt: new Date(NOW).toISOString(),
    durationMs: 252_000,
    modelTier: "local-slm",
    tokensUsed: 48_200,
    ...over,
  };
}

/** Seed the store the way `loadActivity` would, then render at a fixed clock. */
function show(over: Parameters<typeof patchActivity>[0] = {}): void {
  act(() => {
    patchActivity({ runs: [run()], ...over });
  });
  render(<Activity now={NOW} />);
}

/** The data rows, header excluded — `role="row"` is on both. */
function rows(): HTMLElement[] {
  return screen.getAllByRole("row").filter((el) => el.getAttribute("aria-rowindex") !== null);
}

beforeEach(() => {
  vi.clearAllMocks();
  actions.exportCsv.mockResolvedValue("/w/zoc-activity.csv");
  actions.loadActivity.mockResolvedValue(undefined);
});

/* Wrapped in `act` because vitest runs `afterEach` hooks in reverse registration order: this one
 * fires before RTL's auto-cleanup, so the store write lands on a still-mounted tree. */
afterEach(() => {
  act(resetActivity);
});

describe("the three states of one read", () => {
  it("draws the header before anything has been read", () => {
    act(() => {
      patchActivity({ runs: null });
    });
    render(<Activity now={NOW} />);

    // The title and its two controls are outside the boundary on purpose: the range and the export
    // are the user's way back out of a failed read.
    expect(screen.getByRole("heading", { level: 1, name: "Activity" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Export CSV/ })).toBeInTheDocument();
  });

  it("shows one error card for the whole body and retries the read", () => {
    show({ runs: null, error: "Can't reach the agent service." });

    expect(screen.getByRole("alert")).toHaveTextContent("Can't reach the agent service.");
    // Not a flat chart under an error: a plot of zeroes would read as "you ran nothing".
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
    expect(screen.queryByText("Runs per day")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(actions.loadActivity).toHaveBeenCalledTimes(1);
  });

  it("marks the region busy and draws no numbers while loading", () => {
    show({ runs: null, loading: true });

    expect(document.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });

  it("explains an empty history instead of reporting it as an error", () => {
    show({ runs: [] });

    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("No runs recorded here yet")).toBeInTheDocument();
    expect(screen.getByText(/session_diary\.jsonl/)).toBeInTheDocument();
    expect(screen.queryByRole("table")).not.toBeInTheDocument();
  });
});

describe("KPIs", () => {
  it("draws the four tiles from the runs that were read", () => {
    show({
      runs: [
        run({ state: "merged", durationMs: 240_000, tokensUsed: 40_000 }),
        run({ state: "failed", durationMs: 60_000, tokensUsed: 8_200 }),
      ],
    });

    for (const label of ["Runs today", "Success rate", "Median duration", "Run time today"]) {
      expect(screen.getByText(label)).toBeInTheDocument();
    }
    expect(screen.getByText("2")).toBeInTheDocument();
    expect(screen.getByText("50%")).toBeInTheDocument();
    expect(screen.getByText("2m 30s")).toBeInTheDocument();
    expect(screen.getByText("5m 0s")).toBeInTheDocument();
    expect(screen.getByText("48.2k tokens · nothing left the machine")).toBeInTheDocument();
  });

  it("draws an em dash where the runs cannot answer a tile", () => {
    show({ runs: [run({ state: "running", durationMs: null, tokensUsed: null })] });

    // Success rate, median and run time all have no reading here; runs today does.
    expect(screen.getAllByText(MISSING).length).toBeGreaterThanOrEqual(3);
    expect(screen.getByText("no run has reached a verdict yet")).toBeInTheDocument();
  });
});

describe("the chart", () => {
  it("draws one column per day in the range, with its run count on it", () => {
    show({ runs: [run(), run()], range: 7 });

    expect(screen.getByText("Runs per day")).toBeInTheDocument();
    expect(screen.getByTitle("20: 2 runs")).toBeInTheDocument();
    // Seven columns, six of them idle — the gaps are the information.
    expect(screen.getAllByTitle(/: \d+ runs?$/)).toHaveLength(7);
    expect(screen.getAllByTitle(/: 0 runs$/)).toHaveLength(6);
  });

  it("names all four segments in the legend, including the two the export omits", () => {
    show();
    for (const label of ["Completed", "Failed", "Cancelled", "In progress"]) {
      expect(screen.getAllByText(label).length).toBeGreaterThanOrEqual(1);
    }
  });
});

describe("the table", () => {
  it("draws every cell of a run from its own record", () => {
    show({
      runs: [
        run({ title: "Fix stream tail", filesChanged: 7, tokensUsed: 4_200, durationMs: 60_000 }),
      ],
    });

    const row = rows()[0];
    expect(row).toBeDefined();
    const cells = within(row as HTMLElement);
    expect(cells.getByText("Fix stream tail")).toBeInTheDocument();
    expect(cells.getByText("Completed")).toBeInTheDocument();
    // A tier, not a model name — nothing in the contract carries one.
    expect(cells.getByText("Local model")).toBeInTheDocument();
    expect(cells.getByText("1m 00s")).toBeInTheDocument();
    expect(cells.getByText("+7")).toBeInTheDocument();
    expect(cells.getByText("4.2k")).toBeInTheDocument();
    expect(cells.getByText("70.0")).toBeInTheDocument();
    expect(cells.getByText("4 min ago")).toBeInTheDocument();
    // Where the export drew a branch. Eight hex digits of the run's own id.
    expect(cells.getByText("4e7c1a01")).toBeInTheDocument();
  });

  it("draws an em dash for the files a failed run did not commit", () => {
    show({ runs: [run({ state: "failed", filesChanged: 0 })] });

    const row = rows()[0];
    expect(row).toBeDefined();
    // `filesChanged` arrives at its schema default on the wire, so "0" here would be a claim the
    // run finished cleanly having changed nothing.
    expect(within(row as HTMLElement).getByText(MISSING)).toBeInTheDocument();
    expect(within(row as HTMLElement).getByText("Failed")).toBeInTheDocument();
  });

  it("draws a cancelled run in its own state, not as a failure", () => {
    show({ runs: [run({ state: "cancelled" })] });

    const row = rows()[0];
    expect(row).toBeDefined();
    expect(within(row as HTMLElement).getByText("Cancelled")).toBeInTheDocument();
    // Grey, not red: a run the user stopped did not go wrong.
    expect(within(row as HTMLElement).getByText("Cancelled").className).toContain("text-text-3");
  });

  it("reports the whole list's length even when it only renders a window of it", () => {
    const many = Array.from({ length: 1000 }, (_, i) =>
      run({ startedAt: new Date(NOW - i * MINUTE).toISOString() }),
    );
    show({ runs: many, range: 30 });

    const table = screen.getByRole("table", { name: "Recent runs" });
    expect(table).toHaveAttribute("aria-rowcount", "1000");
    // jsdom measures every element as 0×0, so the virtualizer's window is tiny here. That is the
    // point of the assertion: the count must come from the data, not from what is mounted.
    expect(rows().length).toBeLessThan(1000);
    expect(screen.getByText("1000 loaded")).toBeInTheDocument();
  });

  it("renders every row below the virtualization threshold", () => {
    show({ runs: Array.from({ length: 12 }, () => run()) });
    expect(rows()).toHaveLength(12);
  });

  it("opens a past run from its chevron, run id and title in hand", () => {
    const onOpenRun = vi.fn();
    act(() => {
      patchActivity({ runs: [run()] });
    });
    render(<Activity now={NOW} onOpenRun={onOpenRun} />);

    /* It was inert, with a title saying a reopened run needs its transcript rebuilt from the diary.
       `reopenAgentChat` does exactly that — `GET /v1/agent/diary?runId=…` — so the chevron is a real
       control, and the title now says what it does rather than why it cannot. */
    const open = screen.getByRole("button", { name: /^Open / });
    expect(open).toHaveAttribute("title", expect.stringContaining("rebuilt from the run diary"));

    fireEvent.click(open);
    expect(onOpenRun).toHaveBeenCalledWith(
      expect.stringContaining("4e7c1a0"),
      expect.any(String),
    );
  });
});

describe("the search box", () => {
  it("filters the rows by title through `lib/session-query`'s rule", () => {
    act(() => {
      patchActivity({
        runs: [run({ title: "Rebuild the stream tail" }), run({ title: "Fix worktree cleanup" })],
      });
    });
    render(<Activity now={NOW} />);
    expect(rows()).toHaveLength(2);

    fireEvent.change(screen.getByRole("textbox", { name: "Search runs" }), {
      target: { value: "worktree" },
    });
    /* `matchesSearch` is the Sessions screen's own rule, widened to the two fields it reads so a run row
       satisfies it. A second substring check here would be the drift the module exists to prevent. */
    expect(rows()).toHaveLength(1);
  });
});

describe("the controls", () => {
  it("cycles the range and always names the one in force", () => {
    show({ range: 30 });

    const chip = screen.getByRole("button", { name: /Last 30 days/ });
    fireEvent.click(chip);
    expect(actions.cycleRange).toHaveBeenCalledTimes(1);
  });

  it("sends each filter chip its own id and marks the selected one", () => {
    show({ filter: "failed" });

    const chips = screen
      .getAllByRole("button")
      .filter((el) => ["All", "Completed", "Failed", "Cancelled"].includes(el.textContent ?? ""));
    expect(chips).toHaveLength(4);

    for (const chip of chips) {
      const pressed = chip.getAttribute("aria-pressed");
      expect(pressed).toBe(chip.textContent === "Failed" ? "true" : "false");
    }

    fireEvent.click(chips[3] as HTMLElement);
    expect(actions.setFilter).toHaveBeenCalledWith("cancelled");
  });

  it("announces the sort direction and toggles it", () => {
    show({ sort: "newest" });

    fireEvent.click(screen.getByRole("button", { name: "Sorted newest first" }));
    expect(actions.toggleSort).toHaveBeenCalledTimes(1);

    act(() => {
      patchActivity({ sort: "oldest" });
    });
    expect(screen.getByRole("button", { name: "Sorted oldest first" })).toBeInTheDocument();
  });

  it("exports at the clock the screen is drawn at, so the file matches the rows", () => {
    show();

    fireEvent.click(screen.getByRole("button", { name: /Export CSV/ }));
    expect(actions.exportCsv).toHaveBeenCalledWith(NOW);
  });

  it("names the file it last wrote", () => {
    show({ exported: "/home/me/proj/zoc-activity.csv" });
    expect(screen.getByRole("button", { name: /Export CSV/ }).getAttribute("title")).toContain(
      "/home/me/proj/zoc-activity.csv",
    );
  });
});
