/**
 * The composer's mention candidates — the one thing `mention-index.ts` does not carry.
 *
 * `buildMentionIndex` ranks candidates and `detectMentionQuery` finds the token being typed; between
 * them sits the question of what a candidate *is* in this app, which is a producer question and
 * therefore this module's.
 *
 * ## Two categories, because two categories resolve
 *
 * A mention only does something if the Gateway can turn it into a file: `expand_prompt_file_mentions`
 * keys `context_files` by the visible token, so an inserted `@token` with no attachment behind it is
 * prose. Files resolve, and symbols resolve to the file that holds them. Terminal output and docs —
 * two of `MENTION_CATEGORIES`' four — have no such path, so they are not offered rather than offered
 * and silently dropped. They appear here the day a producer does.
 *
 * ## The ref is the workspace-relative path
 *
 * Not the basename. The Gateway's mention pattern accepts `[A-Za-z0-9._/-]`, which a relative path
 * satisfies, and two files with the same basename in different folders would otherwise collide on one
 * token — the collision `mentionToken` exists to break for the file picker, and which a path avoids
 * outright.
 *
 * ## Symbols come from the file the viewer has open
 *
 * One `fs_read_text` plus `extractOutline`, cached per path. Reading every file in the workspace to
 * index its symbols is what an LSP is for, and the Problems/Outline work is where that arrives; this
 * covers the case a user actually types — mentioning something in the file they are looking at.
 */

import { extractOutline } from "@/lib/outline";
import { basename, dirname, workspaceRelative } from "@/lib/paths";
import { fsReadText } from "@/lib/tauri-bridge";
import { filePaths, readTree } from "@/shell/tree-store";
import type { MentionCandidate } from "@/features/chat/composer/mention-index";

/** File candidates from the one tree read the shell already does. */
export function fileCandidates(): MentionCandidate[] {
  const tree = readTree();
  return filePaths(tree).map((path) => {
    const ref = workspaceRelative(path, tree.root);
    return {
      id: `file:${path}`,
      category: "files" as const,
      ref,
      label: basename(path),
      // `dirname` answers "/" for a bare filename, which is not where the file is.
      detail: ref.includes("/") ? dirname(ref) : ".",
      // Real cost is known only once the file is read, which happens on insertion. A guess here
      // would be a figure in the context meter that no measurement ever produced.
      estimatedTokens: 0,
    };
  });
}

const outlineCache = new Map<string, MentionCandidate[]>();

/**
 * Symbol candidates for one file. Cached, because the popover re-asks on every keystroke and the
 * answer only changes when the file does — a stale outline after an edit is corrected by the next
 * open, which is the same freshness the tree has.
 */
export async function symbolCandidates(path: string | null): Promise<MentionCandidate[]> {
  if (path === null || path.trim().length === 0) return [];
  const cached = outlineCache.get(path);
  if (cached !== undefined) return cached;
  const text = await fsReadText(path).catch(() => null);
  if (text === null) return [];
  const ref = workspaceRelative(path, readTree().root);
  const rows = extractOutline(text, path.split(".").pop() ?? "").map((symbol) => ({
    id: `symbol:${path}:${String(symbol.line)}:${symbol.name}`,
    category: "symbols" as const,
    ref,
    label: symbol.name,
    detail: `${symbol.kind} · ${basename(path)}:${String(symbol.line)}`,
    estimatedTokens: 0,
  }));
  outlineCache.set(path, rows);
  return rows;
}

/** Forget one file's outline (it was edited), or all of them (the workspace changed). */
export function forgetOutline(path?: string): void {
  if (path === undefined) outlineCache.clear();
  else outlineCache.delete(path);
}

/**
 * The absolute path behind a candidate, which is what an attachment needs.
 *
 * The id carries it because the id has to be stable across snapshots anyway, and a second field
 * holding the same string is a second thing to keep in step.
 */
export function absPathOf(candidate: MentionCandidate): string | null {
  if (candidate.id.startsWith("file:")) return candidate.id.slice("file:".length);
  if (candidate.id.startsWith("symbol:")) {
    // `symbol:<path>:<line>:<name>` — the name may hold anything, the line is digits, so cut from
    // the right rather than splitting on ":" (a Windows path holds one after the drive letter).
    const rest = candidate.id.slice("symbol:".length);
    const line = rest.lastIndexOf(":", rest.lastIndexOf(":") - 1);
    return line === -1 ? null : rest.slice(0, line);
  }
  return null;
}

/**
 * Everything the popover can offer, files first.
 *
 * Files lead because an empty query lists the head of the index in the caller's order, and a file
 * list is what "@" means to most people typing it.
 */
export async function mentionCandidates(openFile: string | null): Promise<MentionCandidate[]> {
  const [files, symbols] = [fileCandidates(), await symbolCandidates(openFile)];
  return [...files, ...symbols];
}
