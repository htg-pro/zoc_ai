import type { Customization, OverviewData, RunSummary, StatCard } from "@/screens/overview-store";

/* The numbers `new_disgn/html/settings-screens-a.html:613` draws — the blurred
 * Overview behind every settings frame is the only place this screen exists, so
 * every value below is quoted from it rather than from 02-main-screens.md's prose.
 *
 * ## This is the fallback now, not the feed
 *
 * `screens/overview-loader.ts` publishes the real aggregate over this on mount, so
 * what remains here is the *seed* — what the store holds for the frame before the
 * four reads land, and what `overview.test.tsx` renders against. The header used to
 * claim "there is no producer for any of it", which stopped being true once the
 * gateway grew `GET /v1/agent/runs`: five of the twelve numbers are real reads now
 * (sessions, runs, models, MCP servers, instructions) and the loader draws every
 * remaining one as "—" rather than borrowing a figure from below.
 *
 * Which makes the gap between this module and the loader worth stating, because it
 * is the reason a screenshot of the app will not match a screenshot of the design:
 *
 * - **"1.28M tokens today"** has no producer and never did. The only counter is an
 *   `estimate_tokens` character heuristic accumulated for the whole workspace.
 * - **"11.4 GB VRAM"** under Models loaded is not measurable per model in any
 *   language, and the shipped `llama-server` is CPU-only off macOS anyway.
 * - **"qwen3-coder-30b"** on a run row cannot be recovered: the diary records a
 *   model *tier*, and no event in the contract carries a name.
 * - **Agents / Skills / Hooks / Extensions / Tools** have no reader at all.
 *
 * One value is deliberately not independent: "11.4 GB VRAM" is the same 11.4 the
 * status bar reads from `fixtures/runtime.ts`. Two fixtures disagreeing about the
 * VRAM in one window is the kind of detail that makes a screenshot look fake.
 */

const STAT_CARDS: StatCard[] = [
  { id: "sessions", label: "Active sessions", value: "3", delta: "+1 today" },
  { id: "models", label: "Models loaded", value: "2", delta: "11.4 GB VRAM" },
  { id: "tokens", label: "Tokens today", value: "1.28M", delta: "38 tok/s avg" },
  { id: "runs", label: "Runs completed", value: "41", delta: "6 need review" },
];

/* Five rows, newest first. `model` and `duration` are separate fields rather than
 * the drawn "qwen3-coder-30b · 4m 12s" string: both are real columns on a run, and
 * the separator is the screen's punctuation, not data. */
const RECENT_RUNS: RunSummary[] = [
  {
    id: "4182",
    title: "Rewrite stream parser",
    model: "qwen3-coder-30b",
    duration: "4m 12s",
    state: "merged",
  },
  {
    id: "4181",
    title: "Fix flaky vitest suite",
    model: "qwen3-coder-30b",
    duration: "2m 05s",
    state: "review",
  },
  {
    id: "4180",
    title: "Bump tauri to 2.4",
    model: "qwen3-coder-30b",
    duration: "48s",
    state: "running",
  },
  {
    id: "4179",
    title: "Audit MCP tool perms",
    model: "qwen3-coder-30b",
    duration: "6m 31s",
    state: "merged",
  },
  {
    id: "4178",
    title: "Split agent router",
    model: "qwen3-coder-30b",
    duration: "1m 09s",
    state: "failed",
  },
];

/* Counts are strings because one of them is not a count: the export draws Tools as
 * "18 enabled", which is the number that matters for a tool list where most entries
 * are off. Formatting six numbers to keep the seventh honest is the wrong trade.
 *
 * "Extensions" is the export's "Plugins" — see the `SettingsPage` note in
 * `screens/Overview.tsx` for why the app's word wins over the design pack's here. */
const CUSTOMIZATIONS: Customization[] = [
  { page: "agents", label: "Agents", count: "4" },
  { page: "skills", label: "Skills", count: "12" },
  { page: "instructions", label: "Instructions", count: "3" },
  { page: "hooks", label: "Hooks", count: "2" },
  { page: "mcp-servers", label: "MCP Servers", count: "5" },
  { page: "extensions", label: "Extensions", count: "3" },
  { page: "tools", label: "Tools", count: "18 enabled" },
];

export const OVERVIEW: OverviewData = {
  stats: STAT_CARDS,
  runs: RECENT_RUNS,
  customizations: CUSTOMIZATIONS,
};

/** A workspace opened for the first time: the tiles read zero and there are no runs. */
export const EMPTY_OVERVIEW: OverviewData = {
  stats: STAT_CARDS.map((stat) => ({ ...stat, value: "0", delta: "" })),
  runs: [],
  customizations: CUSTOMIZATIONS.map((row) => ({ ...row, count: "0" })),
};
