import { goToConversation } from "@/screens/nav";
import { readSessions } from "@/shell/sessions-store";

/** Live runs have a stream; completed runs are reconstructed from their durable diary. */
export function openSidebarSession(runId: string): void {
  const row = readSessions().sessions?.find((session) => session.id === runId);
  const title = row?.title ?? runId;
  if (row?.kind === "session") {
    goToConversation({ sessionId: row.id, runId: null, title });
    return;
  }
  const live = row?.runState === "running" || row?.runState === "review";
  goToConversation({ sessionId: null, runId, title, live });
}
