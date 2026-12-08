/**
 * Activity & Runs — state and every number its surface claims (02-main-screens.md §2.5).
 *
 * ## One read answers this whole screen
 *
 * `GET /v1/agent/runs?limit=` is the only producer. The gateway folds it out of
 * `.zocai/session_diary.jsonl` in `run_history.summarize_runs`, so every row, every KPI and every
 * chart bar here is a projection of the same list — there is no `/activity`, no per-day aggregate
 * endpoint and no cost ledger. That is why the derivations live in this module rather than in the
 * component: they are the interesting part of the screen and each one is a claim that has to be
 * checkable.
 *
 * ## What the export draws that the diary cannot answer
 *
 * | Drawn | Here | Reason |
 * |---|---|---|
 * | `GPU time today` | **Run time today** | no GPU-utilisation producer exists anywhere in the system, and the shipped `llama-server` is CPU-only off macOS. Wall time is what the diary records. |
 * | `+18% vs last week` | `N in the last 14 days` | `limit ≤ 200` means the fetched window can be truncated, and a percentage against a truncated bucket is a fabricated figure. The sample size is the honest companion. |
 * | `−22s vs last week` | `median of N runs` | same reason, and the export's `trending-down` glyph is a direction claim with no second bucket to compare against. |
 * | `142 total` | `N loaded` | the route caps at 200 and reports no total, so "total" is a claim it cannot support. |
 * | `qwen3-coder-30b` | `Local model` / `Edge model` / `Cloud model` | the diary records `modelTier`, and no event in the contract carries a model *name*. Naming whatever is resident now would attribute today's model to a run from last week. |
 * | `zoc/fix-stream-tail` | the shortened `runId` | nothing in the event contract carries a branch. |
 * | `Last 14 days ▾` | a chip that **cycles** 7 → 14 → 30 | the route has no date filter, so the range is applied client-side over the fetched window; a menu with one honest option is a menu for nothing. |
 * | two chart segments | four | `cancelled` is a real diary outcome since the gateway learned to record it, and a run still open is a run the day had. A bar that omitted either would undercount a day while calling itself "Runs per day". |
 *
 * There are no `Needs review` or `Running` filter chips, matching the export's four. Both states are
 * visible under `All`, and the route into a parked run is the Overview's "need review" tile, which
 * goes somewhere this screen cannot: the Review Diff surface.
 *
 * ## Why filters and sort are store state and not URL state
 *
 * §2.5's acceptance line asks for URL state. There is no URL: the seven screens of 02-main-screens
 * are sidebar selections inside one frameless Tauri window with no address bar, and the hash router
 * that exists is dev-only (`#/dev/*`) and stays that way — see `screens/nav.ts`. Store state is the
 * same thing minus a bar nobody can see: it survives navigating away and back, which is what the
 * acceptance criterion is actually for.
 *
 * ## The honesty rule, restated for this screen
 *
 * `runs: null` means the read never happened or failed. `runs: []` means the route answered and this
 * workspace has no recorded runs — which is the likely answer on a fresh machine, because only a
 * gateway agent run writes to the diary. The first renders `—`, the second renders `0`. Collapsing
 * them would hide a dead sidecar behind a plausible zero.
 */

import { create } from "zustand";

import { compactCount, compactElapsed, MISSING } from "@/lib/format-elapsed";
import { matchesSearch } from "@/lib/session-query";
import type { AgentRunSummary } from "@/lib/workspace-services-client";
import { startOfToday, tierText } from "@/screens/overview-loader";

/** The export's four chips. `all` includes the two states no chip is drawn for. */
export type RunFilter = "all" | "completed" | "failed" | "cancelled";

/** What the range chip cycles through. Applied client-side over the fetched window. */
export type RangeDays = 7 | 14 | 30;

export type SortDir = "newest" | "oldest";

export interface ActivityData {
  /** `null` until the read lands. `[]` is an answer — see the module header. */
  runs: readonly AgentRunSummary[] | null;
  loading: boolean;
  error: string | null;
  range: RangeDays;
  filter: RunFilter;
  sort: SortDir;
  /** The header's search box. Matched by `lib/session-query`'s rule, not a second one. */
  search: string;
  /** Where the last CSV was written, so the header can name the file it made. */
  exported: string | null;
}

const EMPTY: ActivityData = {
  runs: null,
  loading: false,
  error: null,
  range: 14,
  filter: "all",
  sort: "newest",
  search: "",
  exported: null,
};

const useActivityStore = create<ActivityData>(() => EMPTY);

export function useActivity(): ActivityData {
  return useActivityStore();
}

export function patchActivity(patch: Partial<ActivityData>): void {
  useActivityStore.setState(patch);
}

export function readActivity(): ActivityData {
  return useActivityStore.getState();
}

export function resetActivity(): void {
  useActivityStore.setState(EMPTY, true);
}

const DAY_MS = 86_400_000;

/** The gateway's own ceiling (`limit` is `ge=1, le=200`). Asking for more is a 422. */
export const ACTIVITY_LIMIT = 200;

// ── Windowing ──────────────────────────────────────────────────────────────

/**
 * Local midnight of the oldest day the range covers.
 *
 * `range` days *including today*, which is what the export's fourteen bars from 05 to 18 draw. Local
 * rather than UTC because the user's "today" is the one on their wall.
 */
export function rangeStart(range: RangeDays, now: number): number {
  return startOfToday(now) - (range - 1) * DAY_MS;
}

/** `startedAt` as a number, or `null` when the diary's stamp was unusable. */
function startedMs(run: AgentRunSummary): number | null {
  const parsed = Date.parse(run.startedAt);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * The runs the whole screen is computed over.
 *
 * A run with an unparseable `startedAt` is dropped from the range rather than kept: it cannot be
 * placed on the chart or dated in the table, and including it in a KPI denominator would move a
 * percentage by a row nobody can see. `read_run_history` already tolerates the same junk stamp.
 */
export function inRange(
  runs: readonly AgentRunSummary[],
  range: RangeDays,
  now: number,
): AgentRunSummary[] {
  const since = rangeStart(range, now);
  return runs.filter((run) => {
    const started = startedMs(run);
    return started !== null && started >= since;
  });
}

const MATCHES: Readonly<Record<RunFilter, (run: AgentRunSummary) => boolean>> = {
  all: () => true,
  completed: (run) => run.state === "merged",
  failed: (run) => run.state === "failed",
  cancelled: (run) => run.state === "cancelled",
};

/** Range, then filter, then sort — the rows the table draws, in the order it draws them. */
export function visibleRuns(data: ActivityData, now: number): AgentRunSummary[] {
  if (data.runs === null) return [];
  const rows = inRange(data.runs, data.range, now)
    .filter(MATCHES[data.filter])
    /* `matchesSearch` reads a title and a model, which is exactly what a run row carries — so the search
     * rule is the one `lib/session-query` already owns and tests, rather than a second substring check
     * that would drift from it. `modelTier` is the run's model metadata. */
    .filter((run) => matchesSearch({ title: run.title, model: run.modelTier }, data.search));
  const direction = data.sort === "newest" ? -1 : 1;
  return rows.sort((a, b) => ((startedMs(a) ?? 0) - (startedMs(b) ?? 0)) * direction);
}

/** The table head's count. "loaded", not "total" — see the module header. */
export function loadedLabel(rows: number, runs: readonly AgentRunSummary[] | null): string {
  if (runs === null) return MISSING;
  return `${String(rows)} loaded`;
}

// ── KPIs ───────────────────────────────────────────────────────────────────

export interface Kpi {
  id: "runs" | "success" | "median" | "runtime";
  label: string;
  value: string;
  delta: string;
  /** `muted` for a delta that is context rather than a change, as the export draws `zap`. */
  muted: boolean;
}

/** Runs started since local midnight. Not `endedAt`: a run belongs to the day it began. */
function today(runs: readonly AgentRunSummary[], now: number): AgentRunSummary[] {
  const since = startOfToday(now);
  return runs.filter((run) => (startedMs(run) ?? -1) >= since);
}

/**
 * The middle value of a sorted list, averaging the two middles on an even count.
 *
 * `null` for an empty list rather than 0, which would read as "these runs took no time".
 */
export function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  return ((sorted[mid - 1] ?? 0) + (sorted[mid] ?? 0)) / 2;
}

/**
 * Where today's tokens were spent, checked rather than assumed.
 *
 * The export's "nothing left the machine" is a real claim about privacy, and the only version of it
 * worth drawing is one that goes false when a remote model was used. `modelTier` is the producer;
 * a run with no tier recorded is neither confirmed local nor confirmed remote, so it is named.
 */
function localityOf(runs: readonly AgentRunSummary[]): string {
  const remote = runs.filter((run) => run.modelTier === "edge" || run.modelTier === "cloud").length;
  if (remote > 0) return `${String(remote)} used a remote model`;
  const unknown = runs.filter((run) => run.modelTier === null).length;
  if (unknown > 0) return `${String(unknown)} of unknown tier`;
  return "nothing left the machine";
}

/**
 * The four KPI tiles, in the export's order.
 *
 * Every delta states its own sample instead of a week-over-week comparison. That is not caution: the
 * fetched window is capped at `ACTIVITY_LIMIT`, so "last week" may be a bucket that got truncated,
 * and a percentage computed against it would look precise and be wrong.
 */
export function kpis(data: ActivityData, now: number): Kpi[] {
  const runs = data.runs;
  const ranged = runs === null ? [] : inRange(runs, data.range, now);
  const todays = runs === null ? [] : today(runs, now);
  const window = `over the last ${String(data.range)} days`;

  // A verdict is what a success rate can be computed from. `running` and `review` have not reached
  // one, so counting them in the denominator would make the rate sag every time a run starts.
  const merged = ranged.filter((run) => run.state === "merged").length;
  const failed = ranged.filter((run) => run.state === "failed").length;
  const cancelled = ranged.filter((run) => run.state === "cancelled").length;
  const decided = merged + failed + cancelled;

  const durations = ranged
    .map((run) => run.durationMs)
    .filter((ms): ms is number => ms !== null && ms >= 0);
  const middle = median(durations);

  const runtime = todays
    .map((run) => run.durationMs)
    .filter((ms): ms is number => ms !== null && ms >= 0);
  const tokens = todays
    .map((run) => run.tokensUsed)
    .filter((count): count is number => count !== null);

  return [
    {
      id: "runs",
      label: "Runs today",
      value: runs === null ? MISSING : String(todays.length),
      delta: runs === null ? "not read yet" : `${String(ranged.length)} ${window}`,
      muted: false,
    },
    {
      id: "success",
      label: "Success rate",
      // MISSING rather than "0%" or "100%": with no decided run there is no rate, and either
      // constant would be a verdict on runs that have not finished.
      value: decided === 0 ? MISSING : `${String(Math.round((merged / decided) * 100))}%`,
      delta:
        decided === 0
          ? "no run has reached a verdict yet"
          : `${String(failed)} failed, ${String(cancelled)} cancelled`,
      muted: false,
    },
    {
      id: "median",
      label: "Median duration",
      value: compactElapsed(middle === null ? null : Math.round(middle)),
      delta:
        durations.length === 0
          ? "no run reported a duration"
          : `median of ${String(durations.length)} runs`,
      muted: true,
    },
    {
      id: "runtime",
      label: "Run time today",
      value:
        runtime.length === 0 ? MISSING : compactElapsed(runtime.reduce((sum, ms) => sum + ms, 0)),
      // Tokens and locality are two real readings of the same day, which is what the export's
      // "4.8M tokens · nothing left the machine" is. Both drop out when nothing counted them.
      delta:
        tokens.length === 0
          ? localityOf(todays)
          : `${compactCount(tokens.reduce((sum, n) => sum + n, 0))} tokens · ${localityOf(todays)}`,
      muted: true,
    },
  ];
}

// ── Chart ──────────────────────────────────────────────────────────────────

/** The tallest stack in the export's plot, which the scale is normalised against. */
const PLOT_H = 116;

/** Under 3px a segment is invisible, and the export's own smallest `Failed` bar is 3px. */
const MIN_SEGMENT = 3;

export interface DayBucket {
  /** Local midnight of the day, so a bar can be keyed and dated without re-deriving it. */
  at: number;
  /** The export's mono "05" — day of month, zero-padded. */
  label: string;
  completed: number;
  failed: number;
  cancelled: number;
  /** `running` + `review`: a run the day had that has not reached a verdict. */
  open: number;
  total: number;
  /** Pixel heights, in the DOM order the plot stacks them (top first). */
  heights: { failed: number; cancelled: number; open: number; completed: number };
}

/**
 * One bucket per day in the range, oldest first, including days with nothing in them.
 *
 * Empty days are kept because a gap in a bar chart is information — a week with two idle days looks
 * different from a week with two fewer bars, and dropping them would also make the axis lie about
 * how far back the range goes.
 */
export function runsPerDay(
  runs: readonly AgentRunSummary[] | null,
  range: RangeDays,
  now: number,
): DayBucket[] {
  const first = rangeStart(range, now);
  const counts = new Map<
    number,
    { completed: number; failed: number; cancelled: number; open: number }
  >();
  for (let day = 0; day < range; day += 1) {
    // Re-derived from the date rather than added as `day * DAY_MS`, so a DST change inside the range
    // does not shift every later bucket by an hour and drop runs into the wrong day.
    const at = new Date(first);
    at.setDate(at.getDate() + day);
    at.setHours(0, 0, 0, 0);
    counts.set(at.getTime(), { completed: 0, failed: 0, cancelled: 0, open: 0 });
  }

  for (const run of runs ?? []) {
    const started = startedMs(run);
    if (started === null) continue;
    const at = new Date(started);
    at.setHours(0, 0, 0, 0);
    const bucket = counts.get(at.getTime());
    if (bucket === undefined) continue;
    if (run.state === "merged") bucket.completed += 1;
    else if (run.state === "failed") bucket.failed += 1;
    else if (run.state === "cancelled") bucket.cancelled += 1;
    else bucket.open += 1;
  }

  const entries = [...counts.entries()].sort((a, b) => a[0] - b[0]);
  const tallest = Math.max(
    1,
    ...entries.map(([, c]) => c.completed + c.failed + c.cancelled + c.open),
  );
  const scale = PLOT_H / tallest;
  const px = (count: number): number =>
    count === 0 ? 0 : Math.max(MIN_SEGMENT, Math.round(count * scale));

  return entries.map(([at, c]) => ({
    at,
    label: String(new Date(at).getDate()).padStart(2, "0"),
    ...c,
    total: c.completed + c.failed + c.cancelled + c.open,
    heights: {
      failed: px(c.failed),
      cancelled: px(c.cancelled),
      open: px(c.open),
      completed: px(c.completed),
    },
  }));
}

// ── Row cells ──────────────────────────────────────────────────────────────

/** The status pill. `cancelled` is the export's own grey — a stopped run is not an error. */
export const STATUS_PILL: Readonly<
  Record<AgentRunSummary["state"], { label: string; dot: string; text: string }>
> = {
  merged: { label: "Completed", dot: "bg-add", text: "text-text-1" },
  review: { label: "Needs review", dot: "bg-warn", text: "text-warn" },
  running: { label: "Running", dot: "bg-accent", text: "text-accent" },
  failed: { label: "Failed", dot: "bg-del", text: "text-del" },
  cancelled: { label: "Cancelled", dot: "bg-text-3", text: "text-text-3" },
};

/**
 * The SESSION cell's second line, where the export drew a branch.
 *
 * Nothing in the event contract carries a branch name, so this is the run's own id — eight hex
 * digits, the same prefix length `git` settled on for the same problem, and enough to match against
 * a diary line or a log. Homed in `lib/format-elapsed` since §2.6 draws the same reference in its
 * feedback row; re-exported here so the call sites that named it on this screen still resolve.
 */
export { runRef } from "@/lib/format-elapsed";

/**
 * The FILES cell.
 *
 * `MISSING` for anything but a clean run, which is exactly what the export draws on its own Failed
 * row, and the reason is real: a run that never reached `done` has an in-flight edit count, not a
 * committed one. A `merged` run that changed nothing reports `0`, because that is a reading.
 */
export function filesText(run: AgentRunSummary): string {
  if (run.state !== "merged") return MISSING;
  return run.filesChanged > 0 ? `+${String(run.filesChanged)}` : "0";
}

/**
 * The TOK/S cell.
 *
 * Both halves come from the same run or neither does. A zero duration is dropped rather than
 * divided by — a run that started and ended inside the same millisecond has no rate to report.
 */
export function tokensPerSecond(run: AgentRunSummary): string {
  if (run.tokensUsed === null || run.durationMs === null || run.durationMs <= 0) return MISSING;
  return (run.tokensUsed / (run.durationMs / 1000)).toFixed(1);
}

/** The MODEL cell: a tier, never a name. */
export function modelText(run: AgentRunSummary): string {
  return tierText(run.modelTier);
}

/**
 * The WHEN cell's "2 min ago".
 *
 * Coarse on purpose — the export's own granularity, and the row is 96px wide. A future stamp (a
 * clock that moved backwards, or a diary written on another machine) reads "just now" rather than
 * a negative age.
 */
export function relativeWhen(iso: string, now: number): string {
  const at = Date.parse(iso);
  if (!Number.isFinite(at)) return MISSING;
  const seconds = Math.max(0, Math.round((now - at) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${String(minutes)} min ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${String(hours)} h ago`;
  return `${String(Math.round(hours / 24))} d ago`;
}

// ── Export ─────────────────────────────────────────────────────────────────

/** Columns of the CSV, in order. Raw values: a spreadsheet does its own formatting. */
const CSV_HEAD = [
  "runId",
  "state",
  "title",
  "modelTier",
  "startedAt",
  "endedAt",
  "durationMs",
  "filesChanged",
  "tokensUsed",
] as const;

/**
 * One CSV field, quoted when it has to be and defanged when it looks like a formula.
 *
 * The leading-`=` guard is not theatre. A run's title falls back to the agent's own `summary` text
 * when there was no user intent, so a repo file that steered that summary can choose the first
 * character of a cell — and `=WEBSERVICE(...)` in a cell is a live request the moment the user opens
 * the file in Excel or Sheets. Prefixing with an apostrophe is the standard mitigation and costs a
 * character no reader will notice.
 */
function csvCell(value: string | number): string {
  const text = String(value);
  const safe = /^[=+\-@\t\r]/.test(text) ? `'${text}` : text;
  return /[",\n\r]/.test(safe) ? `"${safe.replaceAll('"', '""')}"` : safe;
}

/**
 * The visible rows as CSV — what the user is looking at, not the whole fetch.
 *
 * Raw `startedAt`, `durationMs` and `tokensUsed` rather than the table's "4m 12s" and "48.2k": the
 * point of the export is to compute with, and a pretty duration is a string a spreadsheet cannot
 * sum. `filesChanged` is blank for a run that never committed, matching the table's em dash — blank
 * rather than `0`, so a sum over the column is not inflated by runs that changed nothing.
 */
export function toCsv(runs: readonly AgentRunSummary[]): string {
  const rows = runs.map((run) => [
    run.runId,
    run.state,
    run.title,
    run.modelTier ?? "",
    run.startedAt,
    run.endedAt,
    run.durationMs ?? "",
    run.state === "merged" ? run.filesChanged : "",
    run.tokensUsed ?? "",
  ]);
  return [[...CSV_HEAD], ...rows].map((cells) => cells.map(csvCell).join(",")).join("\n") + "\n";
}
