/** Feature: zoc-agent-chat-rebuild R10 — local branches from reviewed Git refs. */
import { useState } from "react";
import { Select } from "@/components/ui";
import type { GitWorkspaceSnapshot } from "@/lib/tauri-bridge";
const BUTTON =
  "rounded-chip border border-border-2 bg-bg-3 px-2 py-1 text-[11px] text-text-1 disabled:opacity-40";
export function GitBranchControls({
  snapshot,
  busy,
  onAction,
  onDraftChange,
}: {
  snapshot: GitWorkspaceSnapshot;
  busy: boolean;
  onAction: (operation: "branch-create" | "branch-switch", branch: string) => void;
  onDraftChange: () => void;
}) {
  const [name, setName] = useState("");
  const [target, setTarget] = useState("");
  const branches = snapshot.branches ?? [];
  const dirty =
    snapshot.status.staged.length +
      snapshot.status.unstaged.length +
      snapshot.status.untracked.length +
      snapshot.status.conflicts.length >
    0;
  return (
    <section
      aria-label="Local branches"
      className="flex flex-col gap-2 border-t border-border pt-3"
    >
      <h4 className="font-semibold text-text-1">Local branches · {branches.length}</h4>
      <Select
        label="Local branch to switch to"
        placeholder="Choose a local branch"
        value={target}
        disabled={busy || !!snapshot.operation}
        onValueChange={(value) => {
          setTarget(value);
          onDraftChange();
        }}
        options={branches
          .filter((branch) => !branch.name.startsWith("zoc/"))
          .map((branch) => ({
            value: branch.name,
            label: branch.name,
            hint: branch.current
              ? "Current"
              : branch.checked_out
                ? "Active in another worktree"
                : branch.head.slice(0, 8),
            disabled: branch.checked_out,
          }))}
      />
      <button
        type="button"
        className={BUTTON}
        disabled={
          busy ||
          dirty ||
          !target ||
          !branches.some((branch) => branch.name === target && !branch.checked_out) ||
          !!snapshot.operation ||
          !snapshot.supported_actions.includes("git.branch-switch")
        }
        onClick={() => onAction("branch-switch", target)}
      >
        Review branch switch
      </button>
      {dirty ? (
        <p>Commit or discard working and staged changes before switching branches.</p>
      ) : null}
      <label className="flex flex-col gap-1">
        New local branch
        <input
          aria-label="New local branch"
          className="rounded-chip border border-border bg-bg-2 p-2 font-mono text-[11px] text-text-1"
          value={name}
          disabled={busy || !!snapshot.operation}
          onChange={(event) => {
            setName(event.target.value);
            onDraftChange();
          }}
        />
      </label>
      <p className="text-text-3">
        Create from the current commit. The current branch stays active.
      </p>
      <button
        type="button"
        className={BUTTON}
        disabled={busy || !name.trim() || !snapshot.supported_actions.includes("git.branch-create")}
        onClick={() => onAction("branch-create", name.trim())}
      >
        Create local branch
      </button>
    </section>
  );
}
