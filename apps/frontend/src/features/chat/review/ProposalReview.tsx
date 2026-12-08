/** Feature: zoc-agent-chat-rebuild, R8.4. */
import { useState } from "react";
import type { DiffPart } from "@zoc-studio/shared-types";
import { Button } from "@/components/ui/Button";
import { decideApproval } from "@/screens/agent-chat-actions";
import { isLive, useAgentChat } from "@/screens/agent-chat-store";

/** The mounted review approves one immutable tool proposal through its original run owner. */
export function ProposalReview({ diffs }: { diffs: readonly DiffPart[] }) {
  const groups = new Map<string, DiffPart[]>();
  for (const diff of diffs) {
    const key = diff.proposalId ?? `legacy:${diff.planId}:${diff.seq}`;
    const group = groups.get(key) ?? [];
    group.push(diff); groups.set(key, group);
  }
  return <>{[...groups].map(([key, files]) => <Proposal key={key} files={files} proposalId={files[0]?.proposalId ?? null} />)}</>;
}

function Proposal({ files, proposalId }: { files: readonly DiffPart[]; proposalId: string | null }) {
  const chat = useAgentChat();
  const [hunks, setHunks] = useState<ReadonlySet<string>>(new Set());
  const [paths, setPaths] = useState<ReadonlySet<string>>(new Set());
  const latest = chat.turns.find((turn) => turn.runId === files[0]?.runId);
  const request = latest?.message?.parts.filter((part) => part.type === "data-zoc-permission" && part.data.proposalId === proposalId).at(-1);
  const permission = request?.type === "data-zoc-permission" ? request.data : null;
  const decided = permission?.decision != null || (permission && chat.decisions[permission.requestId] != null);
  const expired = permission ? Date.parse(permission.expiresAt) <= Date.now() : false;
  const available = !!proposalId && !!permission && latest?.runId === (chat.attachedRunId ?? chat.turns.at(-1)?.runId) && isLive(chat) && !decided && !expired;
  const selected = hunks.size + paths.size;
  const toggle = (kind: "hunk" | "file", id: string, checked: boolean) => {
    const setter = kind === "hunk" ? setHunks : setPaths;
    setter((current) => { const next = new Set(current); if (checked) next.add(id); else next.delete(id); return next; });
  };
  const apply = () => {
    if (!available || !permission || !proposalId) return;
    void decideApproval(permission.requestId, "approve", { proposalId, hunkIds: [...hunks], acceptedFiles: [...paths] });
  };
  return <section aria-label="Review proposed changes" className="mt-3 space-y-3 rounded-md border border-border-1 p-3 text-[12.5px]">
    {files.map((file) => <div key={`${file.path}:${file.seq}`}>
      <p className="font-semibold text-text-1">{file.action} <code>{file.path}</code></p>
      <p className="text-[11px] text-text-3">Base: {file.baseDigest}{file.stale ? " · changed on disk" : ""}</p>
      {file.hunks.length === 0 && file.action === "rename" ? <label className="mt-2 flex items-center gap-2"><input type="checkbox" disabled={!available || file.stale} checked={paths.has(file.path)} onChange={(event) => toggle("file", file.path, event.target.checked)} />Accept rename from {file.sourcePath}</label> : null}
      {file.hunks.map((hunk) => <div key={hunk.hunkId} className="mt-2 rounded-md border border-border-1 p-2">
        <label className="flex items-center gap-2 text-text-1"><input type="checkbox" disabled={!available || file.stale} checked={hunks.has(hunk.hunkId)} onChange={(event) => toggle("hunk", hunk.hunkId, event.target.checked)} />Accept {file.path}, lines {hunk.oldStart}–{Math.max(hunk.oldStart, hunk.oldStart + hunk.oldLines - 1)}</label>
        <pre className="mt-2 max-h-[320px] overflow-auto whitespace-pre-wrap font-mono text-[11px] text-text-2">{hunk.patch}</pre>
      </div>)}
    </div>)}
    <div className="flex flex-wrap items-center gap-2">
      <Button size="sm" disabled={!available || selected === 0 || chat.deciding !== null} onClick={apply}>Apply {selected} selected {selected === 1 ? "change" : "changes"}</Button>
      {available && permission ? <Button size="sm" variant="secondary" disabled={chat.deciding !== null} onClick={() => { void decideApproval(permission.requestId, "reject"); }}>Discard proposal</Button> : null}
      <span role="status" className="text-[11px] text-text-3">{decided ? "Decision recorded; inspect the tool receipt for the result." : expired ? "Approval expired. Start a new run to propose updated changes." : !available ? "Saved proposal; its run is unavailable for approval." : "The backend checks base hashes before writing."}</span>
    </div>
  </section>;
}
