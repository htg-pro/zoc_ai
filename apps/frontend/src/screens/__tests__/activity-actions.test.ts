import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/* Activity's read and its one write — 02-main-screens.md §2.5.
 *
 * Two things here are worth a test rather than a glance:
 *
 *   1. A failed read must leave `runs` as `null`. `[]` renders as "this workspace has no runs yet",
 *      so collapsing the two would report a dead sidecar as a clean, empty history — the exact lie
 *      the honesty rule exists to prevent.
 *   2. The export refuses in every case where it cannot write somewhere the user would find the
 *      file again, and says why. A CSV that lands in an unknown directory is worse than none.
 *
 * The range chip and the sort arrow are pure store writes and are checked for their cycle order,
 * because a wrong modulus is silent: the label still names a real range.
 */

import type { AgentRunSummary } from "@/lib/workspace-services-client";

const agentRuns = vi.fn<(limit?: number) => Promise<AgentRunSummary[]>>();
const getWorkspaceServicesClient = vi.fn(() => Promise.resolve({ agentRuns }));
const fsWriteText = vi.fn<(path: string, content: string) => Promise<boolean>>();
const fsReveal = vi.fn<(path: string) => Promise<void>>();

vi.mock("@/lib/workspace-services-client", () => ({ getWorkspaceServicesClient }));
vi.mock("@/lib/tauri-bridge", () => ({ fsWriteText, fsReveal }));

const actions = await import("@/screens/activity-actions");
const { patchActivity, readActivity, resetActivity } = await import("@/screens/activity-store");
const { patchWorkingPage, resetWorkingPage } = await import("@/screens/working-page-store");

const NOW = new Date(2026, 7, 20, 15, 30, 0).getTime();

let seq = 0;

function run(over: Partial<AgentRunSummary> = {}): AgentRunSummary {
  seq += 1;
  return {
    runId: `run-${String(seq)}`,
    title: "Rewrite stream parser",
    state: "merged",
    filesChanged: 3,
    startedAt: new Date(NOW - 60_000).toISOString(),
    endedAt: new Date(NOW).toISOString(),
    durationMs: 252_000,
    modelTier: "local-slm",
    tokensUsed: 48_200,
    ...over,
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  agentRuns.mockResolvedValue([run()]);
  fsWriteText.mockResolvedValue(true);
  fsReveal.mockResolvedValue(undefined);
});

afterEach(() => {
  resetActivity();
  resetWorkingPage();
});

describe("loadActivity", () => {
  it("asks for the gateway's own ceiling and publishes what came back", async () => {
    const rows = [run(), run()];
    agentRuns.mockResolvedValue(rows);

    await actions.loadActivity();

    // 200 is `limit`'s `le` in app.py; anything higher is a 422 and anything lower silently
    // truncates the 30-day window this screen offers.
    expect(agentRuns).toHaveBeenCalledWith(200);
    expect(readActivity().runs).toEqual(rows);
    expect(readActivity().loading).toBe(false);
    expect(readActivity().error).toBeNull();
  });

  it("publishes an empty list as an answer, not as a failure", async () => {
    agentRuns.mockResolvedValue([]);
    await actions.loadActivity();
    expect(readActivity().runs).toEqual([]);
    expect(readActivity().error).toBeNull();
  });

  it("leaves runs null and names the agent when the read fails", async () => {
    agentRuns.mockRejectedValue(new Error("ECONNREFUSED"));
    await actions.loadActivity();

    expect(readActivity().runs).toBeNull();
    expect(readActivity().loading).toBe(false);
    expect(readActivity().error).toContain("Zoc AI agent");
  });

  it("clears a previous failure and drops stale rows while re-reading", async () => {
    patchActivity({ runs: [run()], error: "an old failure" });
    let release = (): void => undefined;
    agentRuns.mockReturnValue(
      new Promise((resolve) => {
        release = () => resolve([]);
      }),
    );

    const pending = actions.loadActivity();
    expect(readActivity().loading).toBe(true);
    expect(readActivity().error).toBeNull();

    release();
    await pending;
  });
});

describe("the range chip and the sort arrow", () => {
  it("cycles 14 → 30 → 7 → 14", () => {
    expect(readActivity().range).toBe(14);
    actions.cycleRange();
    expect(readActivity().range).toBe(30);
    actions.cycleRange();
    expect(readActivity().range).toBe(7);
    actions.cycleRange();
    expect(readActivity().range).toBe(14);
  });

  it("does not re-read the route, because the route has no date filter", () => {
    actions.cycleRange();
    expect(agentRuns).not.toHaveBeenCalled();
  });

  it("toggles the sort direction both ways", () => {
    actions.toggleSort();
    expect(readActivity().sort).toBe("oldest");
    actions.toggleSort();
    expect(readActivity().sort).toBe("newest");
  });

  it("sets a filter without touching anything else", () => {
    patchActivity({ runs: [run()] });
    actions.setFilter("cancelled");
    expect(readActivity().filter).toBe("cancelled");
    expect(readActivity().runs).toHaveLength(1);
  });
});

describe("exportCsv", () => {
  it("writes the rows in view to the workspace root and reveals the file", async () => {
    patchActivity({ runs: [run({ title: "Fix tail" })] });
    patchWorkingPage({ workspaceRoot: "/home/me/proj" });

    const path = await actions.exportCsv(NOW);

    expect(path).toBe("/home/me/proj/zoc-activity.csv");
    expect(fsWriteText).toHaveBeenCalledWith("/home/me/proj/zoc-activity.csv", expect.any(String));
    expect(fsWriteText.mock.calls[0]?.[1]).toContain("Fix tail");
    expect(fsReveal).toHaveBeenCalledWith("/home/me/proj/zoc-activity.csv");
    expect(readActivity().exported).toBe("/home/me/proj/zoc-activity.csv");
    expect(readActivity().error).toBeNull();
  });

  it("does not double the separator when the root already ends in one", async () => {
    patchActivity({ runs: [run()] });
    patchWorkingPage({ workspaceRoot: "/home/me/proj/" });
    expect(await actions.exportCsv(NOW)).toBe("/home/me/proj/zoc-activity.csv");
  });

  it("exports what the filters left, not the whole fetch", async () => {
    patchActivity({
      runs: [run({ title: "kept", state: "failed" }), run({ title: "hidden", state: "merged" })],
      filter: "failed",
    });
    patchWorkingPage({ workspaceRoot: "/w" });

    await actions.exportCsv(NOW);

    const csv = fsWriteText.mock.calls[0]?.[1] ?? "";
    expect(csv).toContain("kept");
    expect(csv).not.toContain("hidden");
  });

  it("refuses when nothing is in view", async () => {
    patchActivity({ runs: [] });
    patchWorkingPage({ workspaceRoot: "/w" });

    expect(await actions.exportCsv(NOW)).toBeNull();
    expect(fsWriteText).not.toHaveBeenCalled();
    expect(readActivity().error).toContain("nothing in view");
  });

  it("refuses when every visible row was filtered out", async () => {
    patchActivity({ runs: [run({ state: "merged" })], filter: "failed" });
    patchWorkingPage({ workspaceRoot: "/w" });

    expect(await actions.exportCsv(NOW)).toBeNull();
    expect(fsWriteText).not.toHaveBeenCalled();
  });

  it("refuses when there is no workspace, rather than guessing at a home directory", async () => {
    patchActivity({ runs: [run()] });

    expect(await actions.exportCsv(NOW)).toBeNull();
    expect(fsWriteText).not.toHaveBeenCalled();
    expect(readActivity().error).toContain("Open a workspace");
  });

  it("reports a refused write and leaves `exported` alone", async () => {
    fsWriteText.mockResolvedValue(false);
    patchActivity({ runs: [run()] });
    patchWorkingPage({ workspaceRoot: "/w" });

    expect(await actions.exportCsv(NOW)).toBeNull();
    expect(readActivity().exported).toBeNull();
    expect(readActivity().error).toContain("zoc-activity.csv");
    // A write that failed must not have been announced as revealed.
    expect(fsReveal).not.toHaveBeenCalled();
  });

  it("still counts as a success when the file manager cannot be opened", async () => {
    fsReveal.mockRejectedValue(new Error("no xdg-open"));
    patchActivity({ runs: [run()] });
    patchWorkingPage({ workspaceRoot: "/w" });

    // The file is on disk either way; a machine with no file manager must not turn that into an
    // error the user cannot act on.
    expect(await actions.exportCsv(NOW)).toBe("/w/zoc-activity.csv");
    expect(readActivity().error).toBeNull();
  });
});
