/**
 * One isolated Run's diff, split by file — ui-rebuild UR9.3, UR9.7.
 *
 * Feature: zoc-agent-chat-rebuild, task 11.3 (R10.2).
 *
 * `worktree_diff` answers with one `git diff` covering the whole worktree, and the review UR9.3 puts
 * in front of the merge is per file: which files the Run touched, whether each was created, deleted
 * or edited, and how much moved. `parseUnifiedDiff` already turns a single file's patch into tinted
 * lines with numbers, so all this owes is the split and the path — which is the one thing that
 * parser deliberately drops.
 *
 * ## Why the path is read from `+++` rather than from `diff --git`
 *
 * `diff --git a/x b/y` quotes paths containing spaces and gives two of them for a rename, so it is
 * the harder line to read and the less specific one. The `---`/`+++` pair is unambiguous about
 * direction: `/dev/null` on the left is a creation and on the right a deletion, which is exactly the
 * three-way status the review shows. The header is kept only as the fallback for a diff that has no
 * pair at all — a mode change, or a binary file.
 */

import { parseUnifiedDiff, type DiffHunk } from "@/lib/diff-utils";

export interface WorktreeFileDiff {
  /** Workspace-relative, as git reports it. */
  readonly path: string;
  readonly status: "added" | "removed" | "modified";
  readonly adds: number;
  readonly dels: number;
  readonly hunks: readonly DiffHunk[];
  /** No hunks to show, because git would not produce any. */
  readonly binary: boolean;
}

/** `+++ b/src/a.ts` → `src/a.ts`; `--- /dev/null` → `null`. */
function pathFrom(marker: string | undefined): string | null {
  if (marker === undefined) return null;
  // A path with a trailing space is followed by a tab, which is not part of it.
  const raw = (marker.slice(4).split("\t")[0] ?? "").trim();
  if (raw === "/dev/null" || raw.length === 0) return null;
  const unquoted = raw.startsWith('"') && raw.endsWith('"') ? raw.slice(1, -1) : raw;
  return unquoted.replace(/^[ab]\//u, "");
}

function fileFrom(header: string, body: readonly string[]): WorktreeFileDiff | null {
  // Everything before the first `@@` is the file header. Bounded rather than searched whole,
  // because an added line whose own text begins with `++ ` renders as `+++ ` and would otherwise
  // be read as the marker.
  const firstHunk = body.findIndex((line) => line.startsWith("@@"));
  const head = firstHunk < 0 ? body : body.slice(0, firstHunk);

  const before = pathFrom(head.find((line) => line.startsWith("--- ")));
  const after = pathFrom(head.find((line) => line.startsWith("+++ ")));
  // The fallback: `diff --git a/x b/y` names the post-change path last.
  const path = after ?? before ?? / b\/(.+)$/u.exec(header)?.[1] ?? null;
  if (path === null) return null;

  const status = before === null ? "added" : after === null ? "removed" : "modified";
  const binary = head.some((line) => line.startsWith("Binary files "));
  const parsed =
    firstHunk < 0
      ? { hunks: [], adds: 0, dels: 0 }
      : parseUnifiedDiff(body.slice(firstHunk).join("\n"));

  return { path, status, adds: parsed.adds, dels: parsed.dels, hunks: parsed.hunks, binary };
}

/**
 * Split a multi-file `git diff` into one entry per file, in the order git emitted them.
 *
 * An empty diff is an empty list, which is the review's "this Run changed nothing" — told apart from
 * a failed read by the caller, because `worktreeDiff` reports that as a rejection.
 */
export function splitWorktreeDiff(diff: string): WorktreeFileDiff[] {
  const sections: { header: string; body: string[] }[] = [];
  // The one trailing newline git ends on is a terminator, not an empty last line — kept, it renders
  // as a blank context row at the foot of the final file.
  for (const line of diff.replace(/\n$/u, "").split("\n")) {
    if (line.startsWith("diff --git ")) sections.push({ header: line, body: [] });
    else sections.at(-1)?.body.push(line);
  }
  return sections
    .map((section) => fileFrom(section.header, section.body))
    .filter((file): file is WorktreeFileDiff => file !== null);
}

/** The one-line summary above the file list: `3 files · +42 −7`. */
export function diffSummary(files: readonly WorktreeFileDiff[]): {
  files: number;
  adds: number;
  dels: number;
} {
  return {
    files: files.length,
    adds: files.reduce((total, file) => total + file.adds, 0),
    dels: files.reduce((total, file) => total + file.dels, 0),
  };
}
