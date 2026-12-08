/** Feature: zoc-agent-chat-rebuild, task 21, R9.1, R33.1. */
import type { ZocUIMessage } from "@/features/chat/wire/ui-message";

/** The most recent run's actual assembled sources, including durable metadata on reopen. */
export function ContextReceipt({ message }: { message: ZocUIMessage | undefined }) {
  const entries = message?.metadata?.contextManifest?.entries ?? [];
  const citations = message?.metadata?.knowledgeCitations ?? [];
  const sourceParts = message?.parts.filter((part) => part.type === "data-zoc-source") ?? [];
  if (entries.length === 0 && citations.length === 0 && sourceParts.length === 0) return null;
  return (
    <section
      aria-label="Run context receipts"
      className="flex flex-col gap-2 border-t border-border pt-3 font-ui text-[11px] text-text-2"
    >
      <h3 className="font-semibold text-text-1">Context used by the last run</h3>
      <p className="text-text-3">
        Sources are untrusted input. These receipts describe the content used by this run.
      </p>
      {entries.map((entry, index) => (
        <details
          key={`${entry.kind}:${entry.path}:${index}`}
          className="rounded-chip border border-border bg-bg-1 p-2"
        >
          <summary className="cursor-pointer break-all text-text-1">
            {entry.kind} · {entry.path}
          </summary>
          <dl className="mt-2 flex flex-col gap-1 break-all">
            <div>
              <dt className="inline text-text-3">Content hash: </dt>
              <dd className="inline font-mono">{entry.hash}</dd>
            </div>
            {entry.ranges?.length ? (
              <div>
                <dt className="inline text-text-3">Range: </dt>
                <dd className="inline">
                  {entry.ranges
                    .map((range) =>
                      range.startColumn == null || range.endColumn == null
                        ? `${range.startLine}–${range.endLine}`
                        : `${range.startLine}:${range.startColumn}–${range.endLine}:${range.endColumn}`,
                    )
                    .join(", ")}
                </dd>
              </div>
            ) : null}
            <div>
              <dt className="inline text-text-3">Estimated tokens: </dt>
              <dd className="inline">{entry.estimatedTokens}</dd>
            </div>
            <div>
              <dt className="inline text-text-3">Truncated: </dt>
              <dd className="inline">{entry.truncated ? "Yes" : "No"}</dd>
            </div>
            {entry.destinationModel ? (
              <div>
                <dt className="inline text-text-3">Destination model: </dt>
                <dd className="inline">{entry.destinationModel}</dd>
              </div>
            ) : null}
            {entry.sourceId ? (
              <div>
                <dt className="inline text-text-3">Source: </dt>
                <dd className="inline font-mono">
                  {entry.sourceId} · revision {entry.sourceRevision ?? "unknown"}
                </dd>
              </div>
            ) : null}
            {entry.sourceHash ? (
              <div>
                <dt className="inline text-text-3">Source hash: </dt>
                <dd className="inline font-mono">{entry.sourceHash}</dd>
              </div>
            ) : null}
          </dl>
          {typeof entry.excerpt === "string" ? (
            <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-[10.5px]">
              {entry.excerpt}
            </pre>
          ) : null}
        </details>
      ))}
      {citations.map((citation) => (
        <details
          key={`${citation.sourceId}:${citation.sourceRevision}:${citation.page ?? 0}:${citation.lineStart}`}
          className="rounded-chip border border-border bg-bg-1 p-2"
        >
          <summary className="cursor-pointer break-all text-text-1">
            {citation.sourceTitle} · {citation.page != null && `page ${citation.page}, `}
            lines {citation.lineStart}–{citation.lineEnd}
          </summary>
          <p className="mt-2 break-all font-mono">
            {citation.sourcePath} · revision {citation.sourceRevision}
          </p>
          <p className="break-all font-mono text-text-3">{citation.contentHash}</p>
          {citation.searchMode === "hybrid" ? (
            <p className="text-text-3">Reranked with local embeddings.</p>
          ) : null}
          <pre className="mt-2 whitespace-pre-wrap break-words font-mono text-[10.5px]">
            {citation.excerpt}
          </pre>
        </details>
      ))}
      {sourceParts
        .flatMap((part) => part.data.sources)
        .map((source) => (
          <p key={source.sourceId} className="break-all">
            Retrieved source: {source.title ?? source.url ?? source.sourceId}
          </p>
        ))}
    </section>
  );
}
