/** Feature: zoc-agent-chat-rebuild R10 — inspected conflict sides and explicit merge recovery. */
import { useState } from "react";
import type { GitConflictPreview, GitWorkspaceSnapshot } from "@/lib/tauri-bridge";
const BUTTON =
  "rounded-chip border border-border-2 bg-bg-3 px-2 py-1 text-[11px] text-text-1 disabled:opacity-40";
export type ConflictResolution = {
  paths: string[];
  resolution: "ours" | "theirs" | "manual";
  content?: string;
};
function ConflictFile({
  file,
  busy,
  onResolve,
  onDraftChange,
}: {
  file: GitConflictPreview;
  busy: boolean;
  onResolve: (details: ConflictResolution) => void;
  onDraftChange: () => void;
}) {
  const [edited, setEdited] = useState(file.working.text ?? "");
  const [originDigest, setOriginDigest] = useState(file.working.digest);
  return (
    <details className="rounded-chip border border-border p-2">
      <summary className="font-mono text-text-1">Review conflict {file.path}</summary>
      {file.unavailable_reason ? (
        <p className="mt-2 text-warn">{file.unavailable_reason}</p>
      ) : (
        <div className="mt-2 flex flex-col gap-2">
          {(
            [
              ["Base", file.base],
              ["Ours", file.ours],
              ["Theirs", file.theirs],
            ] as const
          ).map(([label, side]) => (
            <div key={label}>
              <p className="font-semibold text-text-1">
                {label} · {side.present ? side.digest : "File absent"}
              </p>
              <pre className="max-h-[160px] overflow-auto whitespace-pre-wrap break-words font-mono text-[10.5px]">
                {side.text ?? "No file in this version"}
              </pre>
            </div>
          ))}
          <p>
            Ours and theirs are the exact index versions. Rebase may assign different meanings to
            those sides.
          </p>
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={BUTTON}
              disabled={busy}
              onClick={() => onResolve({ paths: [file.path], resolution: "ours" })}
            >
              {file.ours.present ? "Use ours" : "Use ours (delete file)"}
            </button>
            <button
              type="button"
              className={BUTTON}
              disabled={busy}
              onClick={() => onResolve({ paths: [file.path], resolution: "theirs" })}
            >
              {file.theirs.present ? "Use theirs" : "Use theirs (delete file)"}
            </button>
          </div>
          <p className="font-mono text-[10.5px]">Working file · {file.working.digest}</p>
          {originDigest !== file.working.digest ? (
            <p className="text-warn">
              The working file changed. Your edited draft is retained; review the current versions
              before applying.
            </p>
          ) : null}
          <button
            type="button"
            className={BUTTON}
            disabled={busy}
            onClick={() => {
              setEdited(file.working.text ?? "");
              setOriginDigest(file.working.digest);
              onDraftChange();
            }}
          >
            Reload current working file
          </button>
          <label className="flex flex-col gap-1">
            Edited resolution for {file.path}
            <textarea
              aria-label={`Edited resolution for ${file.path}`}
              rows={6}
              className="rounded-chip border border-border bg-bg-2 p-2 font-mono text-[11px] text-text-1"
              value={edited}
              disabled={busy}
              onChange={(event) => {
                setEdited(event.target.value);
                onDraftChange();
              }}
            />
          </label>
          <button
            type="button"
            className={BUTTON}
            disabled={busy}
            onClick={() => onResolve({ paths: [file.path], resolution: "manual", content: edited })}
          >
            Use edited resolution
          </button>
          <p className="text-text-3">
            Confirmation saves the current file contents for recovery, then stages this resolution.
          </p>
        </div>
      )}
    </details>
  );
}
export function GitConflictControls({
  snapshot,
  busy,
  onResolve,
  onAbort,
  onDraftChange,
}: {
  snapshot: GitWorkspaceSnapshot;
  busy: boolean;
  onResolve: (details: ConflictResolution) => void;
  onAbort: () => void;
  onDraftChange: () => void;
}) {
  if (!snapshot.operation && snapshot.status.conflicts.length === 0) return null;
  return (
    <section
      aria-label="Git conflict workflow"
      className="flex flex-col gap-2 border-t border-border pt-3"
    >
      <h4 className="font-semibold text-text-1">
        {snapshot.operation ? `Active ${snapshot.operation}` : "Unmerged files"}
      </h4>
      {(snapshot.conflict_files ?? []).map((file) => (
        <ConflictFile
          key={file.path}
          file={file}
          busy={busy}
          onResolve={onResolve}
          onDraftChange={onDraftChange}
        />
      ))}
      {snapshot.operation === "merge" ? (
        <button
          type="button"
          className={BUTTON}
          disabled={busy || !snapshot.supported_actions.includes("git.abort")}
          onClick={onAbort}
        >
          Review merge abort
        </button>
      ) : snapshot.operation ? (
        <p className="text-warn">
          Complete or abort {snapshot.operation} in your Git client. Reviewed text conflicts can be
          resolved here.
        </p>
      ) : null}
      {snapshot.operation === "merge" && snapshot.status.conflicts.length === 0 ? (
        <p>All conflicts are resolved. Enter a commit message to complete the merge.</p>
      ) : null}
    </section>
  );
}
