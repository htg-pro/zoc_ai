/** Feature: zoc-agent-chat-rebuild, R12.1, R12.3, R15.6. */
import * as Dialog from "@radix-ui/react-dialog";
import { useState } from "react";
import { Button } from "@/components/ui";
import { wireProviderId } from "@/lib/providers";
import { terminalMatchesWorkspace } from "@/lib/terminal-cwd";
import { getTerminalCwd } from "@/lib/terminal-manager";
import { currentViewerContext } from "@/lib/viewer-context";
import { readAgentChat, useAgentChat } from "@/screens/agent-chat-store";
import { saveReplyDraft } from "@/screens/agent-chat-actions";
import { useScreen } from "@/screens/nav";
import { patchWorkingPage, readWorkingPage, useWorkingPage } from "@/screens/working-page-store";
import { readDock, paneOutput } from "@/shell/dock-store";
import { readProblems } from "@/shell/problems-store";
import { saveWorkingDraft } from "../working-session-draft";
import {
  SNAPSHOT_CHARACTERS,
  SNAPSHOT_LIMIT,
  type WorkspaceContextSnapshot,
} from "./snapshot-attachment";

type Kind = WorkspaceContextSnapshot["kind"];
type Review = { owner: string; snapshot: WorkspaceContextSnapshot };
const label = { diagnostics: "Workspace diagnostics", terminal: "Terminal output" };

function capture(kind: Kind, root: string) {
  if (kind === "terminal") {
    const { activePaneId } = readDock();
    if (activePaneId === null || !terminalMatchesWorkspace(getTerminalCwd(activePaneId), root))
      return null;
    const text = paneOutput(activePaneId);
    return { text: text.slice(-SNAPSHOT_CHARACTERS), truncated: text.length > SNAPSHOT_CHARACTERS };
  }
  const problems = readProblems();
  if (problems.workspaceRoot !== root) return null;
  const lines: string[] = [];
  let length = 0;
  for (const list of Object.values(problems.byFile)) {
    for (const item of list) {
      const line = `${item.file}:${item.line}:${item.column} ${item.severity} [${item.source}] ${item.message}`;
      const available = SNAPSHOT_CHARACTERS - length - (lines.length === 0 ? 0 : 1);
      if (line.length > available)
        return {
          text: [...lines, line.slice(0, Math.max(0, available))]
            .join("\n")
            .slice(0, SNAPSHOT_CHARACTERS),
          truncated: true,
        };
      lines.push(line);
      length += line.length + (lines.length === 1 ? 0 : 1);
    }
  }
  return { text: lines.join("\n"), truncated: false };
}

export function WorkspaceSnapshots() {
  const page = useWorkingPage();
  const chat = useAgentChat();
  const screen = useScreen();
  const reply = screen === "agent-chat";
  const owner = reply ? chat.sessionId : `draft:${page.draftEpoch ?? 0}`;
  const root = page.workspaceRoot;
  const model = reply ? chat.model : page.model;
  const blocked =
    currentViewerContext().readOnly ||
    (screen !== "new-session" && !reply) ||
    root === null ||
    model === null ||
    owner === null ||
    page.submitting ||
    (reply && (chat.workspaceRoot !== root || chat.restoration !== null || chat.sending));
  const destination = model === null ? null : `${wireProviderId(model.provider)}/${model.model}`;
  const [review, setReview] = useState<Review | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  if (blocked || destination === null) return null;

  function open(kind: Kind) {
    if (root === null || owner === null || destination === null) return;
    const captured = capture(kind, root);
    if (!captured?.text.trim()) {
      setNotice(
        kind === "terminal"
          ? "No output from this workspace's active terminal."
          : "Run a check in Problems first.",
      );
      return;
    }
    setNotice(null);
    setReview({
      owner,
      snapshot: {
        kind,
        path: label[kind],
        workspaceRoot: root,
        destinationModel: destination,
        excerpt: captured.text,
        truncated: captured.truncated,
      },
    });
  }

  function attach() {
    if (review === null) return;
    const currentPage = readWorkingPage();
    const currentChat = readAgentChat();
    const currentOwner = reply ? currentChat.sessionId : `draft:${currentPage.draftEpoch ?? 0}`;
    const currentModel = reply ? currentChat.model : currentPage.model;
    const snapshot = review.snapshot;
    if (
      currentOwner !== review.owner ||
      snapshot.workspaceRoot !== currentPage.workspaceRoot ||
      currentPage.submitting ||
      (reply &&
        (currentChat.workspaceRoot !== currentPage.workspaceRoot ||
          currentChat.restoration !== null ||
          currentChat.sending)) ||
      currentModel === null ||
      `${wireProviderId(currentModel.provider)}/${currentModel.model}` !== snapshot.destinationModel
    ) {
      setReview(null);
      setNotice("The session, workspace or model changed. Review the snapshot again.");
      return;
    }
    if (
      currentPage.attachments.length >= 200 ||
      currentPage.attachments.filter((item) => item.snapshot !== undefined).length >= SNAPSHOT_LIMIT
    ) {
      setReview(null);
      setNotice("Remove an attached snapshot before adding another.");
      return;
    }
    patchWorkingPage({
      attachments: [
        ...currentPage.attachments,
        {
          token: `snapshot-${crypto.randomUUID()}`,
          path: snapshot.path,
          name: snapshot.path,
          snapshot,
        },
      ],
    });
    if (reply) saveReplyDraft();
    else void saveWorkingDraft().catch(() => undefined);
    setReview(null);
    setNotice(`${snapshot.path} attached to the next run.`);
  }

  return (
    <section aria-label="Workspace snapshots" className="flex flex-col gap-2">
      <div className="flex flex-wrap gap-2">
        <Button size="sm" variant="secondary" onClick={() => open("diagnostics")}>
          Review diagnostics
        </Button>
        <Button size="sm" variant="secondary" onClick={() => open("terminal")}>
          Review terminal output
        </Button>
      </div>
      {notice === null ? null : (
        <p role="status" className="text-[11px] text-text-2">
          {notice}
        </p>
      )}
      <Dialog.Root
        open={review !== null}
        onOpenChange={(isOpen) => {
          if (!isOpen) setReview(null);
        }}
      >
        {review === null ? null : (
          <Dialog.Portal>
            <Dialog.Overlay className="fixed inset-0 z-50 bg-backdrop" />
            <Dialog.Content className="fixed left-1/2 top-1/2 z-50 flex w-[min(92vw,42rem)] -translate-x-1/2 -translate-y-1/2 flex-col gap-3 rounded-md border border-border bg-bg-1 p-4 text-text-1">
              <Dialog.Title className="font-semibold">{review.snapshot.path}</Dialog.Title>
              <Dialog.Description className="text-[12px] text-text-2">
                Model {review.snapshot.destinationModel}. This excerpt will be saved with the draft
                and sent with the next run.
                {review.snapshot.truncated ? " Output was shortened." : ""}
              </Dialog.Description>
              <pre className="max-h-[45vh] overflow-auto whitespace-pre-wrap break-words rounded-md bg-bg-0 p-3 text-[11px]">
                {review.snapshot.excerpt}
              </pre>
              <div className="flex justify-end gap-2">
                <Dialog.Close asChild>
                  <Button size="sm" variant="secondary">
                    Cancel
                  </Button>
                </Dialog.Close>
                <Button size="sm" onClick={attach}>
                  Attach to draft
                </Button>
              </div>
            </Dialog.Content>
          </Dialog.Portal>
        )}
      </Dialog.Root>
    </section>
  );
}
