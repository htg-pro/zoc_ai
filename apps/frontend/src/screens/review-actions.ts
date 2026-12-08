/**
 * What Review Diff actually does — 02-main-screens.md §2.4.
 *
 * Four writes and one read. The read pulls the newest `review` frame out of §2.3's turns; the writes
 * are selection, two per-file verdicts, and the single decision POST that unblocks the run.
 *
 * ## Why there is no `applyPatch` here
 *
 * The gateway is holding the run open inside `_review_and_maybe_apply`, and it applies the accepted
 * files itself: `_copy_review_paths` copies whole file bytes out of the isolated worktree through an
 * `AtomicFileTransaction` and then takes a git checkpoint. `applyPatch` exists in `tauri-bridge` and is
 * used by the older diff cards, but calling it from here would write the same edits a second time from
 * a second process while the gateway's transaction is in flight — and would leave the run blocked
 * forever, because the waiter is satisfied by the decision and by nothing else.
 *
 * ## The drift read is the one thing we can see and the gateway cannot
 *
 * `ReviewEvent.files[].baseHash` is the SHA-256 of the *real* target's bytes at the moment the proposal
 * was made (R12.7). The gateway records it and never checks it again, so if the user edited that file
 * while the run was working, `apply` silently overwrites their edit. Comparing the hash needs a read of
 * the user's workspace, which only the desktop side can do — hence `fsReadText` here, hashed with
 * WebCrypto. Advisory, never blocking: the file is still theirs to keep.
 *
 * The comparison hashes UTF-8 bytes of the decoded text, so a file the gateway hashed as some other
 * encoding reads as drifted when it is not. That is the safe direction to be wrong in.
 */

import type { AgentEvent } from "@/lib/agent-stream-context";
import { GatewayRequestError, postAgentDecision } from "@/lib/gateway-client";
import { fsReadText } from "@/lib/tauri-bridge";
import { readAgentChat } from "@/screens/agent-chat-store";
import { joinPath } from "@/lib/paths";
import { currentViewerContext } from "@/lib/viewer-context";
import {
  acceptedPaths,
  patchReview,
  readReview,
  resetReview,
  type ReviewFile,
  type Verdict,
} from "@/screens/review-store";

/** The service copy for a dead sidecar, matching every other surface. */
const UNREACHABLE =
  "Can't reach the agent service, so nothing was sent. Check that the Zoc AI agent is running and try again.";

function userMessage(err: unknown): string {
  if (err instanceof GatewayRequestError) return err.message;
  return UNREACHABLE;
}

/** The newest `review` frame across every turn, which is the one being reviewed. */
function newestReview(targetRun?: string | null): {
  frame: Extract<AgentEvent, { type: "review" }> | null;
  runId: string | null;
} {
  const turns = readAgentChat().turns;
  for (let t = turns.length - 1; t >= 0; t -= 1) {
    const turn = turns[t];
    if (turn === undefined) continue;
    if (targetRun !== undefined && turn.runId !== targetRun) continue;
    for (let i = turn.events.length - 1; i >= 0; i -= 1) {
      const event = turn.events[i];
      if (event?.type === "review") return { frame: event, runId: turn.runId };
    }
  }
  return { frame: null, runId: null };
}

/**
 * Seed the screen from the run that is waiting on it.
 *
 * Reset first, so entering a second review cannot inherit the first one's verdicts — a kept path from
 * a previous run would be posted against this one and rejected by the gateway's path validation.
 */
export function reviewRunId(): string | null {
  return newestReview().runId;
}

export function loadReview(targetRun?: string | null): void {
  const { frame, runId } = newestReview(targetRun);
  if (runId && readReview().runId === runId) return;
  resetReview();
  if (frame === null) return;
  patchReview({
    files: frame.files,
    runId,
    model: readAgentChat().model?.label ?? null,
    checkpointId: frame.checkpointId ?? null,
    validation: frame.validation,
  });
  void detectDrift();
}

// ── Selection ──────────────────────────────────────────────────────────────

/** Move the selection, clamped. `j`/`k` and the popup's chevrons both land here. */
export function selectRow(index: number): void {
  const { files } = readReview();
  if (files.length === 0) return;
  patchReview({ selected: Math.max(0, Math.min(index, files.length - 1)) });
}

export function moveSelection(delta: number): void {
  selectRow(readReview().selected + delta);
}

export function openDiff(index?: number): void {
  if (index !== undefined) selectRow(index);
  if (readReview().files.length === 0) return;
  patchReview({ open: true });
}

export function closeDiff(): void {
  patchReview({ open: false, maximized: false });
}

export function setView(view: "unified" | "split"): void {
  patchReview({ view });
}

export function toggleMaximized(): void {
  patchReview({ maximized: !readReview().maximized });
}

/**
 * The nav row's "Next file": advance, and close on the last one.
 *
 * Closing rather than wrapping, because the last file's Next is the end of the queue — wrapping back to
 * the first would make a three-file review feel like a loop with no exit.
 */
export function nextFile(): void {
  const { selected, files } = readReview();
  if (selected >= files.length - 1) {
    closeDiff();
    return;
  }
  selectRow(selected + 1);
}

// ── Verdicts ───────────────────────────────────────────────────────────────

function setVerdict(path: string, verdict: Verdict): void {
  const { verdicts } = readReview();
  patchReview({ verdicts: { ...verdicts, [path]: verdict } });
}

/** `a` on a row, and "Keep file" in the popup. A selection, not a write — see the header. */
export function keepFile(path: string): void {
  setVerdict(path, "kept");
}

/** `x` on a row, and "Revert" in the popup: leave this file behind in the worktree. */
export function revertFile(path: string): void {
  setVerdict(path, "reverted");
}

/** "Keep all 3 files" — decides every file at once, including ones already reverted. */
export function keepAllFiles(): void {
  const { files } = readReview();
  const verdicts: Record<string, Verdict> = {};
  for (const file of files) verdicts[file.path] = "kept";
  patchReview({ verdicts });
}

// ── The one decision ───────────────────────────────────────────────────────

/**
 * Answer the gateway's review gate, which is what lets the run finish.
 *
 * `apply` with nothing kept is sent as `discard`: the endpoint rejects an empty `acceptedPaths` with a
 * 422, and "keep none" and "discard" are the same instruction to the pipeline. The run reports what it
 * did on its own `done` frame — this does not re-read the workspace to confirm, because the gateway's
 * summary is the only account of the transaction that actually ran.
 */
export async function submitReview(intent: "apply" | "discard"): Promise<boolean> {
  if (currentViewerContext().readOnly) return false;
  const state = readReview();
  if (state.runId === null || state.settled !== null || state.submitting) return false;
  const paths = acceptedPaths(state.files, state.verdicts);
  const decision = intent === "apply" && paths.length > 0 ? "apply" : "discard";
  patchReview({ submitting: true, error: null });
  try {
    await postAgentDecision({
      runId: state.runId,
      decision,
      acceptedPaths: decision === "apply" ? paths : [],
    });
    patchReview({ settled: decision, open: false });
    return true;
  } catch (err) {
    patchReview({ error: userMessage(err) });
    return false;
  } finally {
    patchReview({ submitting: false });
  }
}

// ── Drift (R12.7) ──────────────────────────────────────────────────────────

/** SHA-256 of `text`'s UTF-8 bytes, hex, matching the gateway's `sha256_file`. */
async function sha256(text: string): Promise<string | null> {
  const subtle = globalThis.crypto?.subtle;
  if (subtle === undefined) return null;
  const digest = await subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

/** A file whose target no longer matches `baseHash`. `null` when we cannot tell. */
async function hasDrifted(file: ReviewFile, root: string): Promise<boolean | null> {
  // No `baseHash` is a create: there was no target to hash, so there is nothing to have drifted.
  if (!file.baseHash) return false;
  const text = await fsReadText(joinPath(root, file.path));
  // Gone since the proposal. Not drift in the "your edit is at risk" sense — there is no edit left.
  if (text === null) return false;
  const digest = await sha256(text);
  return digest === null ? null : digest !== file.baseHash;
}

/**
 * Check every reviewed file's target against its proposal hash.
 *
 * Sequential rather than parallel: a review is a handful of files and each read crosses the Tauri IPC,
 * where a burst competes with the run that is still finishing. Failures are swallowed per file — a
 * missing bridge in a browser preview must not put a false "changed on disk" on every row.
 */
export async function detectDrift(): Promise<void> {
  const { files } = readReview();
  const root = readAgentChat().workspaceRoot;
  if (root === null || files.length === 0) return;
  const drifted: string[] = [];
  for (const file of files) {
    try {
      if ((await hasDrifted(file, root)) === true) drifted.push(file.path);
    } catch {
      // Unreadable target, or no bridge. Silence is the honest answer, not a warning badge.
    }
  }
  if (drifted.length > 0) patchReview({ drifted });
}
