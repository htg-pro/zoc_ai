/**
 * The Overview's real aggregate — 02-main-screens.md §2.1, wired.
 *
 * `fixtures/overview.ts` draws what the design pack drew. This module replaces it
 * with what the machine can actually answer, and the interesting part of the job
 * was deciding what it *cannot*: there is no `GET /overview`, so the screen is
 * four independent reads folded together, and several of the design's numbers have
 * no producer anywhere in this system.
 *
 * ## The rule every mapping below obeys
 *
 * A value with no producer arrives as `MISSING` ("—"), never as `"0"`. The screen
 * draws zero as a reading — "Tokens today: 0" says the user burned no tokens,
 * which is a claim — and an em dash as "not measured", which is the truth. This is
 * the whole reason the loader is a separate module with a test: the temptation is
 * to default a gap to zero because it type-checks.
 *
 * ## What is real
 *
 * - **Active sessions** — `listSessions()`, counting everything not `closed`.
 *   `+N today` compares `created_at` against the local day, which is exact.
 * - **Runs completed / need review / the five rows** — `agentRuns()`, folded from
 *   `.zocai/session_diary.jsonl` by the gateway's `run_history`.
 * - **Tokens today** — the same read. Every ReAct iteration mirrors a `budget`
 *   frame carrying the run's cumulative `tokensUsed`, and `run_history` folds the
 *   highest one onto the run row, so today's runs sum to a real figure. This tile
 *   used to be an em dash on the grounds that no daily bucket exists — true of
 *   `ProjectMemory.total_tokens_used`, which is a cumulative character heuristic
 *   for the whole workspace, and false of the diary. See §2.5's Activity screen,
 *   which is what went looking for the producer.
 * - **Models loaded** — `llamacppStatus()`. Honestly only ever 0 or 1: the pool's
 *   `primary()` returns one server, the renderer never passes `keep_resident`, so
 *   a load always evicts, and `resident_ids()` is `#[cfg(test)]`.
 * - **MCP Servers** — `fetchMcpServers().length`.
 * - **Instructions** — `getProjectRules(sessionId).sources.length`.
 *
 * ## What is not, and why it is an em dash rather than a number
 *
 * - **A run's model name** — the diary records `modelTier` and no event in the
 *   contract carries a model name. Naming whatever is resident *now* would
 *   attribute today's model to a run from last week.
 * - **Per-model VRAM** (the design's "11.4 GB VRAM" under Models loaded) — no
 *   producer in any language: no RSS read, no `/proc/<pid>/status`, no
 *   `nvidia-smi --query-compute-apps`, and no memory field on `LlamaServerStatus`.
 *   Only whole-GPU used VRAM exists, and attributing that to the model is wrong
 *   twice over, because the shipped `llama-server` is CPU-only off macOS. The
 *   delta names the resident model instead, which is real.
 * - **Agents, Skills, Hooks, Extensions, Tools** — no reader. `.zoc/` holds only
 *   `worktrees/ provenance.jsonl settings.json mcp.json rules/ instructions.md`;
 *   none of the 95 Tauri commands, 30 gateway routes or 20 runtime routes lists
 *   an agent, a skill or a hook. Tools *could* be counted from the runtime's
 *   `/v1/tools`, but that list silently omits MCP tools until something has
 *   warmed the registry, so on a cold Overview it reports an understated number —
 *   worse than no number. The Tools settings page (phase 05) needs the real list
 *   anyway; the count comes with it.
 *
 * ## The starved-feed caveat
 *
 * `GET /v1/sessions` and `GET /v1/agent/runs` are both live, and both are likely
 * to answer `[]` on a real machine right now: the mounted Chat_Surface does not
 * create a gateway Session, and `run_history` folds a diary that only a gateway
 * run writes. `[]` is a truthful answer — "this workspace has no recorded sessions"
 * — so it renders as `0`, not as `MISSING`. The two are kept apart deliberately:
 * `0` means the route answered and there is nothing, `MISSING` means nobody asked
 * or the read failed. Collapsing them would hide a dead sidecar behind a plausible
 * zero, which is the single most misleading thing this screen could do.
 */

import { runDuration } from "@/lib/agent-runs";
import { compactCount, MISSING } from "@/lib/format-elapsed";
import { fetchMcpServers, MCP_BACKGROUND_MAX_AGE_MS } from "@/lib/mcp-client";
import { llamacppStatus } from "@/lib/tauri-bridge";
import { getWorkspaceServicesClient } from "@/lib/workspace-services-client";
import type { AgentRunSummary, WorkspaceServicesClient } from "@/lib/workspace-services-client";
import { publishOverview } from "@/screens/overview-store";
import type { Customization, OverviewData, RunSummary, StatCard } from "@/screens/overview-store";
import type { Session } from "@zoc-studio/shared-types";

/**
 * What the screen draws where there is nothing to draw.
 *
 * Defined in `lib/format-elapsed` and re-exported here, where it was written and where fifteen
 * modules still name it. It moved because the compact formatters live next to it and this module
 * needs one of them — see that file's header.
 */
export { MISSING };

/** Rows in the design's order, so the grid does not reflow between loads. */
const CUSTOMIZATION_ROWS: readonly { page: Customization["page"]; label: string }[] = [
  { page: "agents", label: "Agents" },
  { page: "skills", label: "Skills" },
  { page: "instructions", label: "Instructions" },
  { page: "hooks", label: "Hooks" },
  { page: "mcp-servers", label: "MCP Servers" },
  { page: "extensions", label: "Extensions" },
  { page: "tools", label: "Tools" },
];

/**
 * The four reads, each already reduced to what a tile needs.
 *
 * `null` on a field means "this read failed or has no producer" and always
 * becomes `MISSING`. That is why every field is nullable rather than defaulted:
 * a default here is how a zero reaches the screen dressed as a measurement.
 */
export interface OverviewFacts {
  sessions: readonly Session[] | null;
  runs: readonly AgentRunSummary[] | null;
  /** `null` when the supervisor could not be reached; `"stopped"` is an answer. */
  modelState: "stopped" | "starting" | "ready" | "error" | null;
  residentModel: string | null;
  mcpServers: number | null;
  instructionSources: number | null;
}

/** Local-day midnight, for the "+N today" delta. */
export function startOfToday(now: number): number {
  const date = new Date(now);
  date.setHours(0, 0, 0, 0);
  return date.getTime();
}

/**
 * Human duration from the route's `durationMs`.
 *
 * Reuses `runDuration`'s arithmetic by handing it a span starting at zero — the
 * formatter's only real input is an elapsed millisecond count, which is why its
 * parameter was widened to the two timestamps rather than a whole `TrackedRun`.
 */
export function durationText(ms: number | null): string {
  if (ms === null) return MISSING;
  return runDuration({ startedAt: 0, endedAt: Math.max(0, ms) }, 0);
}

/**
 * The tier the run actually ran on, in the screen's voice.
 *
 * This column is drawn where the design put a model name. It reads a tier because
 * that is what was recorded — see the module header.
 */
export function tierText(tier: string | null): string {
  switch (tier) {
    case "local-slm":
      return "Local model";
    case "edge":
      return "Edge model";
    case "cloud":
      return "Cloud model";
    default:
      return MISSING;
  }
}

/** Fold the four reads into the shape the screen renders. */
export function toOverviewData(facts: OverviewFacts, now: number): OverviewData {
  const open = facts.sessions?.filter((session) => session.status !== "closed") ?? null;
  const since = startOfToday(now);
  const createdToday =
    facts.sessions?.filter((session) => Date.parse(session.created_at) >= since).length ?? null;

  // "Completed" is a run that reached a verdict. A `running` row is in flight and
  // a `review` row is parked on a person: counting either as completed would make
  // the tile climb the moment a run starts. A `cancelled` row is not a completion
  // either — the user stopped it, so the work it was doing never landed.
  const finished = facts.runs?.filter((run) => run.state === "merged" || run.state === "failed");
  const awaiting = facts.runs?.filter((run) => run.state === "review").length;

  /* Tokens today, from `BudgetEvent.tokensUsed` folded per run by the gateway's
   * `run_history`. This tile said MISSING for as long as it existed, on the
   * grounds that no daily bucket exists — true of `ProjectMemory.total_tokens_used`,
   * which is a cumulative character heuristic, but not of the diary: every ReAct
   * iteration mirrors a `budget` frame carrying the run's real cumulative count, and
   * a run is stamped with when it started. So the bucket is derivable after all.
   *
   * `null` and `0` stay distinct. A run that never reached the loop has no budget
   * frame and reports no count; summing those as zero would claim the models were
   * asked for nothing today. Only runs that actually counted contribute, and the
   * tile is MISSING when none of today's did. */
  const todaysCounts = facts.runs
    ?.filter((run) => Date.parse(run.startedAt) >= since)
    .map((run) => run.tokensUsed)
    .filter((count): count is number => count !== null);
  const tokensToday =
    todaysCounts === undefined || todaysCounts.length === 0
      ? null
      : todaysCounts.reduce((sum, count) => sum + count, 0);

  const stats: StatCard[] = [
    {
      id: "sessions",
      label: "Active sessions",
      value: open === null ? MISSING : String(open.length),
      delta: createdToday === null || createdToday === 0 ? "" : `+${String(createdToday)} today`,
    },
    {
      id: "models",
      label: "Models loaded",
      value: facts.modelState === null ? MISSING : facts.modelState === "ready" ? "1" : "0",
      // Not VRAM: see the header. The model's own name is the honest companion,
      // and "starting" is worth saying because the tile still reads 0 during it.
      delta:
        facts.modelState === "ready"
          ? (facts.residentModel ?? "")
          : facts.modelState === "starting"
            ? "starting…"
            : "",
    },
    {
      id: "tokens",
      label: "Tokens today",
      value: compactCount(tokensToday),
      delta:
        tokensToday === null
          ? "not counted yet"
          : `across ${String(todaysCounts?.length ?? 0)} runs`,
    },
    {
      id: "runs",
      label: "Runs completed",
      value: finished === undefined ? MISSING : String(finished.length),
      delta: awaiting === undefined || awaiting === 0 ? "" : `${String(awaiting)} need review`,
    },
  ];

  const runs: RunSummary[] =
    facts.runs?.slice(0, 5).map((run) => ({
      id: run.runId,
      title: run.title,
      model: tierText(run.modelTier),
      duration: durationText(run.durationMs),
      state: run.state,
    })) ?? [];

  const counts: Partial<Record<Customization["page"], number | null>> = {
    "mcp-servers": facts.mcpServers,
    instructions: facts.instructionSources,
  };
  const customizations: Customization[] = CUSTOMIZATION_ROWS.map((row) => {
    const count = counts[row.page];
    return { ...row, count: count == null ? MISSING : String(count) };
  });

  return { stats, runs, customizations };
}

/** A read that must not take the whole screen down with it. */
export async function orNull<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch {
    // Deliberately swallowed: four independent services, and any one of them
    // being down should blank its own tile, not throw away the other three.
    // A blanked tile is legible ("—"); a failed load is a screen of nothing.
    return null;
  }
}

/** `getProjectRules` needs a live session, and 404s without one. */
async function readInstructions(
  client: WorkspaceServicesClient,
  sessions: readonly Session[] | null,
): Promise<number | null> {
  const session = sessions?.find((entry) => entry.status !== "closed");
  if (session === undefined) return null;
  // ponytail: one shot on mount, never polled. The gateway answers this with a
  // full `os.walk` of the workspace plus a read of up to 200 rule files at 256KB
  // each, uncached. Move it behind a cache before anything refreshes it.
  const rules = await orNull(() => client.getProjectRules(session.id));
  return rules?.sources.length ?? null;
}

/**
 * Read every producer once and publish.
 *
 * Sessions are awaited first because the instructions read needs a session id;
 * everything else runs concurrently, so the screen's slowest tile is the slowest
 * single service rather than the sum of four.
 */
let overviewGeneration = 0;

/** Invalidate reads from a previous workspace or a screen loader that has been disposed. */
export function invalidateOverview(): void {
  overviewGeneration += 1;
}

/** Clear the previous workspace's rows while the next workspace's producers are being read. */
export function clearOverview(now = Date.now()): void {
  invalidateOverview();
  publishOverview(
    toOverviewData(
      {
        sessions: null,
        runs: null,
        modelState: null,
        residentModel: null,
        mcpServers: null,
        instructionSources: null,
      },
      now,
    ),
  );
}

export async function loadOverview(now = Date.now()): Promise<OverviewData> {
  const generation = ++overviewGeneration;
  const client = await orNull(getWorkspaceServicesClient);
  const sessions = client === null ? null : await orNull(() => client.listSessions());

  const [runs, model, mcpServers, instructionSources] = await Promise.all([
    client === null ? null : orNull(() => client.agentRuns()),
    orNull(llamacppStatus),
    // The runtime's view, not the gateway's cheaper in-memory one: the gateway
    // seeds every configured server "stopped" until something spawns it, so its
    // count is right and its statuses lie — and §2.x's Connections panel needs the
    // statuses from this same call, so one reader serves both.
    //
    // The warning that used to sit here — "this GET runs a full `control.refresh()`, which reconciles
    // peers; do not put it behind a timer without a cache" — was already being ignored by
    // `shell/connections.ts`'s 10 s poll. `fetchMcpServers` has the cache now, so this tile takes a
    // background-age answer: a count of configured servers does not need a reconciliation of its own,
    // and on a cold start the status bar's first pass and this one now share a single request.
    orNull(async () => (await fetchMcpServers(MCP_BACKGROUND_MAX_AGE_MS)).length),
    client === null ? null : readInstructions(client, sessions),
  ]);

  const data = toOverviewData(
    {
      sessions,
      runs,
      // `llamacppStatus` resolves to null when the command fails *and* the
      // supervisor's `state` is optional on older shells, where `running` is the
      // only signal. Both collapse to the same four-state answer here.
      modelState: model === null ? null : (model.state ?? (model.running ? "ready" : "stopped")),
      residentModel: model?.loaded_model_id ?? null,
      mcpServers,
      instructionSources,
    },
    now,
  );
  if (generation === overviewGeneration) publishOverview(data);
  return data;
}
