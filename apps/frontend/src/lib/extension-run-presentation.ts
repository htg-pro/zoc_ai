import { reopenAgentChatSession } from "@/screens/agent-chat-actions";
import { readAgentChat } from "@/screens/agent-chat-store";
import { preloadScreen } from "@/screens/lazy";
import { goToScreen } from "@/screens/nav";
import { readWorkingPage } from "@/screens/working-page-store";
import { flushWorkingDraft } from "@/screens/working-page-actions";
import { doneOfMessage } from "@/features/chat/canonical-presentation";

export interface ExtensionRunPresentation {
  runId: string;
  sessionId: string;
  workspaceRoot: string;
}

let presentationGeneration = 0;

/** Mount the exact durable owner so command approvals, receipts and cancel remain inspectable. */
export async function presentExtensionRun(run: ExtensionRunPresentation): Promise<void> {
  const generation = ++presentationGeneration;
  const assertWorkspace = () => {
    if (generation !== presentationGeneration) {
      throw new Error("A newer extension command superseded this presentation. Inspect the cancelled run in its saved conversation.");
    }
    if (readWorkingPage().workspaceRoot !== run.workspaceRoot) {
      throw new Error(
        "The workspace changed before the extension command could be displayed. Open its saved conversation to inspect the run.",
      );
    }
  };
  assertWorkspace();
  await preloadScreen("agent-chat");
  assertWorkspace();
  await flushWorkingDraft();
  assertWorkspace();
  await reopenAgentChatSession(run.sessionId, run.runId);
  assertWorkspace();
  const chat = readAgentChat();
  const turn = chat.turns.find((item) => item.runId === run.runId);
  if (
    chat.sessionId !== run.sessionId ||
    chat.workspaceRoot !== run.workspaceRoot ||
    !turn ||
    (chat.attachedRunId !== run.runId && !doneOfMessage(turn.message)) ||
    (chat.attachedRunId != null && chat.attachedRunId !== run.runId)
  ) {
    throw new Error(
      "The extension command conversation could not be opened. The admitted run must be cancelled before retrying; its saved receipts remain inspectable.",
    );
  }
  goToScreen("agent-chat");
}
