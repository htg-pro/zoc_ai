/**
 * The Overview's real aggregate — 02-main-screens.md §2.1.
 *
 * What is worth testing here is not the arithmetic, it is the *honesty* rule: a
 * value with no producer must reach the screen as "—", never as "0". That failure
 * mode is silent and plausible — `String(0)` type-checks, the tile renders, and the
 * user reads a fabricated measurement — so `toOverviewData` is a pure function
 * precisely so it can be pinned here without four services running.
 */

import { describe, expect, it } from "vitest";

import type { AgentRunSummary } from "@/lib/workspace-services-client";
import { MISSING, toOverviewData } from "@/screens/overview-loader";
import type { OverviewFacts } from "@/screens/overview-loader";
import type { Session } from "@zoc-studio/shared-types";

/** Noon on a fixed local day, so "+N today" is not a clock race. */
const NOW = new Date(2026, 7, 20, 12, 0, 0).getTime();
const HOUR = 3_600_000;

function session(overrides: Partial<Session> = {}): Session {
  return {
    id: "s1",
    title: "A session",
    status: "active",
    pinned: false,
    workspace_root: "/work",
    created_at: new Date(NOW - HOUR).toISOString(),
    updated_at: new Date(NOW).toISOString(),
    messages: [],
    tool_calls: [],
    ...overrides,
  };
}

function run(overrides: Partial<AgentRunSummary> = {}): AgentRunSummary {
  return {
    runId: "r1",
    title: "Rewrite stream parser",
    state: "merged",
    filesChanged: 3,
    startedAt: new Date(NOW - HOUR).toISOString(),
    endedAt: new Date(NOW).toISOString(),
    durationMs: 252_000,
    modelTier: "local-slm",
    tokensUsed: null,
    ...overrides,
  };
}

/** Every read failed or has no producer — the shape the honesty rule is about. */
const NOTHING: OverviewFacts = {
  sessions: null,
  runs: null,
  modelState: null,
  residentModel: null,
  mcpServers: null,
  instructionSources: null,
};

const stat = (data: ReturnType<typeof toOverviewData>, id: string) => {
  const found = data.stats.find((entry) => entry.id === id);
  if (found === undefined) throw new Error(`no stat ${id}`);
  return found;
};

const row = (data: ReturnType<typeof toOverviewData>, page: string) => {
  const found = data.customizations.find((entry) => entry.page === page);
  if (found === undefined) throw new Error(`no customization ${page}`);
  return found;
};

describe("Feature: 02-main-screens §2.1, the Overview aggregate: a gap is an em dash", () => {
  it("draws every unproducible value as '—' rather than as zero", () => {
    const data = toOverviewData(NOTHING, NOW);

    // The one assertion this file exists for. "0" here would tell the user there
    // are no sessions, no runs and no model, when the truth is that nothing was
    // read. Four tiles, four em dashes.
    for (const id of ["sessions", "models", "tokens", "runs"]) {
      expect(stat(data, id).value, `${id} must not read as a measurement`).toBe(MISSING);
    }
    for (const entry of data.customizations) {
      expect(entry.count, `${entry.page} has no reader`).toBe(MISSING);
    }
    expect(data.runs).toEqual([]);
  });

  it("keeps 'Tokens today' blank even when every other read succeeded", () => {
    // There is no daily token bucket anywhere in this system: the only counter is
    // an `estimate_tokens` character heuristic accumulated for the whole workspace.
    // So this tile is an em dash by construction, not by a failed read, and it must
    // not start reporting a number because the rest of the screen filled in.
    const data = toOverviewData(
      { ...NOTHING, sessions: [session()], runs: [run()], mcpServers: 5 },
      NOW,
    );
    expect(stat(data, "tokens").value).toBe(MISSING);
    expect(stat(data, "sessions").value).toBe("1");
  });

  it("separates 'no rule files' from 'never asked'", () => {
    // Zero is a legitimate reading here — a workspace really can have no rules —
    // and it must survive as "0" while a null stays "—". Collapsing the two is the
    // mirror image of the bug above.
    expect(row(toOverviewData({ ...NOTHING, instructionSources: 0 }, NOW), "instructions").count) //
      .toBe("0");
    expect(row(toOverviewData(NOTHING, NOW), "instructions").count).toBe(MISSING);
  });
});

describe("Feature: 02-main-screens §2.1, the Overview aggregate: what each read means", () => {
  it("counts open sessions, not archived ones, and dates the delta by local day", () => {
    const data = toOverviewData(
      {
        ...NOTHING,
        sessions: [
          session({ id: "a", status: "active" }),
          session({ id: "b", status: "idle" }),
          session({ id: "c", status: "closed" }),
          // Yesterday: open, so it counts toward the tile, but not toward "today".
          session({ id: "d", created_at: new Date(NOW - 30 * HOUR).toISOString() }),
        ],
      },
      NOW,
    );

    expect(stat(data, "sessions").value).toBe("3");
    expect(stat(data, "sessions").delta).toBe("+3 today");
  });

  it("reads 'Models loaded' as 0 or 1 and names the model instead of its VRAM", () => {
    // 0-or-1 is not a simplification: `llamacpp_status` returns the pool's single
    // `primary()`, and the renderer never passes `keep_resident`, so a load always
    // evicts. A second resident model is unreachable from this app.
    const ready = toOverviewData(
      { ...NOTHING, modelState: "ready", residentModel: "qwen3-coder-30b" },
      NOW,
    );
    expect(stat(ready, "models").value).toBe("1");
    // Per-model VRAM has no producer at all, so the delta must never look like a
    // memory figure — the design's "11.4 GB VRAM" was invented.
    expect(stat(ready, "models").delta).toBe("qwen3-coder-30b");
    expect(stat(ready, "models").delta).not.toMatch(/GB/);

    const starting = toOverviewData({ ...NOTHING, modelState: "starting" }, NOW);
    expect(stat(starting, "models").value).toBe("0");
    expect(stat(starting, "models").delta).toBe("starting…");
  });

  it("counts a run as completed only once it has a verdict", () => {
    const data = toOverviewData(
      {
        ...NOTHING,
        runs: [
          run({ runId: "1", state: "merged" }),
          run({ runId: "2", state: "failed" }),
          run({ runId: "3", state: "review" }),
          run({ runId: "4", state: "running" }),
        ],
      },
      NOW,
    );

    // `running` is in flight and `review` is parked on a person. Counting either
    // would make the tile climb the moment a run starts and never settle.
    expect(stat(data, "runs").value).toBe("2");
    expect(stat(data, "runs").delta).toBe("1 need review");
  });

  it("renders a run row's tier where the design wanted a model name", () => {
    const data = toOverviewData({ ...NOTHING, runs: [run({ durationMs: 252_000 })] }, NOW);
    const [first] = data.runs;

    expect(first.id).toBe("r1");
    expect(first.duration).toBe("4m 12s");
    // The diary records `modelTier` and no event in the contract carries a model
    // name, so this column cannot say "qwen3-coder-30b" — and inferring it from
    // whatever is resident now would misattribute a run from last week.
    expect(first.model).toBe("Local model");
    expect(first.state).toBe("merged");
  });

  it("renders a row whose timestamps were unusable, rather than dropping it", () => {
    // `durationMs` is null when the gateway could not parse a `ts` — a torn diary
    // line. The run still happened, so the row stays and loses only its duration.
    const data = toOverviewData(
      { ...NOTHING, runs: [run({ durationMs: null, modelTier: null })] },
      NOW,
    );
    expect(data.runs).toHaveLength(1);
    expect(data.runs[0].duration).toBe(MISSING);
    expect(data.runs[0].model).toBe(MISSING);
  });

  it("draws at most the five rows the screen has room for", () => {
    const many = Array.from({ length: 9 }, (_, index) => run({ runId: `r${String(index)}` }));
    expect(toOverviewData({ ...NOTHING, runs: many }, NOW).runs).toHaveLength(5);
  });

  it("keeps the customization rows in the design's order so the grid cannot reflow", () => {
    const data = toOverviewData({ ...NOTHING, mcpServers: 5 }, NOW);
    expect(data.customizations.map((entry) => entry.page)).toEqual([
      "agents",
      "skills",
      "instructions",
      "hooks",
      "mcp-servers",
      "extensions",
      "tools",
    ]);
    expect(row(data, "mcp-servers").count).toBe("5");
  });
});
