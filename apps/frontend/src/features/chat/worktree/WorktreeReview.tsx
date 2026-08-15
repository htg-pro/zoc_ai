/**
 * The isolated Run's review, before anything merges back — ui-rebuild UR9.3, UR9.4, UR9.7.
 *
 * Feature: zoc-agent-chat-rebuild, task 11.3 (R10.2, R10.7).
 *
 * A Run given its own worktree wrote nothing the user has seen. UR9.3 is the gate on that: the diff
 * against the base is read *here*, in the panel, and the merge is a control the user presses
 * afterwards. Three answers, which is designs.md's failure row for a conflict — **resolve, keep, or
 * abandon**: merge back, leave the worktree where it is, or remove it and leave the main checkout as
 * it was (UR9.4).
 *
 * ## Why a conflict is reported rather than resolved
 *
 * `worktree_merge` runs `git merge --no-commit --no-ff` and, on failure, aborts before answering, so
 * a conflict leaves the main checkout byte-for-byte unchanged. That is the state this card names: the
 * conflicting paths, and the sentence saying the merge was undone. The alternative — a three-way
 * resolver in the panel — is a merge tool, and the user already has one. UR9.7 asks that conflicts be
 * *presented*; presenting them includes not having half-applied them first.
 *
 * ## Why `staged` is not `committed`
 *
 * The merge lands in the index with no commit. The review ends with the change visible in whatever
 * git surface the user already trusts and the message still theirs to write, which is the same
 * discipline the plan card follows for an apply: the runtime stages, the human commits.
 */

import { useCallback, useEffect, useMemo, useState } from "react";

import { cn } from "@/lib/utils";
import { worktreeDiff, worktreeMerge, worktreeRemove, type MergeOutcome } from "@/lib/tauri-bridge";
import { diffSummary, splitWorktreeDiff, type WorktreeFileDiff } from "./worktree-diff";

export interface WorktreeReviewProps {
  /** The isolated Run under review. Changing it re-reads the diff. */
  runId: string;
  /** Dismiss — "keep": the worktree stays exactly where it is, reviewable later. */
  onKeep: () => void;
  /** Called after a merge staged something or a removal succeeded, so the host can stop offering this. */
  onResolved?: (outcome: "merged" | "abandoned") => void;
  /** Injected in tests. Production reads Desktop_Core. */
  readDiff?: (runId: string) => Promise<string>;
  merge?: (runId: string) => Promise<MergeOutcome>;
  remove?: (runId: string) => Promise<void>;
  className?: string;
}

type Phase =
  | { readonly kind: "loading" }
  | { readonly kind: "ready" }
  | { readonly kind: "working" }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "merged"; readonly outcome: MergeOutcome };

const LABEL = { fontSize: "var(--zoc-text-label)" } as const;
const META = { fontSize: "var(--zoc-text-meta)" } as const;

/** The status glyph, so the three cases are distinguishable without colour (R21.7). */
const GLYPH: Record<WorktreeFileDiff["status"], string> = {
  added: "+",
  removed: "−",
  modified: "~",
};

function messageOf(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}

export function WorktreeReview({
  runId,
  onKeep,
  onResolved,
  readDiff = worktreeDiff,
  merge = worktreeMerge,
  remove = worktreeRemove,
  className,
}: WorktreeReviewProps) {
  const [phase, setPhase] = useState<Phase>({ kind: "loading" });
  const [diff, setDiff] = useState("");
  const [expanded, setExpanded] = useState<string | null>(null);

  useEffect(() => {
    let live = true;
    setPhase({ kind: "loading" });
    void readDiff(runId).then(
      (text) => {
        if (!live) return;
        setDiff(text);
        setPhase({ kind: "ready" });
      },
      (cause: unknown) => {
        if (live) setPhase({ kind: "failed", message: messageOf(cause) });
      },
    );
    return () => {
      live = false;
    };
  }, [runId, readDiff]);

  const files = useMemo(() => splitWorktreeDiff(diff), [diff]);
  const summary = useMemo(() => diffSummary(files), [files]);

  const handleMerge = useCallback(() => {
    setPhase({ kind: "working" });
    void merge(runId).then(
      (outcome) => {
        setPhase({ kind: "merged", outcome });
        // Only a merge that landed is resolved. A conflict is the state the card exists to show, and
        // `nothing` leaves the worktree in place — both keep the three controls reachable.
        if (outcome.outcome === "staged") onResolved?.("merged");
      },
      (cause: unknown) => {
        setPhase({ kind: "failed", message: messageOf(cause) });
      },
    );
  }, [merge, runId, onResolved]);

  const handleAbandon = useCallback(() => {
    setPhase({ kind: "working" });
    void remove(runId).then(
      () => {
        onResolved?.("abandoned");
      },
      (cause: unknown) => {
        setPhase({ kind: "failed", message: messageOf(cause) });
      },
    );
  }, [remove, runId, onResolved]);

  const busy = phase.kind === "loading" || phase.kind === "working";

  return (
    <section
      data-zoc-worktree-review={runId}
      data-phase={phase.kind}
      aria-label="Isolated run review"
      className={cn(
        "mx-4 mb-2 flex shrink-0 flex-col gap-2 rounded-[var(--zoc-radius-chip)] border p-3",
        className,
      )}
      style={{ backgroundColor: "var(--zoc-panel)", borderColor: "var(--zoc-border)" }}
    >
      <div className="flex items-center gap-2">
        <span data-zoc-worktree-title="" style={{ color: "var(--zoc-text)", ...META }}>
          This run worked in its own worktree
        </span>
        <span
          className="font-mono tabular-nums"
          data-zoc-worktree-summary=""
          style={{ color: "var(--zoc-text-muted)", ...LABEL }}
        >
          {summary.files === 0
            ? "no changes"
            : `${String(summary.files)} ${summary.files === 1 ? "file" : "files"} · +${String(summary.adds)} −${String(summary.dels)}`}
        </span>
      </div>

      {phase.kind === "loading" ? (
        <p data-zoc-worktree-loading="" style={{ color: "var(--zoc-text-muted)", ...LABEL }}>
          Reading the diff against the base…
        </p>
      ) : null}

      {phase.kind === "failed" ? (
        <p data-zoc-worktree-error="" style={{ color: "var(--zoc-error)", ...LABEL }}>
          {phase.message}
        </p>
      ) : null}

      {files.length === 0 || phase.kind === "loading" ? null : (
        <ul
          className="flex max-h-64 flex-col gap-1 overflow-y-auto"
          data-zoc-worktree-files=""
          style={{ ...LABEL }}
        >
          {files.map((file) => (
            <li key={file.path} className="flex flex-col" data-zoc-worktree-file={file.path}>
              <button
                type="button"
                aria-expanded={expanded === file.path}
                onClick={() => {
                  setExpanded(expanded === file.path ? null : file.path);
                }}
                className={cn(
                  "flex items-center gap-2 rounded-[var(--zoc-radius-chip)] px-1 py-0.5 text-left",
                  "hover:bg-[var(--zoc-row-bg)] focus-visible:outline-none focus-visible:ring-2",
                  "focus-visible:ring-[color:var(--zoc-agent-strong)]",
                )}
              >
                <span
                  className="w-3 shrink-0 select-none font-mono"
                  data-zoc-worktree-status={file.status}
                  style={{ color: "var(--zoc-text-muted)" }}
                >
                  {GLYPH[file.status]}
                </span>
                <span className="truncate font-mono" style={{ color: "var(--zoc-text-secondary)" }}>
                  {file.path}
                </span>
                <span
                  className="ml-auto shrink-0 font-mono tabular-nums"
                  style={{ color: "var(--zoc-text-muted)" }}
                >
                  {file.binary ? "binary" : `+${String(file.adds)} −${String(file.dels)}`}
                </span>
              </button>
              {expanded === file.path ? (
                <div
                  className="overflow-x-auto font-mono"
                  data-zoc-worktree-body={file.path}
                  style={{ ...META, lineHeight: "var(--zoc-leading-meta)" }}
                >
                  {file.hunks.flatMap((hunk, hunkIndex) =>
                    hunk.lines.map((line, index) => (
                      <div
                        key={`${String(hunkIndex)}:${String(index)}`}
                        className="whitespace-pre"
                        data-zoc-worktree-line={line.kind}
                        style={{
                          color: "var(--zoc-text)",
                          backgroundColor:
                            line.kind === "add"
                              ? "var(--zoc-diff-add-bg)"
                              : line.kind === "del"
                                ? "var(--zoc-diff-del-bg)"
                                : undefined,
                        }}
                      >
                        <span className="select-none" aria-hidden>
                          {line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
                        </span>
                        {line.text}
                      </div>
                    )),
                  )}
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      )}

      {phase.kind === "merged" ? (
        <div data-zoc-worktree-outcome={phase.outcome.outcome} className="flex flex-col gap-1">
          {phase.outcome.outcome === "nothing" ? (
            <p style={{ color: "var(--zoc-text-muted)", ...LABEL }}>
              Nothing to merge — this run left the workspace as it was.
            </p>
          ) : phase.outcome.outcome === "staged" ? (
            <p style={{ color: "var(--zoc-success)", ...LABEL }}>
              {phase.outcome.paths.length === 0
                ? "Merged back and staged. Nothing is committed."
                : `Merged back: ${String(phase.outcome.paths.length)} staged, not committed.`}
            </p>
          ) : (
            <p style={{ color: "var(--zoc-ember)", ...LABEL }}>
              Git could not merge {String(phase.outcome.paths.length)} of these files, so the merge
              was undone — your checkout is exactly as it was. Resolve them in the worktree, keep it
              for later, or abandon it.
            </p>
          )}
          {phase.outcome.outcome === "nothing" || phase.outcome.paths.length === 0 ? null : (
            <ul className="flex flex-col font-mono" data-zoc-worktree-outcome-paths="">
              {phase.outcome.paths.map((path) => (
                <li
                  key={path}
                  className="truncate"
                  style={{ color: "var(--zoc-text-secondary)", ...LABEL }}
                >
                  {path}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}

      <div className="flex items-center gap-2">
        <button
          type="button"
          data-zoc-worktree-merge=""
          disabled={busy}
          onClick={handleMerge}
          className={cn(
            "rounded-[var(--zoc-radius-chip)] border px-2 py-0.5",
            "focus-visible:outline-none focus-visible:ring-2",
            "focus-visible:ring-[color:var(--zoc-agent-strong)] disabled:opacity-50",
          )}
          style={{ color: "var(--zoc-agent-strong)", borderColor: "var(--zoc-border)", ...LABEL }}
        >
          Merge back
        </button>
        <button
          type="button"
          data-zoc-worktree-keep=""
          onClick={onKeep}
          className={cn(
            "rounded-[var(--zoc-radius-chip)] px-2 py-0.5 hover:bg-[var(--zoc-row-bg)]",
            "focus-visible:outline-none focus-visible:ring-2",
            "focus-visible:ring-[color:var(--zoc-agent-strong)]",
          )}
          style={{ color: "var(--zoc-text-secondary)", ...LABEL }}
        >
          Keep for later
        </button>
        <span className="flex-1" />
        <button
          type="button"
          data-zoc-worktree-abandon=""
          disabled={busy}
          onClick={handleAbandon}
          className={cn(
            "rounded-[var(--zoc-radius-chip)] px-2 py-0.5 hover:bg-[var(--zoc-row-bg)]",
            "focus-visible:outline-none focus-visible:ring-2",
            "focus-visible:ring-[color:var(--zoc-agent-strong)] disabled:opacity-50",
          )}
          style={{ color: "var(--zoc-ember)", ...LABEL }}
        >
          Abandon
        </button>
      </div>
    </section>
  );
}
