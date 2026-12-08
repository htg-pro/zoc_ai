import { useEffect, useRef, useState } from "react";
import { capabilityById, runCapability, type CapabilityActionId } from "@/features/capabilities";
import {
  gitWorkspaceAction,
  gitWorkspaceSnapshot,
  type GitWorkspaceSnapshot,
  type GitWorkspaceOperation,
} from "@/lib/tauri-bridge";
import { loadChanges, type ChangedFile } from "@/shell/changes-store";
import {
  checkExternalChange,
  isDocumentDirty,
  useDocumentBuffers,
} from "@/features/editor/document-buffers/store";
import { GitBranchControls } from "./GitBranchControls";
import { GitConflictControls, type ConflictResolution } from "./GitConflictControls";
import { GitHubPrControls } from "./GitHubPrControls";

const BUTTON =
  "rounded-chip border border-border-2 bg-bg-3 px-2 py-1 text-[11px] text-text-1 disabled:opacity-40";
type Selection = { group: "staged" | "working"; paths: string[] };
type ActionDetails = {
  paths?: string[];
  branch?: string;
  resolution?: ConflictResolution["resolution"];
  content?: string;
};
type Confirmation = { action: GitWorkspaceOperation; details: ActionDetails };

export function GitPanel({
  workspaceRoot,
  onSelect,
  onOpenDiff,
}: {
  workspaceRoot: string;
  onSelect?: (file: ChangedFile) => void;
  onOpenDiff?: () => void;
}) {
  const [snapshot, setSnapshot] = useState<GitWorkspaceSnapshot | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const [selection, setSelection] = useState<Selection>({ group: "working", paths: [] });
  const [confirmation, setConfirmation] = useState<Confirmation | null>(null);
  const [refresh, setRefresh] = useState(0);
  const epoch = useRef(0);
  const operation = useRef(false);
  const scope = useRef(workspaceRoot);

  useEffect(() => {
    const current = ++epoch.current;
    if (scope.current !== workspaceRoot) {
      setMessage("");
      setResult(null);
      setSnapshot(null);
      scope.current = workspaceRoot;
    }
    operation.current = false;
    setBusy(true);
    setError(null);
    setConfirmation(null);
    setSelection({ group: "working", paths: [] });
    void gitWorkspaceSnapshot(workspaceRoot)
      .then((next) => {
        if (current !== epoch.current) return;
        if (next.workspace_root !== workspaceRoot)
          throw new Error("Git belongs to another workspace. Refresh before acting.");
        setSnapshot(next);
        setBusy(false);
      })
      .catch((cause: unknown) => {
        if (current === epoch.current) {
          setError(cause instanceof Error ? cause.message : "Git could not be read.");
          setBusy(false);
        }
      });
    return () => {
      epoch.current += 1;
    };
  }, [workspaceRoot, refresh]);

  async function act(
    action: GitWorkspaceOperation,
    confirmed = false,
    details: ActionDetails = {},
  ) {
    if (!snapshot || operation.current) return;
    const paths = details.paths ?? selection.paths;
    const targets = new Set(paths.map((path) => `${workspaceRoot}/${path}`));
    const affectsAll = action === "branch-switch" || action === "abort";
    const open = Object.values(useDocumentBuffers.getState().documents).filter(
      (document) =>
        document.workspaceRoot === workspaceRoot && (affectsAll || targets.has(document.path)),
    );
    if (
      ["stage", "discard", "resolve", "branch-switch", "abort"].includes(action) &&
      open.some((document) => document.saving || isDocumentDirty(document))
    ) {
      setError("Save or discard the affected editor drafts before changing their Git state.");
      return;
    }
    if (["discard", "commit", "resolve", "branch-switch", "abort"].includes(action) && !confirmed) {
      setConfirmation({ action, details: { ...details, paths } });
      return;
    }
    const current = epoch.current;
    operation.current = true;
    setBusy(true);
    setError(null);
    const id = `git.${action}` as CapabilityActionId;
    const executed = await runCapability(id, () => ({
      handlers: {
        [id]: async () => {
          const receipt = await gitWorkspaceAction({
            workspace_root: workspaceRoot,
            expected_token: snapshot.token,
            operation: action,
            ...details,
            paths: ["commit", "branch-create", "branch-switch", "abort"].includes(action)
              ? []
              : paths,
            ...(action === "commit" ? { message: message.trim() } : {}),
          });
          if (typeof receipt !== "string" || !receipt.trim())
            throw new Error("Git did not return an action receipt.");
          if (["discard", "resolve", "branch-switch", "abort"].includes(action))
            await Promise.allSettled(open.map((document) => checkExternalChange(document.key)));
          if (current === epoch.current) {
            setResult(receipt);
            if (action === "commit") setMessage("");
            setRefresh((value) => value + 1);
            void loadChanges();
          }
        },
      },
      snapshot: {
        services: {
          git: {
            status: "ready",
            verifiedBy: "native-git-snapshot/v1",
            supportedActions: snapshot.supported_actions.filter(
              (id): id is CapabilityActionId => capabilityById(id) !== undefined,
            ),
          },
        },
        permissionRequests: {
          "git.commit": { kind: "git", name: "git commit", target: workspaceRoot },
        },
        evaluatePermission: () => ({
          effect: confirmed ? "allow" : "prompt",
          reason: "Confirm the staged commit before writing it.",
        }),
      },
    }));
    if (current !== epoch.current) return;
    operation.current = false;
    setBusy(false);
    setConfirmation(null);
    if (executed.status !== "executed")
      setError(executed.status === "failed" ? executed.reason : executed.availability.reason);
  }

  const working = snapshot ? [...snapshot.status.unstaged, ...snapshot.status.untracked] : [];
  const can = (action: string) => snapshot?.supported_actions.includes(`git.${action}`) === true;
  const canDiscard =
    snapshot &&
    selection.group === "working" &&
    selection.paths.every((path) =>
      snapshot.status.unstaged.some((entry) => entry.path === path && entry.x === " "),
    );
  return (
    <section
      aria-label="Git working tree"
      className="zoc-scroll flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-3 font-ui text-[11.5px] text-text-2"
    >
      <div className="flex items-center justify-between">
        <h3 className="font-semibold text-text-1">
          Git{snapshot?.status.branch ? ` · ${snapshot.status.branch}` : ""}
        </h3>
        <button
          type="button"
          className={BUTTON}
          disabled={busy}
          onClick={() => setRefresh((value) => value + 1)}
        >
          Refresh Git
        </button>
      </div>
      {error ? (
        <p role="alert" className="text-del">
          {error}
        </p>
      ) : null}
      {result ? (
        <p role="status" className="text-add">
          {result}
        </p>
      ) : null}
      {!snapshot && !error ? <p>Reading the working tree…</p> : null}
      {snapshot ? (
        <>
          <GitBranchControls
            key={`branches:${workspaceRoot}`}
            snapshot={snapshot}
            busy={busy}
            onAction={(action, branch) => void act(action, false, { branch, paths: [] })}
            onDraftChange={() => setConfirmation(null)}
          />
          {snapshot.status.is_repo ? (
            <GitHubPrControls
              key={workspaceRoot}
              workspaceRoot={workspaceRoot}
              currentBranch={snapshot.status.branch}
            />
          ) : null}
          <GitConflictControls
            key={`conflicts:${workspaceRoot}`}
            snapshot={snapshot}
            busy={busy}
            onResolve={(details) => void act("resolve", false, details)}
            onAbort={() => void act("abort", false, { paths: [] })}
            onDraftChange={() => setConfirmation(null)}
          />
          {(
            [
              { label: "Staged", group: "staged" as const, rows: snapshot.status.staged },
              { label: "Working changes", group: "working" as const, rows: working },
            ] as const
          ).map(({ label, group, rows }) => (
            <div key={group} className="flex flex-col gap-1">
              <h4 className="font-semibold text-text-1">
                {label} · {rows.length}
              </h4>
              {rows.length === 0 ? (
                <p className="text-text-3">None</p>
              ) : (
                rows.map((entry) => (
                  <div
                    key={entry.path}
                    className="flex items-center gap-2 rounded-chip border border-border p-2"
                  >
                    <input
                      type="checkbox"
                      aria-label={`Select ${group} ${entry.path}`}
                      disabled={busy}
                      checked={selection.group === group && selection.paths.includes(entry.path)}
                      onChange={(event) => {
                        setConfirmation(null);
                        setSelection((old) => ({
                          group,
                          paths: event.target.checked
                            ? [...(old.group === group ? old.paths : []), entry.path]
                            : old.paths.filter((path) => path !== entry.path),
                        }));
                      }}
                    />
                    <button
                      type="button"
                      className="min-w-0 flex-1 truncate text-left font-mono text-text-1"
                      title={entry.path}
                      onClick={() => {
                        onSelect?.({
                          id: entry.path,
                          name: entry.path.split("/").at(-1) ?? entry.path,
                          path: entry.path.split("/").slice(0, -1).join("/"),
                          status: entry.label === "Untracked" ? "A" : "M",
                          added: null,
                          removed: null,
                          unstaged: group === "working",
                        });
                        onOpenDiff?.();
                      }}
                    >
                      {entry.path}
                    </button>
                    <span className="text-[10px] text-text-3">{entry.label}</span>
                  </div>
                ))
              )}
            </div>
          ))}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              className={BUTTON}
              disabled={
                busy ||
                !can("stage") ||
                selection.group !== "working" ||
                selection.paths.length === 0
              }
              onClick={() => void act("stage")}
            >
              Stage selected
            </button>
            <button
              type="button"
              className={BUTTON}
              disabled={
                busy ||
                !can("unstage") ||
                selection.group !== "staged" ||
                selection.paths.length === 0
              }
              onClick={() => void act("unstage")}
            >
              Unstage selected
            </button>
            <button
              type="button"
              className={BUTTON}
              disabled={busy || !can("discard") || !canDiscard || selection.paths.length === 0}
              onClick={() => void act("discard")}
            >
              Discard selected
            </button>
          </div>
          {snapshot.status.conflicts.length ? (
            <p role="alert" className="text-warn">
              Resolve {snapshot.status.conflicts.length} conflicting files before committing.
            </p>
          ) : null}
          <label className="flex flex-col gap-1">
            Commit message
            <textarea
              aria-label="Commit message"
              className="rounded-chip border border-border bg-bg-2 p-2 font-mono text-[11px] text-text-1"
              rows={2}
              value={message}
              disabled={busy}
              onChange={(event) => {
                setConfirmation(null);
                setMessage(event.target.value);
              }}
            />
          </label>
          <button
            type="button"
            className={BUTTON}
            disabled={
              busy ||
              !can("commit") ||
              !message.trim() ||
              (snapshot.status.staged.length === 0 && snapshot.operation !== "merge") ||
              snapshot.status.conflicts.length > 0
            }
            onClick={() => void act("commit")}
          >
            {snapshot.operation === "merge" ? "Complete merge commit" : "Commit staged files"}
          </button>
          {confirmation ? (
            <div
              role="group"
              aria-label="Confirm Git action"
              className="flex flex-col gap-2 rounded-chip border border-warn p-2"
            >
              <p>
                {confirmation.action === "discard"
                  ? `Restore ${confirmation.details.paths?.length ?? 0} selected files to the index version? A recovery checkpoint will be saved first.`
                  : confirmation.action === "commit"
                    ? `Commit ${snapshot.status.staged.length} staged files with this message?`
                    : confirmation.action === "branch-switch"
                      ? `Switch to local branch ${confirmation.details.branch}? Changed file contents are saved in a recovery checkpoint first.`
                      : confirmation.action === "resolve"
                        ? `Resolve ${confirmation.details.paths?.[0]} using ${confirmation.details.resolution}, and stage it? Current file contents are saved for recovery.`
                        : "Abort this merge? Current changed file contents are saved for recovery. Restoring the checkpoint restores files; the merge state ends."}
              </p>
              <div className="flex gap-2">
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  onClick={() => void act(confirmation.action, true, confirmation.details)}
                >
                  {confirmation.action === "discard"
                    ? "Confirm discard"
                    : confirmation.action === "commit"
                      ? "Confirm staged commit"
                      : confirmation.action === "branch-switch"
                        ? "Confirm branch switch"
                        : confirmation.action === "resolve"
                          ? "Confirm conflict resolution"
                          : "Confirm merge abort"}
                </button>
                <button
                  type="button"
                  className={BUTTON}
                  disabled={busy}
                  onClick={() => setConfirmation(null)}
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
/** Feature: zoc-agent-chat-rebuild R10 — snapshot-bound local Git actions and recovery. */
