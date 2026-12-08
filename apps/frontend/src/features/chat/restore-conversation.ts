/** Feature: zoc-agent-chat-rebuild, R15.2, R16.4. */
import type { ChatTurn } from "@/screens/agent-chat-store";
import type { Attachment } from "@/screens/working-page-store";
import { isRestorableMessage } from "./transcript-persistence";
import { doneOfMessage } from "./canonical-presentation";
import { isWorkspaceContextSnapshot } from "./context/snapshot-attachment";

/** Preserve message/run identity and order while keeping legacy opaque records intact on disk. */
export function restoreConversation(records: readonly unknown[]): {
  turns: ChatTurn[];
  interrupted: boolean;
  invalidRecords: number;
} {
  const turns: ChatTurn[] = [];
  let invalidRecords = 0;
  for (const record of records) {
    if (!isRestorableMessage(record)) {
      invalidRecords += 1;
      continue;
    }
    if (record.role === "user") {
      turns.push({
        id: record.id,
        prompt: record.parts
          .filter((part) => part.type === "text")
          .map((part) => part.text)
          .join(""),
        runId: record.metadata?.runId || null,
        events: [],
      });
      continue;
    }
    if (record.role !== "assistant") continue;
    const userId = record.metadata?.userMessageId;
    const runId =
      record.metadata?.runId ||
      record.parts.filter((part) => part.type === "data-zoc-run").at(-1)?.data.runId ||
      record.id;
    let turn = userId
      ? turns.find((candidate) => candidate.id === userId)
      : turns.find((candidate) => candidate.runId === runId);
    turn ??= [...turns]
      .reverse()
      .find((candidate) => candidate.runId === null && candidate.message === undefined);
    if (!turn) {
      turn = { id: `turn_${record.id}`, prompt: "", runId, events: [] };
      turns.push(turn);
    }
    turn.runId = runId;
    turn.message = record;
  }
  return {
    turns,
    invalidRecords,
    interrupted: turns.some(
      (turn) =>
        turn.message === undefined ||
        doneOfMessage(turn.message) === null ||
        turn.message.parts.some(
          (part) => part.type === "data-zoc-run" && part.data.state === "interrupted",
        ),
    ),
  };
}
export function restoreDraftAttachments(records: readonly unknown[]): Attachment[] {
  return records.filter((item): item is Attachment => {
    if (item === null || typeof item !== "object") return false;
    const { path, token, name, snapshot } = item as Partial<Attachment>;
    return (
      typeof path === "string" &&
      typeof token === "string" &&
      typeof name === "string" &&
      (snapshot === undefined || isWorkspaceContextSnapshot(snapshot))
    );
  });
}
