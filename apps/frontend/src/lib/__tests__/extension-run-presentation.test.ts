import { beforeEach, expect, it, vi } from "vitest";
import type { ZocUIMessage } from "@/features/chat/wire/ui-message";
const seam = vi.hoisted(() => ({
  workspaceRoot: "/workspace" as string | null,
  chat: {
    sessionId: "session",
    workspaceRoot: "/workspace",
    attachedRunId: "run" as string | null,
    turns: [{ runId: "run" }] as { runId: string; message?: ZocUIMessage }[],
  },
  reopen: vi.fn(async (_session: string, _run: string) => undefined),
  preload: vi.fn(async (_screen: string) => undefined),
  flush: vi.fn(async (): Promise<void> => undefined),
  navigate: vi.fn(),
}));
vi.mock("@/screens/working-page-store", () => ({
  readWorkingPage: () => ({ workspaceRoot: seam.workspaceRoot }),
}));
vi.mock("@/screens/agent-chat-store", () => ({ readAgentChat: () => seam.chat }));
vi.mock("@/screens/agent-chat-actions", () => ({ reopenAgentChatSession: seam.reopen }));
vi.mock("@/screens/working-page-actions", () => ({ flushWorkingDraft: seam.flush }));
vi.mock("@/screens/lazy", () => ({ preloadScreen: seam.preload }));
vi.mock("@/screens/nav", () => ({ goToScreen: seam.navigate }));
import { presentExtensionRun } from "../extension-run-presentation";
const run = { runId: "run", sessionId: "session", workspaceRoot: "/workspace" };
beforeEach(() => {
  seam.workspaceRoot = "/workspace";
  seam.chat = {
    sessionId: "session",
    workspaceRoot: "/workspace",
    attachedRunId: "run",
    turns: [{ runId: "run" }],
  };
  seam.reopen.mockReset().mockResolvedValue(undefined);
  seam.preload.mockReset().mockResolvedValue(undefined);
  seam.flush.mockReset().mockResolvedValue(undefined);
  seam.navigate.mockClear();
});
it("restores the exact owned run before navigating to its approvals and receipts", async () => {
  await presentExtensionRun(run);
  expect(seam.reopen).toHaveBeenCalledWith("session", "run");
  expect(seam.navigate).toHaveBeenCalledWith("agent-chat");
});
it("refuses to present a command in a foreign workspace", async () => {
  seam.workspaceRoot = "/other";
  await expect(presentExtensionRun(run)).rejects.toThrow("workspace changed");
  expect(seam.reopen).not.toHaveBeenCalled();
});
it("refuses a workspace switch while the screen loads", async () => {
  seam.preload.mockImplementationOnce(async () => {
    seam.workspaceRoot = "/other";
  });
  await expect(presentExtensionRun(run)).rejects.toThrow("workspace changed");
  expect(seam.reopen).not.toHaveBeenCalled();
});
it("preserves a pending first-session draft before replacing the mounted chat selection", async () => {
  let resolve: (() => void) | undefined;
  seam.flush.mockImplementationOnce(
    () =>
      new Promise<void>((done) => {
        resolve = done;
      }),
  );
  const pending = presentExtensionRun(run);
  await vi.waitFor(() => expect(seam.flush).toHaveBeenCalled());
  expect(seam.reopen).not.toHaveBeenCalled();
  resolve?.();
  await pending;
  expect(seam.reopen).toHaveBeenCalledWith("session", "run");
});
it("refuses presentation when the prior draft cannot be saved", async () => {
  seam.flush.mockRejectedValueOnce(new Error("Draft save failed"));
  await expect(presentExtensionRun(run)).rejects.toThrow("Draft save failed");
  expect(seam.reopen).not.toHaveBeenCalled();
  expect(seam.navigate).not.toHaveBeenCalled();
});
it("does not let an older delayed presentation replace a newer owned transcript", async () => {
  let release: (() => void) | undefined;
  seam.preload.mockImplementationOnce(
    () =>
      new Promise<undefined>((done) => {
        release = () => done(undefined);
      }),
  );
  seam.reopen.mockImplementation(async (sessionId, runId) => {
    seam.chat = {
      sessionId,
      workspaceRoot: "/workspace",
      attachedRunId: runId,
      turns: [{ runId }],
    };
    return undefined;
  });
  const older = presentExtensionRun({ ...run, sessionId: "older-session", runId: "older-run" });
  await presentExtensionRun(run);
  release?.();
  await expect(older).rejects.toThrow("superseded");
  expect(seam.reopen).toHaveBeenCalledTimes(1);
  expect(seam.reopen).toHaveBeenCalledWith("session", "run");
  expect(seam.navigate).toHaveBeenCalledTimes(1);
});
it.each(["foreign-session", "foreign-run", "missing-turn", "foreign-workspace"])(
  "does not navigate after unsuccessful or superseded restoration: %s",
  async (fault) => {
    seam.reopen.mockImplementationOnce(async () => {
      if (fault === "foreign-session") seam.chat.sessionId = "other";
      if (fault === "foreign-run") seam.chat.attachedRunId = "other";
      if (fault === "missing-turn") seam.chat.turns = [];
      if (fault === "foreign-workspace") seam.chat.workspaceRoot = "/other";
    });
    await expect(presentExtensionRun(run)).rejects.toThrow("could not be opened");
    expect(seam.navigate).not.toHaveBeenCalled();
  },
);
it("allows a completed run restored entirely from durable history", async () => {
  seam.chat.attachedRunId = null;
  seam.chat.turns[0].message = {
    id: "assistant",
    role: "assistant",
    parts: [
      {
        type: "data-zoc-run",
        data: {
          type: "run-lifecycle",
          runId: "run",
          messageId: "assistant",
          seq: 1,
          ts: "2026-11-22T00:00:00Z",
          state: "completed",
        },
      },
    ],
  };
  await presentExtensionRun(run);
  expect(seam.navigate).toHaveBeenCalledWith("agent-chat");
});
it("refuses an unconnected nonterminal run so the caller cancels instead of waiting invisibly", async () => {
  seam.chat.attachedRunId = null;
  await expect(presentExtensionRun(run)).rejects.toThrow("could not be opened");
});
