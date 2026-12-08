/**
 * The right panel's Context view — §1.1's first named tab, and the surface for
 * `features/chat/composer/context-figures.ts`.
 *
 * What the next request will carry, and what it costs: the transcript's own token figure from the run's
 * last `budget` frame, plus what the attached files add, against the model's window. `contextFigures`
 * owns every one of those numbers — the reason it takes the model reference and the census *together* is
 * R12.10, so a figure counted against one model can never be drawn against another's window, and that
 * property is the whole point of not doing this arithmetic here.
 *
 * ## The census this app can fill honestly, and the parts it cannot
 *
 * `ContextCensus` was written for the old message-list store, which had compaction and a per-message
 * window. The rebuilt path has runs and frames:
 *
 * | Field | Here |
 * |---|---|
 * | `consumedTokens` | the last `budget` frame's `tokensUsed` — the Gateway's own count |
 * | `sessionMessageCount` / `messagesInContext` | the transcript's blocks, which is what is being sent |
 * | `messagesOutOfWindow` | 0 — nothing in this path drops a turn from the window |
 * | `summaryActive` | false — compaction is the runtime's route, not this one |
 * | `measuredAgainst` | the run's model, so `estimated` is true exactly when no `budget` has arrived |
 *
 * Two zeros stated rather than invented: they are facts of this pipeline, not placeholders.
 *
 * ## Attachments are the part the user can still change
 *
 * So they get the removal list. `removalCandidates` orders by size and `removalToClear` picks the
 * smallest set that clears an overflow — the arithmetic is the panel's job rather than the reader's.
 */

import { Database, Layers, X } from "lucide-react";

import { EmptyState, IconButton, Meter } from "@/components/ui";
import type { ResolvedMention } from "@/features/chat/store";
import {
  censusSentence,
  contextFigures,
  formatTokens,
  removalCandidates,
  removalToClear,
  type ContextCensus,
  type ModelReference,
} from "@/features/chat/composer/context-figures";
import { MISSING } from "@/lib/format-elapsed";
import { KnowledgePanel } from "@/features/knowledge/KnowledgePanel";
import { ContextReceipt } from "@/features/chat/context/ContextReceipt";
import { WorkspaceSnapshots } from "@/features/chat/context/WorkspaceSnapshots";
import { useWorkspaceIndexState } from "@/features/knowledge/workspace-index-state";
import { cn } from "@/lib/utils";
import { blocksFor, lastBudget, useAgentChat } from "@/screens/agent-chat-store";
import { removeReplyAttachment } from "@/screens/agent-chat-actions";
import { useScreen } from "@/screens/nav";
import { removeAttachment } from "@/screens/working-page-actions";
import { useWorkingPage, type Attachment } from "@/screens/working-page-store";

/**
 * An attachment as the figures module sees it.
 *
 * `estimatedTokens` is a length estimate at four characters per token — the same ratio
 * `lib/context-usage` uses — and only for a file whose size we know, which here means none of them: the
 * picker records a path, not a size. So the cost is stated as unknown (0) rather than guessed, and the
 * meter's total is the Gateway's count plus nothing. A `fs_stat` per chip would make this real; it is not
 * worth a syscall per keystroke until the meter is doing something with the number.
 */
function asMention(file: Attachment): ResolvedMention {
  return {
    id: file.token,
    kind: "file",
    ref: file.token,
    label: file.name,
    estimatedTokens: file.snapshot ? Math.ceil(file.snapshot.excerpt.length / 4) : 0,
    resolved: true,
  };
}

export function ContextPanel() {
  const screen = useScreen();
  const chat = useAgentChat();
  const page = useWorkingPage();
  const sessionId =
    (page.startedRunId === null && page.startedSessionWorkspaceRoot === page.workspaceRoot
      ? page.startedSessionId
      : null) ?? (chat.workspaceRoot === page.workspaceRoot ? chat.sessionId : null);
  const index = useWorkspaceIndexState(sessionId, page.workspaceRoot);
  const budget = lastBudget(chat.turns);
  const model = chat.model ?? page.model;
  const mentions = page.attachments.map(asMention);
  const lastMessage =
    chat.workspaceRoot === page.workspaceRoot && chat.sessionId === sessionId
      ? chat.turns.at(-1)?.message
      : undefined;

  if (model === null) {
    return (
      <div className="zoc-scroll flex flex-1 flex-col gap-2 overflow-y-auto p-[10px]">
        <EmptyState
          icon={Layers}
          title="No model selected"
          hint="A context figure is only meaningful against one model's window — pick a model and this fills in."
        />
        <WorkspaceIndexSummary state={index} />
        <ContextReceipt message={lastMessage} />
        <KnowledgePanel sessionId={sessionId} workspaceRoot={page.workspaceRoot} />
      </div>
    );
  }

  const reference: ModelReference = {
    provider: model.provider,
    modelId: model.model,
    // The Gateway reports the window it actually used; before the first `budget` frame there is none, and
    // 0 is what makes `contextUsage` report an unknown rather than a fraction of a guess.
    contextLimit: budget?.tokenLimit ?? 0,
  };
  const blocks = blocksFor(chat).length;
  const census: ContextCensus = {
    messagesInContext: blocks,
    sessionMessageCount: blocks,
    messagesOutOfWindow: 0,
    summaryActive: false,
    consumedTokens: budget?.tokensUsed ?? 0,
    measuredAgainst: budget === null ? null : reference,
  };
  const figures = contextFigures({ model: reference, census, mentions });
  const toRemove = new Set(removalToClear(figures, mentions).map((row) => row.id));

  return (
    <div className="zoc-scroll flex min-h-0 flex-1 flex-col gap-[10px] overflow-y-auto p-[10px]">
      <div className="flex w-full flex-col gap-[6px] rounded-[7px] border border-border bg-bg-1 p-[9px_10px]">
        <div className="flex w-full flex-row items-baseline justify-between gap-2">
          <span className="truncate font-ui text-[11.5px] text-text-1" title={model.label}>
            {model.label}
          </span>
          <span className="shrink-0 font-mono text-[10.5px] text-text-3">
            {reference.contextLimit === 0
              ? MISSING
              : `${formatTokens(figures.usage.consumed)} / ${formatTokens(reference.contextLimit)}`}
          </span>
        </div>
        {reference.contextLimit === 0 ? null : (
          <Meter kind="ram" value={figures.usage.ratio} width={300} />
        )}
        <p className="font-ui text-[10.5px] leading-[1.5] text-text-3">
          {/* One sentence, from the module: four facts in a fixed order, "estimated" included when it is. */}
          {censusSentence(figures)}
        </p>
        {figures.overflowing ? (
          <p role="alert" className="font-ui text-[10.5px] leading-[1.5] text-del">
            {`${formatTokens(figures.overflowBy)} over the window. Remove the highlighted attachments to fit.`}
          </p>
        ) : null}
      </div>

      <WorkspaceIndexSummary state={index} />
      <ContextReceipt message={lastMessage} />
      <WorkspaceSnapshots />

      <div className="flex w-full flex-col gap-[4px]">
        <p className="px-[2px] font-ui text-[9.5px] font-semibold uppercase tracking-[0.07em] text-text-3">
          Attachments
        </p>
        {mentions.length === 0 ? (
          <p className="px-[2px] font-ui text-[10.5px] leading-[1.5] text-text-3">
            None. `@` in the composer, or the attach button, adds files to the next request.
          </p>
        ) : (
          removalCandidates(mentions).map((mention) => (
            <div
              key={mention.id}
              className={cn(
                "flex w-full flex-row items-center gap-[6px] rounded-[5px] p-[4px_6px]",
                toRemove.has(mention.id) ? "bg-del/10" : "hover:bg-bg-2",
              )}
            >
              <span
                className="min-w-0 flex-1 truncate font-mono text-[10.5px] text-text-2"
                title={mention.ref}
              >
                {mention.label ?? mention.ref}
              </span>
              <span className="shrink-0 font-mono text-[10px] text-text-3">
                {mention.estimatedTokens === 0 ? MISSING : formatTokens(mention.estimatedTokens)}
              </span>
              <IconButton
                icon={X}
                iconSize={11}
                size={20}
                tone="muted"
                label={`Remove ${mention.label ?? mention.ref}`}
                onClick={() => {
                  (screen === "agent-chat" ? removeReplyAttachment : removeAttachment)(mention.id);
                }}
              />
            </div>
          ))
        )}
      </div>
      <KnowledgePanel sessionId={sessionId} workspaceRoot={page.workspaceRoot} />
    </div>
  );
}

function WorkspaceIndexSummary({ state }: { state: ReturnType<typeof useWorkspaceIndexState> }) {
  const index = state.progress;
  return (
    <>
      {state.error ? (
        <p role="alert" className="font-ui text-[10.5px] text-warn">
          {state.error}
        </p>
      ) : null}
      {state.status ? (
        <p className="font-ui text-[10.5px] text-text-3">
          {state.status.file_count} files in the workspace index
          {state.status.watching ? " · watching changes" : ""}
        </p>
      ) : null}
      {index === null || index.type === "index.completed" ? null : (
        <div className="flex w-full items-center gap-[7px] rounded-chip border border-border bg-bg-1 p-[7px_9px]">
          <Database size={13} className="shrink-0 text-accent" aria-hidden />
          <span className="min-w-0 flex-1 font-ui text-[10.5px] text-text-2">
            {index.type === "index.error"
              ? (index.message ?? "The workspace index failed.")
              : `Indexing ${index.processedFiles} of ${index.totalFiles} files`}
          </span>
          <span className="font-mono text-[10px] text-text-3">
            {index.type === "index.error" ? MISSING : formatTokens(index.tokenCount)}
          </span>
        </div>
      )}
    </>
  );
}
