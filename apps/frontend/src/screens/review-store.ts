/**
 * Review Diff's state and every number its surface claims — 02-main-screens.md §2.4.
 *
 * ## The screen is a selection, not a set of writes
 *
 * This is the fact the drawing hides and everything here follows from. A reviewed run is an *isolated*
 * run: `run_pipeline.py` only emits a `review` frame when `review_changes` was set, which is also the
 * only branch that made a worktree, and it then **blocks** in `_review_and_maybe_apply` on one call to
 * `_wait_for_review_decision`. Nothing has touched the user's tree yet, and the gateway — not us —
 * copies the accepted files out, through an `AtomicFileTransaction`, followed by a
 * `git_checkpoint(root, "zoc: pre-run checkpoint")`.
 *
 * So "Keep file" writes nothing to disk. It puts a path in `accepted_paths`, and the whole screen
 * resolves to exactly one `POST /v1/agent/decision` with `{kind:"review", decision, acceptedPaths}`.
 * That is why there is no `applyPatch` call in the actions module: a second writer racing the
 * gateway's transaction is how you get half-applied edits and no checkpoint.
 *
 * One decision, once — the waiter is a one-shot, so `settled` retires the buttons afterwards the same
 * way §2.3 retires an answered approval.
 *
 * ## Where this departs from the drawing, and why
 *
 * | Drawn | Here | Reason |
 * |---|---|---|
 * | `run #4182` | `run 4e7c1a02` | the id is the gateway's uuid; a short prefix is the honest form |
 * | `unstaged` badge | `+18 −6`, or `changed on disk` | nothing is staged — the edits are in a worktree |
 * | `hunk 2 of 3` | `3 hunks` | no hunk is "current": the body scrolls, it has no cursor |
 * | "Keep hunk / Revert hunk" | inert, with a title | `accepted_paths` is path-level; see below |
 * | inline comment thread | **not drawn** | no comment producer exists anywhere in the gateway |
 * | `Ln 16, Col 1` | **not drawn** | a read-only diff has no caret to report |
 * | `Spaces: 2` | **not drawn** | no indent producer is read on this path |
 * | `LF` | derived from the diff bytes | `\r\n` in the payload is a real observation |
 * | `UTF-8` | drawn as a constant | the gateway decoded it as UTF-8 to make the diff at all |
 * | three row states | four | a reverted file is not "pending"; it has been decided against |
 *
 * ### Why per-hunk keep cannot exist
 *
 * `_copy_review_paths` copies whole file bytes from the isolated workspace. The decision carries paths
 * and nothing else, and the gateway validates them against the emitted diff. Accepting one hunk of a
 * file would mean sending back a *modified* diff, which the protocol has no field for. Drawn, inert,
 * and titled with that reason — the same treatment §2.3 gives a model switcher mid-run.
 */

import { create } from "zustand";

import { parseUnifiedDiff, type DiffLine } from "@/lib/diff-utils";
import { basename, dirname } from "@/lib/paths";
import type { AgentEvents } from "@zoc-studio/shared-types";
import { MISSING } from "@/screens/overview-loader";

export type ReviewFile = AgentEvents.ReviewFile;
export type ReviewValidation = AgentEvents.ReviewValidation;

/** What the user decided about one file. Absent from the record means undecided. */
export type Verdict = "kept" | "reverted";

/** The queue row's right-hand label. `open` is the row the popup is showing. */
export type RowState = "open" | "reviewed" | "reverted" | "pending";

export type DiffView = "unified" | "split";

export interface ReviewData {
  /** The newest `review` frame's files, in the order the gateway emitted them. */
  files: readonly ReviewFile[];
  /** The blocked run the decision is posted against. */
  runId: string | null;
  /** The run's model label, for the header's right-hand mono line. */
  model: string | null;
  /** R12.7's pre-run checkpoint, carried so a later undo has an anchor to name. */
  checkpointId: string | null;
  validation: ReviewValidation | null;
  /** Index into `files`. Clamped by `selectRow`, so it always addresses a row or nothing. */
  selected: number;
  verdicts: Readonly<Record<string, Verdict>>;
  /**
   * Paths whose real target no longer hashes to the frame's `baseHash` (R12.7).
   *
   * The gateway overwrites the target with the worktree's bytes, so a drifted file means the user's
   * own later edit is about to be lost. Surfaced as a badge rather than a block: it is their call.
   */
  drifted: readonly string[];
  /** Whether the diff popup is up. */
  open: boolean;
  view: DiffView;
  /** The popup's `maximize` toggle — pure view state, which is why it lives here and not in CSS. */
  maximized: boolean;
  submitting: boolean;
  /** The one decision, once posted. The gateway's waiter accepts exactly one. */
  settled: "apply" | "discard" | null;
  error: string | null;
}

const EMPTY: ReviewData = {
  files: [],
  runId: null,
  model: null,
  checkpointId: null,
  validation: null,
  selected: 0,
  verdicts: {},
  drifted: [],
  open: false,
  view: "unified",
  maximized: false,
  submitting: false,
  settled: null,
  error: null,
};

const useReviewStore = create<ReviewData>(() => EMPTY);

export function useReview(): ReviewData {
  return useReviewStore();
}

export function patchReview(patch: Partial<ReviewData>): void {
  useReviewStore.setState(patch);
}

export function readReview(): ReviewData {
  return useReviewStore.getState();
}

export function resetReview(): void {
  useReviewStore.setState(EMPTY, true);
}

// ── Derivations ────────────────────────────────────────────────────────────

/** The queue header's "3 files · 42 additions · 11 deletions". */
export function queueSummary(files: readonly ReviewFile[]): string {
  if (files.length === 0) return MISSING;
  const adds = files.reduce((sum, file) => sum + file.adds, 0);
  const dels = files.reduce((sum, file) => sum + file.dels, 0);
  const noun = files.length === 1 ? "file" : "files";
  return `${files.length} ${noun} · ${adds} additions · ${dels} deletions`;
}

/**
 * The header's right-hand "run 4e7c1a02 · qwen3-coder-30b".
 *
 * Eight characters of the uuid rather than the export's `#4182`: there is no run *number* anywhere in
 * the system, and inventing one would be a number with no producer. Eight hex digits is what `git`
 * settled on for the same problem and is enough to match against a log line.
 */
export function runLabel(runId: string | null, model: string | null): string {
  const run = runId === null ? MISSING : `run ${runId.slice(0, 8)}`;
  return `${run} · ${model ?? MISSING}`;
}

/** A row's delta, with the export's U+2212 minus rather than a hyphen. */
export function deltaText(adds: number, dels: number): string {
  return `+${adds} −${dels}`;
}

/** Which of the four labels a row wears. Selection wins, because that is what "open" means. */
export function rowState(
  index: number,
  data: Pick<ReviewData, "files" | "selected" | "verdicts" | "open">,
): RowState {
  const path = data.files[index]?.path;
  if (path === undefined) return "pending";
  if (data.open && index === data.selected) return "open";
  const verdict = data.verdicts[path];
  if (verdict === "kept") return "reviewed";
  if (verdict === "reverted") return "reverted";
  return "pending";
}

/**
 * The decision's `acceptedPaths`.
 *
 * Kept files only, in the frame's own order. An undecided file is *not* accepted: the gateway rejects
 * an `apply` with an empty list, so a user who kept nothing gets the discard path, which is the same
 * outcome and the honest name for it.
 */
export function acceptedPaths(
  files: readonly ReviewFile[],
  verdicts: Readonly<Record<string, Verdict>>,
): string[] {
  return files.filter((file) => verdicts[file.path] === "kept").map((file) => file.path);
}

/** The nav row's "File 1 of 3". `MISSING` with no files, never "0 of 0". */
export function filePosition(selected: number, count: number): string {
  if (count === 0) return MISSING;
  return `File ${Math.min(selected, count - 1) + 1} of ${count}`;
}

/** The nav row's "Next: stream.ts", or nothing when this is the last file. */
export function nextFileLabel(files: readonly ReviewFile[], selected: number): string | null {
  const next = files[selected + 1];
  return next === undefined ? null : `Next: ${basename(next.path)}`;
}

/** The "Keep all 3 files" button. Counts every file, kept or not — it decides all of them. */
export function keepAllLabel(count: number): string {
  return `Keep all ${count} ${count === 1 ? "file" : "files"}`;
}

/** The popup header's second line: the directory, then how many hunks the diff has. */
export function fileSubtitle(file: ReviewFile | undefined): string {
  if (file === undefined) return MISSING;
  const hunks = parseUnifiedDiff(file.diff).hunks.length;
  const count = `${hunks} ${hunks === 1 ? "hunk" : "hunks"}`;
  // `ReviewFile.path` is workspace-relative, so a file at the root has no directory at all —
  // `dirname` would answer "/" for it, which reads as an absolute path that does not exist.
  return file.path.includes("/") ? `${dirname(file.path)} · ${count}` : count;
}

/** The queue row's dimmed directory. Empty for a file at the workspace root. */
export function fileDirectory(path: string): string {
  return path.includes("/") ? dirname(path) : "";
}

/**
 * The popup header's badge.
 *
 * Not the export's "unstaged", which would be a claim about the user's index that is false twice over:
 * the edits are in a worktree the index has never seen, and this run has not written to their tree at
 * all. Drift wins the slot when it applies, because it is the one thing here that can cost work.
 */
export function fileBadge(file: ReviewFile | undefined, drifted: readonly string[]): string {
  if (file === undefined) return MISSING;
  if (drifted.includes(file.path)) return "changed on disk";
  return deltaText(file.adds, file.dels);
}

/**
 * The footer's language label, from the extension.
 *
 * A lookup rather than a detector: the only consumer is a 27px status line, and a wrong guess there is
 * worse than `—`. Extensions absent from the table say `—` rather than an uppercased suffix, which
 * would dress "XYZ" up as a language name.
 */
const LANGUAGES: Readonly<Record<string, string>> = {
  ts: "TypeScript",
  tsx: "TypeScript",
  js: "JavaScript",
  jsx: "JavaScript",
  mjs: "JavaScript",
  cjs: "JavaScript",
  py: "Python",
  rs: "Rust",
  go: "Go",
  json: "JSON",
  md: "Markdown",
  css: "CSS",
  html: "HTML",
  toml: "TOML",
  yml: "YAML",
  yaml: "YAML",
  sh: "Shell",
  sql: "SQL",
};

export function languageOf(path: string): string {
  const name = basename(path);
  const dot = name.lastIndexOf(".");
  if (dot <= 0) return MISSING;
  return LANGUAGES[name.slice(dot + 1).toLowerCase()] ?? MISSING;
}

/**
 * The footer's `LF` / `CRLF`, observed in the payload rather than assumed.
 *
 * The diff is the only bytes of the file this screen ever sees, so this reports what the *diff* uses.
 * That is the same line ending the gateway will write, since it copies the worktree file whole.
 */
export function lineEnding(diff: string): "LF" | "CRLF" {
  return diff.includes("\r\n") ? "CRLF" : "LF";
}

/**
 * One flat row list for the diff body: hunk headers and lines interleaved, in file order.
 *
 * Flat because the body is virtualized and a virtualizer indexes a single list — a nested
 * hunks→lines render would have to flatten anyway, one hunk boundary at a time, at every scroll
 * event. `hunk` carries its ordinal so the header can say which one it is without a second pass.
 */
export type DiffRow =
  | { kind: "hunk"; header: string; hunk: number }
  | { kind: "line"; line: DiffLine; hunk: number };

export function diffRows(diff: string): DiffRow[] {
  const rows: DiffRow[] = [];
  parseUnifiedDiff(diff).hunks.forEach((hunk, index) => {
    // A diff with no `@@` at all parses to one headerless hunk; drawing an empty header band for it
    // would invent a boundary the payload does not have.
    if (hunk.header !== "") rows.push({ kind: "hunk", header: hunk.header, hunk: index });
    for (const line of hunk.lines) rows.push({ kind: "line", line, hunk: index });
  });
  return rows;
}
