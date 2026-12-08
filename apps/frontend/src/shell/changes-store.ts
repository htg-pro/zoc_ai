/**
 * The right panel's Changes tab, from Git rather than from a fixture — 01-shell.md §1.1.
 *
 * ## What was wrong
 *
 * `fixtures/right-panel.ts` drew three files, `+126 −18`, and the commit message
 * "fix(stream): drain tail chunk on cancel". Every one of those was a literal from the design export, and
 * the Commit button called an `onCommit` prop that `AppShell` never passed — so the panel showed a
 * repository nobody had, and committing did nothing. Its own fixture header admitted the producer existed:
 * "The changes list's producer is `gitStatus` + `worktreeDiff`; both already exist on the bridge."
 *
 * ## The producers, and what each one answers
 *
 * | Drawn | Producer |
 * |---|---|
 * | file list, status letter | `git_status` — staged, unstaged, untracked and conflicts |
 * | `+N −M` per file | `git_diff`, counted from the hunk lines |
 * | header total | the sum of the rows, so the two can never disagree |
 * | branch | `git_status.branch` |
 * | Commit | `git_stage` then `git_commit`, which is a real commit |
 * | the message | the user's text, or `generateCommitMessage` from the staged diff |
 *
 * ## "No changes" and "could not read" are different answers
 *
 * `callOrNull` renders a failed command as its fallback, so a naive wiring shows "0 files changed" next to a
 * Commit button when Desktop_Core is simply not there. The state below is a union for exactly that reason:
 * `reading`, `no-repo`, `unavailable` and `ready` are four different sentences, and only the last one draws
 * a commit box.
 */

import { create } from "zustand";

import { parseUnifiedDiff } from "@/lib/diff-utils";
import {
  fsReadText,
  gitCommit,
  gitDiff,
  gitStage,
  gitStatus,
  type GitEntry,
  type GitStatus,
} from "@/lib/tauri-bridge";

/** One row of the Changes list. `added`/`removed` are `null` when no diff could be counted. */
export interface ChangedFile {
  id: string;
  status: "M" | "A" | "D";
  name: string;
  path: string;
  added: number | null;
  removed: number | null;
  /** True while the entry is only in the working tree, so Commit has to stage it first. */
  unstaged: boolean;
}

export type ChangesState =
  | { kind: "reading" }
  /** Desktop_Core did not answer. Not the same as a clean tree. */
  | { kind: "unavailable" }
  | { kind: "no-repo" }
  | {
      kind: "ready";
      branch: string | null;
      files: readonly ChangedFile[];
      conflicts: readonly string[];
      /** Set by the last commit or the last failure, so the panel can say what happened. */
      result: { ok: boolean; message: string } | null;
      committing: boolean;
      /** The generated message, when the user asked for one. */
      suggesting: boolean;
    };

const useChangesStore = create<{ state: ChangesState }>(() => ({ state: { kind: "reading" } }));

export function useChanges(): ChangesState {
  return useChangesStore((store) => store.state);
}

export function readChanges(): ChangesState {
  return useChangesStore.getState().state;
}

function patch(next: ChangesState): void {
  useChangesStore.setState({ state: next });
}

/** Only meaningful in the `ready` state; a no-op otherwise, so callers need no guard. */
function patchReady(
  update: (state: Extract<ChangesState, { kind: "ready" }>) => ChangesState,
): void {
  const current = readChanges();
  if (current.kind !== "ready") return;
  patch(update(current));
}

/**
 * The status letter a Git XY pair means for a list that is about to commit.
 *
 * Untracked is `A`: the file is not in HEAD, so the commit adds it. `D` wins over `M` because a deletion is
 * what the commit records regardless of what else the path did on the way there.
 */
function statusOf(entry: GitEntry, untracked: boolean): ChangedFile["status"] {
  if (untracked) return "A";
  const codes = `${entry.x}${entry.y}`;
  if (codes.includes("D")) return "D";
  if (codes.includes("A")) return "A";
  return "M";
}

function basename(path: string): string {
  return path.split(/[/\\]/u).filter(Boolean).pop() ?? path;
}

/** The directory the file sits in, which is what the row's second line shows. */
function parent(path: string): string {
  const parts = path.split(/[/\\]/u).filter(Boolean);
  parts.pop();
  return parts.join("/");
}

/**
 * Read the whole tab.
 *
 * One `git_status`, then one `git_diff` per changed path — sequential rather than parallel because each is a
 * `git` subprocess and a 200-file working tree would otherwise fork 200 at once. Untracked files have no
 * diff to read (`git diff` ignores them), so their addition count is the file's own line count, which is
 * exactly what the commit will record.
 */
let loadGeneration = 0;

export async function loadChanges(): Promise<void> {
  const generation = ++loadGeneration;
  const status: GitStatus | null = await gitStatus();
  if (generation !== loadGeneration) return;
  if (status === null) {
    patch({ kind: "unavailable" });
    return;
  }
  if (!status.is_repo) {
    patch({ kind: "no-repo" });
    return;
  }

  const seen = new Set<string>();
  const files: ChangedFile[] = [];
  const groups: { entries: readonly GitEntry[]; staged: boolean; untracked: boolean }[] = [
    { entries: status.staged, staged: true, untracked: false },
    { entries: status.unstaged, staged: false, untracked: false },
    { entries: status.untracked, staged: false, untracked: true },
  ];

  for (const group of groups) {
    for (const entry of group.entries) {
      // A path can be both staged and dirty. The staged row wins, because that is what a commit takes.
      if (seen.has(entry.path)) continue;
      seen.add(entry.path);
      const counts = group.untracked
        ? await newFileCounts(entry.path)
        : diffCounts(await gitDiff(entry.path, group.staged));
      if (generation !== loadGeneration) return;
      files.push({
        id: entry.path,
        status: statusOf(entry, group.untracked),
        name: basename(entry.path),
        path: parent(entry.path),
        added: counts.added,
        removed: counts.removed,
        unstaged: !group.staged,
      });
    }
  }

  patch({
    kind: "ready",
    branch: status.branch,
    files,
    conflicts: status.conflicts.map((entry) => entry.path),
    result: null,
    committing: false,
    suggesting: false,
  });
}

/**
 * `+N −M` for a tracked file, from the diff Git printed.
 *
 * `parseUnifiedDiff` is the repo's own parser — the one Review Diff renders from — so the counts here and
 * the counts on the review screen come out of the same arithmetic. An empty diff is a real `0/0`: the file
 * is listed because Git listed it, and a mode-only change genuinely has no line edits.
 */
function diffCounts(diff: string): { added: number; removed: number } {
  const parsed = parseUnifiedDiff(diff);
  return { added: parsed.adds, removed: parsed.dels };
}

/** A new file's additions are its lines. `null` when it could not be read rather than a confident `0`. */
async function newFileCounts(path: string): Promise<{ added: number | null; removed: number }> {
  const text = await fsReadText(path);
  if (text === null) return { added: null, removed: 0 };
  const lines = text.length === 0 ? 0 : text.replace(/\n$/u, "").split("\n").length;
  return { added: lines, removed: 0 };
}

/**
 * Stage everything listed, then commit.
 *
 * Staging first is what makes the button's label true: it says "Commit 3 files", and all three are in the
 * list whether Git had them staged or not. A commit that silently took only the staged subset would be the
 * worst kind of quiet difference between a label and an action.
 */
export async function commitChanges(message: string): Promise<void> {
  const current = readChanges();
  if (current.kind !== "ready" || current.committing) return;
  if (current.conflicts.length > 0) {
    patchReady((state) => ({
      ...state,
      result: {
        ok: false,
        message: "Resolve the conflicts first — a commit now would record them.",
      },
    }));
    return;
  }

  patchReady((state) => ({ ...state, committing: true, result: null }));
  try {
    const unstaged = current.files.filter((file) => file.unstaged).map((file) => file.id);
    if (unstaged.length > 0) await gitStage(unstaged);
    const hash = await gitCommit(message);
    patchReady((state) => ({
      ...state,
      committing: false,
      result: { ok: true, message: `Committed ${hash.slice(0, 7)}.` },
    }));
    // Re-read rather than assume the tree is clean: a pre-commit hook may have changed files.
    await loadChanges();
  } catch (error) {
    patchReady((state) => ({
      ...state,
      committing: false,
      result: { ok: false, message: error instanceof Error ? error.message : "The commit failed." },
    }));
  }
}

/**
 * Ask the model for a commit message from the staged diff.
 *
 * `lib/commit-message-client.ts` already does this — it stages nothing, reads `git diff --staged`, routes
 * through the active model and returns a `CommitMessageOutcome`. It had no caller in the rebuilt shell.
 * Returns the message so the panel can put it in its own textarea without this store owning draft text.
 */
export async function suggestCommitMessage(): Promise<string | null> {
  const current = readChanges();
  if (current.kind !== "ready" || current.suggesting) return null;
  patchReady((state) => ({ ...state, suggesting: true, result: null }));

  const { generateCommitMessage } = await import("@/lib/commit-message-client");
  const staged = current.files.filter((file) => !file.unstaged).map((file) => file.id);
  // Nothing staged yet: stage the list first, which is what the commit would do anyway.
  const paths = staged.length > 0 ? staged : current.files.map((file) => file.id);
  if (staged.length === 0 && paths.length > 0) {
    try {
      await gitStage(paths);
    } catch {
      /* the generator will report an empty diff, which is the accurate reason */
    }
  }

  const outcome = await generateCommitMessage({ stagedPaths: paths, branch: current.branch });
  patchReady((state) => ({
    ...state,
    suggesting: false,
    result: outcome.ok ? null : { ok: false, message: outcome.reason },
  }));
  return outcome.ok ? outcome.value.message : null;
}

/** Test seam. */
export function resetChanges(): void {
  loadGeneration += 1;
  patch({ kind: "reading" });
}
