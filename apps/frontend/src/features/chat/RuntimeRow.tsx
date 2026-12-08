/** Feature: zoc-agent-chat-rebuild, R7.1, R7.2. */
import type { TranscriptRow } from "./transcript-model";
import { Markdown } from "./markdown/Markdown";
import { ProposalReview } from "./review/ProposalReview";
import { WorktreeReview } from "./worktree/WorktreeReview";

/** Details remain inspectable even when a provider sends an unfamiliar structured part. */
export function RuntimeRow({ row }: { row: TranscriptRow }) {
  if (row.kind === "activity") {
    const { progress } = row;
    const unsettled = progress.state === "queued" || progress.state === "running";
    const state = row.terminal && unsettled ? "outcome unavailable" : progress.state;
    return (
      <details className="rounded-md border border-border-1 p-3 text-[12.5px]">
        <summary>
          {progress.kind === "hook" ? `Hook · ${progress.command}` : `Subagent · ${progress.label}`}
          {" · "}
          {state}
        </summary>
        {progress.kind === "hook" ? (
          <p className="mt-1 break-all text-text-2">
            {progress.event} · {progress.toolName}
            {progress.exitCode == null ? "" : ` · exit ${progress.exitCode}`}
            {progress.timedOut ? " · timed out" : ""}
          </p>
        ) : (
          <code className="mt-1 block break-all text-text-2">{progress.childRunId}</code>
        )}
      </details>
    );
  }
  if (row.kind === "steering")
    return (
      <aside className="rounded-md border border-border-1 p-3 text-[12.5px]">
        <p className="text-text-2">Instruction {row.steering.status}</p>
        <p className="mt-1 whitespace-pre-wrap">{row.steering.text}</p>
      </aside>
    );
  if (row.kind === "tools")
    return (
      <ol aria-label="Tool activity" className="space-y-2">
        {row.entries.map((entry) => (
          <li key={entry.toolCallId}>
            <details
              data-tool-call-id={entry.toolCallId}
              data-tool-name={entry.toolName}
              data-tool-state={entry.state}
              className="rounded-md border border-border-1 p-3 text-[12.5px]"
            >
              <summary>
                {entry.toolName} · {entry.state}
                {entry.agentName ? ` · ${entry.agentName}` : ""}
              </summary>
              <p className="mt-2 text-text-2">{entry.summary ?? entry.error?.message}</p>
              {entry.readPaths?.map((path) => (
                <div key={path}>
                  <code>Read: {path}</code>
                </div>
              ))}
              {entry.writtenPaths?.map((path) => (
                <div key={path}>
                  <code>Wrote: {path}</code>
                </div>
              ))}
              <pre className="mt-2 overflow-auto whitespace-pre-wrap text-[11px]">
                {entry.input}
              </pre>
              <pre className="mt-2 overflow-auto whitespace-pre-wrap text-[11px]">
                {entry.output}
              </pre>
            </details>
          </li>
        ))}
      </ol>
    );
  if (row.kind === "sources")
    return (
      <aside aria-label="Sources" className="rounded-md border border-border-1 p-3 text-[12.5px]">
        <strong>Sources</strong>
        {row.source.sources.map((source) => (
          <div key={source.sourceId} className="mt-2">
            {source.url ? (
              <a
                href={source.url}
                target="_blank"
                rel="noreferrer"
                className="text-accent underline"
              >
                {source.title ?? source.url}
              </a>
            ) : (
              <span>{source.title ?? source.sourceId}</span>
            )}
            {row.source.citations
              .filter((citation) => citation.sourceId === source.sourceId)
              .map((citation, index) => (
                <blockquote
                  key={index}
                  className="mt-1 border-l-2 border-border-2 pl-2 text-text-2"
                >
                  {citation.quote}
                </blockquote>
              ))}
          </div>
        ))}
      </aside>
    );
  if (row.kind === "compaction")
    return (
      <details className="rounded-md border border-border-1 p-3 text-[12.5px]">
        <summary>Context summary · {row.compaction.foldedTurnCount} turns</summary>
        <Markdown text={row.compaction.summary} />
      </details>
    );
  if (row.kind === "plan")
    return (
      <section
        aria-label="Proposed plan"
        className="rounded-md border border-border-1 p-3 text-[12.5px]"
      >
        <strong>{row.plan.title}</strong>
        {row.plan.files.map((file) => (
          <div key={file.path} className="mt-2">
            <code>{file.path}</code>
            <p className="text-text-2">{file.rationale}</p>
          </div>
        ))}
        <ProposalReview diffs={row.diffs} />
        <WorktreeReview runId={row.plan.runId} anchorId={row.id} />
      </section>
    );
  if (row.kind === "diff")
    return (
      <>
        <ProposalReview diffs={row.diffs ?? [row.diff]} />
        <WorktreeReview runId={row.diff.runId} anchorId={row.id} />
      </>
    );
  if (row.kind === "unknown")
    return (
      <p role="status" className="text-[12.5px] text-text-2">
        Unrecognized event: {row.discriminant}. Its original record is retained.
      </p>
    );
  return (
    <details className="rounded-md border border-border-1 p-3 text-[12.5px]">
      <summary>{row.kind}</summary>
      <pre className="overflow-auto whitespace-pre-wrap text-[11px]">
        {JSON.stringify(row, null, 2)}
      </pre>
    </details>
  );
}
