/** Feature: ui-rebuild UR9.3, zoc-agent-chat-rebuild R10.2 — user review before main application. */
/** Feature: zoc-agent-chat-rebuild R10.2 — guarded native worktree application. */
import { useEffect, useRef, useState } from "react";
import { runCapability } from "@/features/capabilities";
import { doneOfMessage } from "@/features/chat/canonical-presentation";
import { rowsOfMessage } from "@/features/chat/transcript-model";
import {
  checkExternalChange,
  isDocumentDirty,
  useDocumentBuffers,
  workspaceDraftPaths,
} from "@/features/editor/document-buffers/store";
import { joinPath } from "@/lib/paths";
import {
  worktreeReviewPreview,
  worktreeReviewApply,
  type WorktreeReviewPreview,
} from "@/lib/tauri-bridge";
import { useAgentChat } from "@/screens/agent-chat-store";
import { loadChanges } from "@/shell/changes-store";
const BUTTON =
  "rounded-chip border border-border-2 bg-bg-3 px-2 py-1 text-[11.5px] text-text-1 disabled:opacity-40";
export function WorktreeReview({ runId, anchorId }: { runId: string; anchorId?: string }) {
  const chat = useAgentChat();
  const workspaceRoot = chat.workspaceRoot;
  const message = chat.turns.find((turn) => turn.runId === runId)?.message;
  const settled = doneOfMessage(message) !== null;
  const reviewAnchor = message
    ? rowsOfMessage(message).find(
        (row) =>
          (row.kind === "plan" && row.plan.runId === runId) ||
          (row.kind === "diff" && row.diff.runId === runId),
      )?.id
    : undefined;
  const eligible = Boolean(workspaceRoot && settled && (!anchorId || reviewAnchor === anchorId));
  const [available, setAvailable] = useState<{ workspaceRoot: string; runId: string } | null>(null);
  const [preview, setPreview] = useState<WorktreeReviewPreview | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [confirmation, setConfirmation] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [receipt, setReceipt] = useState<string | null>(null);
  const epoch = useRef(0);
  const operation = useRef(false);
  useEffect(() => {
    const current = ++epoch.current;
    operation.current = false;
    setAvailable(null);
    setPreview(null);
    setSelected(new Set());
    setConfirmation(false);
    setBusy(false);
    setError(null);
    setReceipt(null);
    if (eligible && workspaceRoot) {
      // Isolation belongs to this run's managed checkout, not the next-run composer setting.
      // Discovery proves availability only; the explicit review still reads a fresh proposal.
      void worktreeReviewPreview(workspaceRoot, runId).then(
        (candidate) => {
          if (
            current === epoch.current &&
            candidate?.workspace_root === workspaceRoot &&
            candidate?.run_id === runId
          )
            setAvailable({ workspaceRoot, runId });
        },
        () => {
          // A saved nonisolated run has no managed checkout to offer for main application.
        },
      );
    }
    return () => {
      epoch.current += 1;
    };
  }, [runId, workspaceRoot, eligible]);
  if (
    !eligible ||
    !workspaceRoot ||
    available?.workspaceRoot !== workspaceRoot ||
    available.runId !== runId
  )
    return null;
  async function readPreview(root: string, current: number) {
    setError(null);
    setPreview(null);
    setSelected(new Set());
    setConfirmation(false);
    try {
      const next = await worktreeReviewPreview(root, runId);
      if (current !== epoch.current) return;
      if (next.workspace_root !== root || next.run_id !== runId)
        throw new Error("The review belongs to another workspace or run.");
      setPreview(next);
    } catch (cause) {
      if (current === epoch.current)
        setError(cause instanceof Error ? cause.message : "The isolated review could not be read.");
    } finally {
      if (current === epoch.current) {
        operation.current = false;
        setBusy(false);
      }
    }
  }
  function inspect() {
    if (operation.current || !workspaceRoot) return;
    operation.current = true;
    setBusy(true);
    return readPreview(workspaceRoot, epoch.current);
  }
  async function apply() {
    if (!preview || !workspaceRoot || operation.current || selected.size === 0) return;
    const selectedPaths = new Set(
      preview.files
        .filter((file) => file.hunks.some((hunk) => selected.has(hunk.id)))
        .map((file) => file.path),
    );
    const targets = new Set([...selectedPaths].map((path) => joinPath(workspaceRoot, path)));
    const documents = Object.values(useDocumentBuffers.getState().documents).filter(
      (document) => document.workspaceRoot === workspaceRoot && targets.has(document.path),
    );
    if (
      documents.some(
        (document) =>
          document.saving ||
          isDocumentDirty(document) ||
          document.external !== undefined ||
          document.recovery,
      ) ||
      workspaceDraftPaths(workspaceRoot).some((path) => targets.has(path))
    ) {
      setError(
        "Resolve affected main workspace editor drafts or disk conflicts before applying these edits.",
      );
      return;
    }
    const current = epoch.current;
    operation.current = true;
    setBusy(true);
    setConfirmation(false);
    setError(null);
    const executed = await runCapability("worktree.apply", () => ({
      handlers: {
        "worktree.apply": async () => {
          const report = await worktreeReviewApply(preview, [...selected]);
          if (
            report.proposal_id !== preview.proposal_id ||
            !report.checkpoint_id ||
            report.applied_paths.length !== selectedPaths.size ||
            new Set(report.applied_paths).size !== selectedPaths.size ||
            report.applied_paths.some((path) => !selectedPaths.has(path))
          )
            throw new Error("The backend did not return a valid application receipt.");
          if (current === epoch.current) {
            setReceipt(
              `Applied ${selectedPaths.size} ${selectedPaths.size === 1 ? "file" : "files"} to the main workspace. Recovery checkpoint: ${report.checkpoint_id}.`,
            );
            setPreview(null);
            void loadChanges();
          }
          await Promise.allSettled(documents.map((document) => checkExternalChange(document.key)));
        },
      },
      snapshot: {
        services: {
          worktree: {
            status: "ready",
            verifiedBy: "native-worktree-preview/v1",
            supportedActions: ["worktree.review", "worktree.apply"],
          },
        },
      },
    }));
    if (current !== epoch.current) return;
    if (executed.status === "executed") return readPreview(workspaceRoot, current);
    setError(executed.status === "failed" ? executed.reason : executed.availability.reason);
    setPreview(null);
    setSelected(new Set());
    operation.current = false;
    setBusy(false);
  }
  return (
    <section
      aria-label="Apply isolated edits to main"
      data-run-id={runId}
      className="mt-3 flex flex-col gap-2 rounded-chip border border-border p-3 font-ui text-[11.5px] text-text-2"
    >
      <button type="button" className={BUTTON} disabled={busy} onClick={() => void inspect()}>
        Review isolated edits for main workspace
      </button>
      {error ? (
        <p role="alert" className="text-del">
          {error}
        </p>
      ) : null}
      {receipt ? (
        <p role="status" className="text-add">
          {receipt}
        </p>
      ) : null}
      {busy && !preview ? <p>Reading isolated changes…</p> : null}
      {preview?.files.length === 0 ? (
        <p>The isolated run has no changes to apply.</p>
      ) : preview ? (
        <>
          <p>
            These changes apply to {workspaceRoot}. Select the hunks to keep in the main workspace.
          </p>
          {preview.files.map((file) => (
            <div key={file.path} className="flex flex-col gap-2 border-t border-border pt-2">
              <p className="font-mono text-text-1">
                {file.action} {file.path}
              </p>
              {file.unavailable_reason ? (
                <p className="text-warn">{file.unavailable_reason}</p>
              ) : (
                file.hunks.map((hunk, index) => (
                  <div key={hunk.id}>
                    <label className="flex items-center gap-2">
                      <input
                        type="checkbox"
                        aria-label={`Keep ${file.path} change ${index + 1}`}
                        disabled={busy}
                        checked={selected.has(hunk.id)}
                        onChange={(event) => {
                          setConfirmation(false);
                          setSelected((old) => {
                            const next = new Set(old);
                            if (event.target.checked) next.add(hunk.id);
                            else next.delete(hunk.id);
                            return next;
                          });
                        }}
                      />
                      Keep {file.path}, change {index + 1}
                    </label>
                    <pre className="mt-1 max-h-[300px] overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px]">
                      {hunk.patch || "Empty file change"}
                    </pre>
                  </div>
                ))
              )}
            </div>
          ))}
          <button
            type="button"
            className={BUTTON}
            disabled={busy || selected.size === 0}
            onClick={() => setConfirmation(true)}
          >
            Apply selected hunks to main
          </button>
          {confirmation ? (
            <div
              role="group"
              aria-label="Confirm main workspace application"
              className="flex flex-col gap-2 rounded-chip border border-warn p-2"
            >
              <p>
                Apply {selected.size} reviewed changes to the main workspace? A recovery checkpoint
                is saved first.
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  onClick={() => void apply()}
                >
                  Confirm main application
                </button>
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  onClick={() => setConfirmation(false)}
                >
                  Cancel
                </button>
              </div>
            </div>
          ) : null}
        </>
      ) : null}
    </section>
  );
}
