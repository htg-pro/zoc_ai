import { afterEach, describe, expect, it } from "vitest";

/* Activity's derivations — 02-main-screens.md §2.5.
 *
 * Every number this screen draws is computed here, so this is where the honesty rule is actually
 * enforceable. The cases that carry weight are the awkward ones:
 *
 *   - `null` versus `[]`, which is the difference between "the gateway is down" and "you have not
 *     run anything yet". Collapsing them would draw a confident `0` over a dead sidecar.
 *   - a run with no verdict yet, which must not be counted in a success-rate denominator — a rate
 *     that sagged every time a run started would be read as a regression.
 *   - a run with an unparseable `startedAt`, which `read_run_history` tolerates and this screen
 *     cannot place: it may not silently land in a bucket or move a percentage.
 *   - the CSV formula guard, because a run title can come from agent-authored `summary` text.
 *
 * `NOW` is built with the local `Date` constructor rather than parsed from a UTC string, because
 * every window here is local-midnight based and a UTC literal would make the range boundaries pass
 * or fail depending on the machine's zone. Mid-August also keeps every arithmetic day 24h long in
 * the zones that shift, so "6 days ago" is the day the calendar says.
 */

import type { AgentRunSummary } from "@/lib/workspace-services-client";
import {
  filesText,
  inRange,
  kpis,
  loadedLabel,
  median,
  modelText,
  patchActivity,
  rangeStart,
  readActivity,
  relativeWhen,
  resetActivity,
  runRef,
  runsPerDay,
  toCsv,
  tokensPerSecond,
  visibleRuns,
  type ActivityData,
} from "@/screens/activity-store";
import { MISSING } from "@/lib/format-elapsed";

const NOW = new Date(2026, 7, 20, 15, 30, 0).getTime();
const DAY = 86_400_000;
const MINUTE = 60_000;

/** Local midnight `days` before today, computed the way a calendar would rather than by subtraction. */
function midnight(daysAgo: number): number {
  const at = new Date(NOW);
  at.setDate(at.getDate() - daysAgo);
  at.setHours(0, 0, 0, 0);
  return at.getTime();
}

let seq = 0;

function run(over: Partial<AgentRunSummary> = {}): AgentRunSummary {
  seq += 1;
  return {
    runId: `run-${String(seq)}0000000-abcd`,
    title: "Rewrite stream parser",
    state: "merged",
    filesChanged: 3,
    startedAt: new Date(NOW - 2 * MINUTE).toISOString(),
    endedAt: new Date(NOW).toISOString(),
    durationMs: 252_000,
    modelTier: "local-slm",
    tokensUsed: 48_200,
    ...over,
  };
}

/** The store with `runs` published, everything else default. */
function data(
  runs: readonly AgentRunSummary[] | null,
  over: Partial<ActivityData> = {},
): ActivityData {
  return { ...readActivity(), runs, ...over };
}

afterEach(resetActivity);

describe("the store itself", () => {
  it("starts with nothing read and a 14-day window", () => {
    const initial = readActivity();
    expect(initial.runs).toBeNull();
    expect(initial.range).toBe(14);
    expect(initial.filter).toBe("all");
    expect(initial.sort).toBe("newest");
    expect(initial.exported).toBeNull();
  });

  it("patches one field without clearing the others", () => {
    patchActivity({ runs: [run()] });
    patchActivity({ filter: "failed" });
    expect(readActivity().runs).toHaveLength(1);
    expect(readActivity().filter).toBe("failed");
  });
});

describe("windowing", () => {
  it("covers `range` days including today", () => {
    // 7 days back from the 20th is the 14th, not the 13th: the range includes today.
    expect(rangeStart(7, NOW)).toBe(new Date(2026, 7, 14, 0, 0, 0).getTime());
    expect(rangeStart(30, NOW)).toBe(new Date(2026, 6, 22, 0, 0, 0).getTime());
  });

  it("includes a run at the exact boundary and excludes the millisecond before it", () => {
    const edge = rangeStart(7, NOW);
    const rows = inRange(
      [
        run({ startedAt: new Date(edge).toISOString() }),
        run({ startedAt: new Date(edge - 1).toISOString() }),
      ],
      7,
      NOW,
    );
    expect(rows).toHaveLength(1);
    expect(Date.parse(rows[0]?.startedAt ?? "")).toBe(edge);
  });

  it("drops a run whose stamp cannot be parsed rather than dating it now", () => {
    expect(inRange([run({ startedAt: "not a date" })], 14, NOW)).toEqual([]);
  });

  it("filters, then sorts, and treats `cancelled` as its own state", () => {
    const merged = run({ state: "merged", startedAt: new Date(NOW - 3 * DAY).toISOString() });
    const failed = run({ state: "failed", startedAt: new Date(NOW - 2 * DAY).toISOString() });
    const cancelled = run({ state: "cancelled", startedAt: new Date(NOW - DAY).toISOString() });
    const all = [merged, failed, cancelled];

    expect(visibleRuns(data(all, { filter: "completed" }), NOW)).toEqual([merged]);
    expect(visibleRuns(data(all, { filter: "failed" }), NOW)).toEqual([failed]);
    expect(visibleRuns(data(all, { filter: "cancelled" }), NOW)).toEqual([cancelled]);

    expect(visibleRuns(data(all), NOW).map((r) => r.state)).toEqual([
      "cancelled",
      "failed",
      "merged",
    ]);
    expect(visibleRuns(data(all, { sort: "oldest" }), NOW).map((r) => r.state)).toEqual([
      "merged",
      "failed",
      "cancelled",
    ]);
  });

  it("does not mutate the published list while sorting it", () => {
    const rows = [
      run({ startedAt: new Date(NOW - DAY).toISOString() }),
      run({ startedAt: new Date(NOW - 3 * DAY).toISOString() }),
    ];
    const published = Object.freeze([...rows]);
    // Frozen because `visibleRuns` sorts in place; if it ever sorts the store's own array this
    // throws instead of quietly reordering state React has already rendered.
    expect(() => visibleRuns(data(published), NOW)).not.toThrow();
    expect(published[0]).toBe(rows[0]);
  });

  it("reports rows loaded, and an em dash when nothing was read", () => {
    expect(loadedLabel(0, null)).toBe(MISSING);
    expect(loadedLabel(0, [])).toBe("0 loaded");
    expect(loadedLabel(12, [run()])).toBe("12 loaded");
  });

  it("shows no rows at all when the read never landed", () => {
    expect(visibleRuns(data(null), NOW)).toEqual([]);
  });
});

describe("KPIs", () => {
  /** `id → [value, delta]`, which is all four tiles in one assertable shape. */
  function tiles(over: Partial<ActivityData>): Record<string, [string, string]> {
    const out: Record<string, [string, string]> = {};
    for (const tile of kpis(data(over.runs ?? null, over), NOW))
      out[tile.id] = [tile.value, tile.delta];
    return out;
  }

  it("draws an em dash for every reading when the read failed", () => {
    const t = tiles({ runs: null });
    expect(t.runs).toEqual([MISSING, "not read yet"]);
    expect(t.success?.[0]).toBe(MISSING);
    expect(t.median?.[0]).toBe(MISSING);
    expect(t.runtime?.[0]).toBe(MISSING);
  });

  it("draws a real zero when the route answered with no runs", () => {
    const t = tiles({ runs: [] });
    // The distinction the whole screen turns on: `[]` is a reading, `null` is not.
    expect(t.runs?.[0]).toBe("0");
    expect(t.runs?.[1]).toBe("0 over the last 14 days");
    // Still an em dash: with nothing decided there is no rate to state.
    expect(t.success?.[0]).toBe(MISSING);
  });

  it("counts today by start, not by end", () => {
    const runs = [
      // Started yesterday, ended today. It belongs to yesterday.
      run({ startedAt: new Date(midnight(1) + 23 * 3_600_000).toISOString() }),
      run({ startedAt: new Date(NOW - MINUTE).toISOString() }),
    ];
    expect(tiles({ runs }).runs?.[0]).toBe("1");
  });

  it("keeps runs with no verdict out of the success-rate denominator", () => {
    const runs = [
      run({ state: "merged" }),
      run({ state: "merged" }),
      run({ state: "merged" }),
      run({ state: "failed" }),
      run({ state: "running" }),
      run({ state: "review" }),
    ];
    // 3 of 4 decided, not 3 of 6 — a fresh run must not read as a failure.
    expect(tiles({ runs }).success).toEqual(["75%", "1 failed, 0 cancelled"]);
  });

  it("counts a cancelled run against the rate but names it separately", () => {
    const runs = [run({ state: "merged" }), run({ state: "cancelled" })];
    expect(tiles({ runs }).success).toEqual(["50%", "0 failed, 1 cancelled"]);
  });

  it("states the sample behind the median instead of a week-over-week change", () => {
    const runs = [
      run({ durationMs: 60_000 }),
      run({ durationMs: 300_000 }),
      run({ durationMs: null }),
    ];
    // Two durations, median 180s. The null one is not read as a zero-length run.
    expect(tiles({ runs }).median).toEqual(["3m 0s", "median of 2 runs"]);
  });

  it("says so when no run reported a duration", () => {
    expect(tiles({ runs: [run({ durationMs: null })] }).median).toEqual([
      MISSING,
      "no run reported a duration",
    ]);
  });

  it("sums today's wall time and tokens, and checks the locality claim", () => {
    const runs = [
      run({ durationMs: 600_000, tokensUsed: 40_000 }),
      run({ durationMs: 300_000, tokensUsed: 8_200 }),
    ];
    expect(tiles({ runs }).runtime).toEqual(["15m 0s", "48.2k tokens · nothing left the machine"]);
  });

  it("stops claiming privacy the moment a run used a remote tier", () => {
    const runs = [run({ modelTier: "local-slm" }), run({ modelTier: "cloud" })];
    expect(tiles({ runs }).runtime?.[1]).toContain("1 used a remote model");
  });

  it("does not claim privacy for a run whose tier was never recorded", () => {
    expect(tiles({ runs: [run({ modelTier: null })] }).runtime?.[1]).toContain("1 of unknown tier");
  });

  it("reports no run time when today's runs all lack a duration", () => {
    const runs = [run({ durationMs: null, tokensUsed: null, modelTier: "local-slm" })];
    expect(tiles({ runs }).runtime).toEqual([MISSING, "nothing left the machine"]);
  });
});

describe("median", () => {
  it("is null for nothing, the middle for an odd count, the mean of two for an even one", () => {
    expect(median([])).toBeNull();
    expect(median([5])).toBe(5);
    expect(median([9, 1, 5])).toBe(5);
    expect(median([1, 2, 3, 10])).toBe(2.5);
  });
});

describe("runsPerDay", () => {
  it("returns one bucket per day in the range, oldest first, including empty ones", () => {
    const days = runsPerDay([run()], 7, NOW);
    expect(days).toHaveLength(7);
    expect(days[0]?.at).toBe(midnight(6));
    expect(days[6]?.at).toBe(midnight(0));
    expect(days[6]?.label).toBe("20");
    // Six idle days kept: a gap in the chart is information.
    expect(days.slice(0, 6).every((d) => d.total === 0)).toBe(true);
  });

  it("splits a day's runs across all four segments", () => {
    const at = new Date(midnight(1) + 10 * 3_600_000).toISOString();
    const days = runsPerDay(
      [
        run({ state: "merged", startedAt: at }),
        run({ state: "failed", startedAt: at }),
        run({ state: "cancelled", startedAt: at }),
        run({ state: "running", startedAt: at }),
        run({ state: "review", startedAt: at }),
      ],
      7,
      NOW,
    );
    const day = days.find((d) => d.at === midnight(1));
    expect(day).toMatchObject({ completed: 1, failed: 1, cancelled: 1, open: 2, total: 5 });
  });

  it("scales the tallest day to the plot and keeps a single run visible", () => {
    const busy = new Date(midnight(1) + 3_600_000).toISOString();
    const quiet = new Date(midnight(2) + 3_600_000).toISOString();
    const days = runsPerDay(
      [...Array.from({ length: 60 }, () => run({ startedAt: busy })), run({ startedAt: quiet })],
      7,
      NOW,
    );
    expect(days.find((d) => d.at === midnight(1))?.heights.completed).toBe(116);
    // 116/60 rounds to 2px, which is invisible. The floor is what keeps the day on the chart.
    expect(days.find((d) => d.at === midnight(2))?.heights.completed).toBe(3);
  });

  it("gives an empty day zero height rather than the minimum segment", () => {
    const days = runsPerDay([], 7, NOW);
    expect(days.every((d) => d.heights.completed === 0 && d.heights.failed === 0)).toBe(true);
  });

  it("ignores runs outside the range and runs with an unusable stamp", () => {
    const days = runsPerDay(
      [run({ startedAt: new Date(NOW - 40 * DAY).toISOString() }), run({ startedAt: "" })],
      7,
      NOW,
    );
    expect(days.reduce((sum, d) => sum + d.total, 0)).toBe(0);
  });

  it("draws an empty chart, not a crash, when the read failed", () => {
    expect(runsPerDay(null, 14, NOW)).toHaveLength(14);
  });
});

describe("row cells", () => {
  it("shortens the run id to git's own prefix length", () => {
    expect(runRef("4e7c1a02-9f3b-4c1e-a1b2-c3d4e5f60718")).toBe("4e7c1a02");
  });

  it("reports files only for a run that committed", () => {
    expect(filesText(run({ state: "merged", filesChanged: 7 }))).toBe("+7");
    // A clean run that touched nothing is a reading, so it is a zero.
    expect(filesText(run({ state: "merged", filesChanged: 0 }))).toBe("0");
    // `filesChanged` arrives at its schema default for a run that never reached `done`, so a
    // number here would be an invented count of work that was rolled back.
    expect(filesText(run({ state: "failed", filesChanged: 0 }))).toBe(MISSING);
    expect(filesText(run({ state: "running", filesChanged: 4 }))).toBe(MISSING);
  });

  it("computes a rate only when both halves were measured", () => {
    expect(tokensPerSecond(run({ tokensUsed: 4200, durationMs: 60_000 }))).toBe("70.0");
    expect(tokensPerSecond(run({ tokensUsed: null }))).toBe(MISSING);
    expect(tokensPerSecond(run({ durationMs: null }))).toBe(MISSING);
    // No division by zero for a run that began and ended in the same millisecond.
    expect(tokensPerSecond(run({ durationMs: 0 }))).toBe(MISSING);
  });

  it("names a tier, never a model", () => {
    expect(modelText(run({ modelTier: "local-slm" }))).toBe("Local model");
    expect(modelText(run({ modelTier: "cloud" }))).toBe("Cloud model");
    expect(modelText(run({ modelTier: null }))).toBe(MISSING);
    expect(modelText(run({ modelTier: "qwen3-coder-30b" }))).toBe(MISSING);
  });

  it("ages a stamp coarsely and never negatively", () => {
    expect(relativeWhen(new Date(NOW - 30_000).toISOString(), NOW)).toBe("just now");
    expect(relativeWhen(new Date(NOW - 4 * MINUTE).toISOString(), NOW)).toBe("4 min ago");
    expect(relativeWhen(new Date(NOW - 3 * 3_600_000).toISOString(), NOW)).toBe("3 h ago");
    expect(relativeWhen(new Date(NOW - 2 * DAY).toISOString(), NOW)).toBe("2 d ago");
    // A diary written on a machine whose clock is ahead reads "just now", not "-5 min ago".
    expect(relativeWhen(new Date(NOW + 5 * MINUTE).toISOString(), NOW)).toBe("just now");
    expect(relativeWhen("whenever", NOW)).toBe(MISSING);
  });
});

describe("toCsv", () => {
  it("writes raw values a spreadsheet can compute with", () => {
    const csv = toCsv([
      run({
        runId: "abc",
        title: "Fix tail",
        state: "merged",
        filesChanged: 2,
        startedAt: "2026-08-20T10:00:00.000Z",
        endedAt: "2026-08-20T10:04:12.000Z",
        durationMs: 252_000,
        modelTier: "local-slm",
        tokensUsed: 48_200,
      }),
    ]);
    const [head, row] = csv.trimEnd().split("\n");
    expect(head).toBe(
      "runId,state,title,modelTier,startedAt,endedAt,durationMs,filesChanged,tokensUsed",
    );
    expect(row).toBe(
      "abc,merged,Fix tail,local-slm,2026-08-20T10:00:00.000Z,2026-08-20T10:04:12.000Z,252000,2,48200",
    );
  });

  it("leaves a cell blank rather than writing a zero nobody measured", () => {
    const csv = toCsv([
      run({
        state: "failed",
        filesChanged: 0,
        durationMs: null,
        tokensUsed: null,
        modelTier: null,
      }),
    ]);
    // Trailing empties are real columns: a sum over filesChanged must not gain a row.
    expect(csv.trimEnd().split("\n")[1]?.endsWith(",,,")).toBe(true);
  });

  it("quotes a title with a comma, a quote or a newline in it", () => {
    const csv = toCsv([run({ title: 'Fix "tail", again\nplease' })]);
    expect(csv).toContain('"Fix ""tail"", again\nplease"');
  });

  it("defangs a title that would run as a formula", () => {
    // A title falls back to agent-authored summary text, which a prompt-injected repo file can
    // steer — and `=WEBSERVICE(...)` fires the moment the sheet opens.
    for (const lead of ["=", "+", "-", "@"]) {
      expect(toCsv([run({ title: `${lead}WEBSERVICE("http://x")` })])).toContain(
        `"'${lead}WEBSERVICE(""http://x"")"`,
      );
    }
  });

  it("emits a header even with no rows, so an empty export is still a valid file", () => {
    expect(toCsv([]).trimEnd().split("\n")).toHaveLength(1);
  });
});
