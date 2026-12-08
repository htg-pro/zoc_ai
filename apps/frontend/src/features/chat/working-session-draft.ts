/** First-session composer persistence. Feature: zoc-agent-chat-rebuild, R15.2. */
import type { TranscriptDraft } from "@zoc-studio/shared-types";
import { getWorkspaceServicesClient } from "@/lib/workspace-services-client";
import { patchWorkingPage, readWorkingPage } from "@/screens/working-page-store";
import { queueSessionDraft } from "./session-drafts";

interface DraftCreation {
  root: string;
  epoch: number;
  draft: TranscriptDraft;
  promise: Promise<string>;
}
let creation: DraftCreation | null = null;

export function workingDraftTitle(text: string): string {
  const line = (text.split("\n")[0] ?? text).trim();
  return line.length > 60 ? `${line.slice(0, 57)}…` : line || "New session";
}

function currentScope(root: string, epoch: number): boolean {
  const page = readWorkingPage();
  return page.workspaceRoot === root && (page.draftEpoch ?? 0) === epoch;
}

function queue(sessionId: string, draft: TranscriptDraft, root: string, epoch: number): void {
  queueSessionDraft(sessionId, draft, (error) => {
    if (currentScope(root, epoch))
      patchWorkingPage({
        draftSaveError: `Draft could not be saved. ${error instanceof Error ? error.message : "Workspace storage is unavailable."}`,
      });
  });
}

/** One creation per draft. Late results preserve the old draft without selecting its session. */
export async function saveWorkingDraft(): Promise<string | null> {
  const page = readWorkingPage();
  const root = page.workspaceRoot;
  if (!root) return null;
  const epoch = page.draftEpoch ?? 0;
  const draft: TranscriptDraft = {
    text: page.prompt,
    attachments: page.attachments.map((attachment) => ({ ...attachment })),
  };
  const sessionId = page.startedSessionWorkspaceRoot === root ? page.startedSessionId : null;
  if (sessionId) {
    queue(sessionId, draft, root, epoch);
    patchWorkingPage({ draftSaveError: null });
    return sessionId;
  }
  if (creation?.root === root && creation.epoch === epoch) {
    creation.draft = draft;
    return creation.promise;
  }
  if (!draft.text.trim() && draft.attachments.length === 0) return null;
  const entry: DraftCreation = { root, epoch, draft, promise: Promise.resolve("") };
  creation = entry;
  entry.promise = (async () => {
    try {
      const client = await getWorkspaceServicesClient();
      const created = await client.createSession({
        title: workingDraftTitle(entry.draft.text),
        workspace_root: root,
        ...(page.model ? { provider: page.model.provider, model: page.model.model } : {}),
      });
      queue(created.id, entry.draft, root, epoch);
      if (currentScope(root, epoch))
        patchWorkingPage({
          startedSessionId: created.id,
          startedSessionWorkspaceRoot: root,
          draftSaveError: null,
        });
      return created.id;
    } catch (error) {
      if (currentScope(root, epoch))
        patchWorkingPage({
          draftSaveError: `Draft could not be saved. ${error instanceof Error ? error.message : "Workspace storage is unavailable."}`,
        });
      throw error;
    } finally {
      if (creation === entry) creation = null;
    }
  })();
  return entry.promise;
}

export function setWorkingPrompt(prompt: string): void {
  patchWorkingPage({ prompt, error: null });
  void saveWorkingDraft().catch(() => undefined);
}
