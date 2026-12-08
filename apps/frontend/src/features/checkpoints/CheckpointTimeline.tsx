import { useEffect, useRef, useState } from "react";
import { runCapability } from "@/features/capabilities";
import { relativeAge } from "@/lib/format-elapsed";
import {
  gitLog,
  workspaceCheckpoints,
  workspaceCheckpointPreview,
  workspaceRollback,
  type GitCommit,
  type NativeCheckpoint,
  type NativeCheckpointPreview,
} from "@/lib/tauri-bridge";
import { loadChanges } from "@/shell/changes-store";
import {
  checkExternalChange,
  isDocumentDirty,
  useDocumentBuffers,
} from "@/features/editor/document-buffers/store";

const BUTTON =
  "rounded-chip border border-border-2 bg-bg-3 px-2 py-1 text-[11px] text-text-1 disabled:opacity-40";
export function CheckpointTimeline({ workspaceRoot }: { workspaceRoot: string | null }) {
  const [commits, setCommits] = useState<GitCommit[]>([]);
  const [checkpoints, setCheckpoints] = useState<NativeCheckpoint[]>([]);
  const [preview, setPreview] = useState<NativeCheckpointPreview | null>(null);
  const [errors, setErrors] = useState<string[]>([]);
  const [receipt, setReceipt] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const epoch = useRef(0);
  const operation = useRef(false);
  useEffect(() => {
    const current = ++epoch.current;
    operation.current = false;
    setBusy(false);
    setLoading(true);
    setPreview(null);
    setErrors([]);
    setCommits([]);
    setCheckpoints([]);
    setReceipt(null);
    if (!workspaceRoot) {
      setLoading(false);
      return;
    }
    void Promise.allSettled([gitLog(100), workspaceCheckpoints(workspaceRoot)]).then(
      ([git, saved]) => {
        if (current !== epoch.current) return;
        const failures: string[] = [];
        if (git.status === "fulfilled") setCommits(git.value);
        else failures.push("Git history could not be read.");
        if (saved.status === "fulfilled") {
          if (saved.value.some((checkpoint) => checkpoint.root !== workspaceRoot))
            failures.push("Checkpoint history belongs to another workspace.");
          else setCheckpoints(saved.value);
        } else
          failures.push(
            saved.reason instanceof Error
              ? saved.reason.message
              : "Checkpoint history could not be read.",
          );
        setErrors(failures);
        setLoading(false);
      },
    );
    return () => {
      epoch.current += 1;
    };
  }, [workspaceRoot, refresh]);

  async function review(checkpoint: NativeCheckpoint) {
    if (!workspaceRoot || operation.current) return;
    const current = epoch.current;
    operation.current = true;
    setBusy(true);
    setErrors([]);
    try {
      const next = await workspaceCheckpointPreview(workspaceRoot, checkpoint.id);
      if (current !== epoch.current) return;
      if (next.checkpoint.root !== workspaceRoot || next.checkpoint.id !== checkpoint.id)
        throw new Error("The checkpoint changed. Refresh history.");
      setPreview(next);
    } catch (cause) {
      if (current === epoch.current)
        setErrors([cause instanceof Error ? cause.message : "The restore preview failed."]);
    } finally {
      if (current === epoch.current) {
        operation.current = false;
        setBusy(false);
      }
    }
  }
  async function restore() {
    if (!workspaceRoot || !preview || operation.current) return;
    const paths = new Set(preview.paths.map((path) => `${workspaceRoot}/${path.path}`));
    const open = Object.values(useDocumentBuffers.getState().documents).filter(
      (document) => document.workspaceRoot === workspaceRoot && paths.has(document.path),
    );
    if (open.some((document) => document.saving || isDocumentDirty(document))) {
      setErrors(["Save or discard the affected editor drafts before restoring their files."]);
      return;
    }
    const current = epoch.current;
    operation.current = true;
    setBusy(true);
    setErrors([]);
    const executed = await runCapability("checkpoint.restore", () => ({
      handlers: {
        "checkpoint.restore": async () => {
          const report = await workspaceRollback(workspaceRoot, preview);
          await Promise.allSettled(open.map((document) => checkExternalChange(document.key)));
          if (current === epoch.current) {
            setPreview(null);
            setReceipt(
              `Restored ${report.restored_files} files across ${report.restored_paths} paths.`,
            );
            void loadChanges();
          }
        },
      },
      snapshot: {
        services: {
          checkpoint: {
            status: "ready",
            verifiedBy: "native-checkpoint-preview/v1",
            supportedActions: ["checkpoint.list", "checkpoint.restore"],
          },
        },
      },
    }));
    if (current !== epoch.current) return;
    operation.current = false;
    setBusy(false);
    if (executed.status !== "executed") {
      setErrors([executed.status === "failed" ? executed.reason : executed.availability.reason]);
      setPreview(null);
    }
  }

  const history = [
    ...commits.map((commit) => ({
      id: `commit:${commit.hash}`,
      title: commit.subject,
      subtitle: `${commit.author} · ${commit.short}`,
      ts: commit.timestamp * 1000,
      checkpoint: null,
    })),
    ...checkpoints.map((checkpoint) => ({
      id: checkpoint.id,
      title: checkpoint.plan_id || "Checkpoint",
      subtitle: `${checkpoint.changes.length} files · ${checkpoint.run_id}`,
      ts: checkpoint.created_at_ms,
      checkpoint,
    })),
  ].sort((a, b) => b.ts - a.ts);
  return (
    <section
      aria-label="Workspace history"
      className="zoc-scroll flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto p-3 font-ui text-[11.5px] text-text-2"
    >
      <div className="flex items-center justify-between">
        <h3 className="font-semibold text-text-1">History</h3>
        <button
          type="button"
          className={BUTTON}
          disabled={busy}
          onClick={() => setRefresh((value) => value + 1)}
        >
          Refresh history
        </button>
      </div>
      {errors.map((error) => (
        <p role="alert" key={error} className="text-warn">
          {error}
        </p>
      ))}
      {receipt ? (
        <p role="status" className="text-add">
          {receipt}
        </p>
      ) : null}
      {!workspaceRoot ? (
        <p>Open a workspace to inspect its history.</p>
      ) : loading ? (
        <p>Reading history…</p>
      ) : history.length === 0 && errors.length === 0 ? (
        <p>No history yet.</p>
      ) : null}
      {history.map((entry) => (
        <div key={entry.id} className="flex flex-col gap-1 rounded-chip border border-border p-2">
          <p className="text-text-1">{entry.title}</p>
          <p className="break-all font-mono text-[10px] text-text-3">
            {entry.subtitle} · {relativeAge(new Date(entry.ts).toISOString(), Date.now())}
          </p>
          {entry.checkpoint ? (
            <button
              type="button"
              className={BUTTON}
              disabled={busy}
              onClick={() => void review(entry.checkpoint!)}
            >
              Review restore
            </button>
          ) : null}
        </div>
      ))}
      {preview ? (
        <div
          role="group"
          aria-label="Checkpoint restore preview"
          className="flex flex-col gap-2 rounded-chip border border-warn p-2"
        >
          <h4 className="font-semibold text-text-1">Restore {preview.checkpoint.plan_id}</h4>
          <p>
            This replaces the listed paths with their saved contents. Files that changed after this
            preview require a new review.
          </p>
          {preview.paths.map((path) => (
            <details key={path.path}>
              <summary className="cursor-pointer break-all">{path.path}</summary>
              <p className="break-all font-mono text-[10px]">Current: {path.current_digest}</p>
              <p className="break-all font-mono text-[10px]">Restore: {path.restored_digest}</p>
              <p className="mt-1 text-text-3">Current content (first 4000 characters)</p>
              <pre className="whitespace-pre-wrap break-words font-mono text-[10px]">
                {path.current_text ??
                  (path.current_digest === "absent:0" ? "File is absent" : "Binary content")}
              </pre>
              <p className="mt-1 text-text-3">Saved content (first 4000 characters)</p>
              <pre className="whitespace-pre-wrap break-words font-mono text-[10px]">
                {path.restored_text ??
                  (path.restored_digest === "absent:0" ? "File will be removed" : "Binary content")}
              </pre>
            </details>
          ))}
          <div className="flex gap-2">
            <button type="button" className={BUTTON} disabled={busy} onClick={() => void restore()}>
              Confirm restore
            </button>
            <button
              type="button"
              className={BUTTON}
              disabled={busy}
              onClick={() => setPreview(null)}
            >
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </section>
  );
}
