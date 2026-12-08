/** Feature: zoc-agent-chat-rebuild, R15.2. */
import type { TranscriptDraft } from "@zoc-studio/shared-types";
import {
  assertReadableTranscript,
  getWorkspaceServicesClient,
  WorkspaceServicesRequestError,
} from "@/lib/workspace-services-client";
import {
  clearConversationSaveFailure,
  reportConversationSaveFailure,
} from "./conversation-save-state";

interface PendingDraft {
  draft: TranscriptDraft;
  generation: number;
  operationId: string;
  timer?: ReturnType<typeof setTimeout>;
  saving?: Promise<void>;
  onError: (error: unknown) => void;
}
const pending = new Map<string, PendingDraft>();

/** Drafts are keyed by durable conversation identity, never by whichever screen is visible later. */
export function queueSessionDraft(
  sessionId: string,
  draft: TranscriptDraft,
  onError: (error: unknown) => void,
): void {
  const current = pending.get(sessionId);
  clearTimeout(current?.timer);
  const entry: PendingDraft = current ?? {
    draft,
    generation: 0,
    operationId: crypto.randomUUID(),
    onError,
  };
  entry.draft = draft;
  entry.generation += 1;
  entry.operationId = crypto.randomUUID();
  entry.onError = onError;
  pending.set(sessionId, entry);
  entry.timer = setTimeout(() => {
    void flushSessionDraft(sessionId).catch(() => undefined);
  }, 200);
}

export async function flushSessionDraft(sessionId: string): Promise<void> {
  const entry = pending.get(sessionId);
  if (!entry) return;
  clearTimeout(entry.timer);
  entry.timer = undefined;
  if (entry.saving) return entry.saving;
  const save = (async () => {
    const client = await getWorkspaceServicesClient();
    for (;;) {
      const { draft, generation, operationId } = entry;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = await client.getTranscript(sessionId);
        assertReadableTranscript(current);
        try {
          await client.applyTranscriptOperations(sessionId, {
            expectedRevision: current.revision,
            operationId,
            operations: [{ type: "set-draft", draft }],
          });
          break;
        } catch (error) {
          const detail =
            error instanceof WorkspaceServicesRequestError
              ? (error.body as { detail?: { code?: string } })?.detail
              : undefined;
          if (detail?.code !== "transcript_revision_conflict" || attempt === 2) throw error;
        }
      }
      if (generation === entry.generation) {
        // Retire this exact generation before yielding to callers of the completed write.
        // A newer draft queued by another promise reaction must get its own pending entry.
        if (pending.get(sessionId) === entry) pending.delete(sessionId);
        clearConversationSaveFailure(sessionId, "draft");
        return;
      }
    }
  })();
  entry.saving = save;
  try {
    await save;
  } catch (error) {
    reportConversationSaveFailure(sessionId, {
      key: "draft",
      message: `Draft save failed: ${error instanceof Error ? error.message : "Workspace storage is unavailable."}`,
      retry: () => flushSessionDraft(sessionId),
    });
    entry.onError(error);
    throw error;
  } finally {
    entry.saving = undefined;
  }
}
