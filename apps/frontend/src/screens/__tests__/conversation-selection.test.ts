import { beforeEach, expect, it, vi } from "vitest";

const { flushSessionDraft, queueSessionDraft, getSession, getTranscript, postAgentDecision } = vi.hoisted(() => ({
  flushSessionDraft: vi.fn(async (_id: string): Promise<void> => undefined),
  queueSessionDraft: vi.fn(),
  getSession: vi.fn(async (id: string) => ({ id, workspace_root: "/repo", model: "local", provider: "llamacpp" })),
  getTranscript: vi.fn(async (): Promise<{ messages: Record<string, unknown>[]; draft: { text: string; attachments: unknown[] } }> => ({ messages: [], draft: { text: "saved draft", attachments: [] } })),
  postAgentDecision: vi.fn(),
}));
vi.mock("@/features/chat/session-drafts", () => ({ flushSessionDraft, queueSessionDraft }));
vi.mock("@/lib/workspace-services-client", async (original) => ({
  ...await original<typeof import("@/lib/workspace-services-client")>(),
  getWorkspaceServicesClient: async () => ({ getSession, getTranscript }),
}));
vi.mock("@/lib/canonical-run-client", () => ({ recoverRuntimeRun: vi.fn(async () => null), subscribeRunMessages: vi.fn(), postAgentCancel: vi.fn(), postAgentDecision, postAgentRun: vi.fn(), postAgentInterject: vi.fn() }));

import { reopenAgentChatSession, stopAgentChat, decideApproval, removeReplyAttachment } from "../agent-chat-actions";
import { resetAgentChat, patchAgentChat, readAgentChat } from "../agent-chat-store";
import { patchWorkingPage } from "../working-page-store";

beforeEach(() => {
  stopAgentChat(); resetAgentChat(); vi.clearAllMocks();
  patchWorkingPage({ workspaceRoot: "/repo" });
  patchAgentChat({ sessionId: "previous", reply: "old draft" });
});

it("keeps the newest conversation selection when a previous draft flush completes late", async () => {
  let finish!: () => void;
  flushSessionDraft.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  const first = reopenAgentChatSession("first");
  await reopenAgentChatSession("newest");
  finish(); await first;
  expect(getSession.mock.calls).toEqual([["newest"]]);
  expect(readAgentChat()).toMatchObject({ sessionId: "newest", reply: "saved draft", status: "closed" });
});

it("does not answer approval cards from disconnected saved runs", async () => {
  patchAgentChat({ status: "closed", turns: [{ id: "old", runId: "expired", prompt: "old", events: [] }] });
  await decideApproval("saved-approval", "approve");
  expect(postAgentDecision).not.toHaveBeenCalled();
});

it("answers the followed task even when a later task is queued in the same session", async () => {
  patchAgentChat({ status: "open", attachedRunId: "followed", turns: [{ id: "older", runId: "followed", prompt: "older", events: [] }, { id: "later", runId: "queued", prompt: "later", events: [] }] });
  await decideApproval("task-approval", "reject");
  expect(postAgentDecision).toHaveBeenCalledWith({ runId: "followed", requestId: "task-approval", decision: "reject" });
});

it("restores the recorded provider when different providers expose the same model id", async () => {
  const other = { provider: "other-cloud", model: "shared", label: "Other", baseUrl: null };
  const recorded = { provider: "recorded-cloud", model: "shared", label: "Recorded", baseUrl: null };
  patchWorkingPage({ models: [other, recorded], model: other });
  getTranscript.mockResolvedValueOnce({
    messages: [{ id: "assistant", role: "assistant", parts: [{ type: "text", text: "Saved" }], metadata: { runId: "saved", provider: "recorded-cloud", model: "shared" } }],
    draft: { text: "saved draft", attachments: [] },
  });
  await reopenAgentChatSession("saved");
  expect(readAgentChat().model).toEqual(recorded);
});

it("recognizes the historical renderer and canonical wire names for the same local provider", async () => {
  const local = { provider: "llamacpp", model: "local", label: "Local", baseUrl: null };
  patchWorkingPage({ models: [local], model: null });
  getTranscript.mockResolvedValueOnce({
    messages: [{ id: "assistant", role: "assistant", parts: [{ type: "text", text: "Saved" }], metadata: { runId: "saved", provider: "local-llamacpp", model: "local" } }],
    draft: { text: "saved draft", attachments: [] },
  });
  await reopenAgentChatSession("saved");
  expect(readAgentChat().model).toEqual(local);
});

it.each([
  ["foreign provider", { provider: "missing-cloud", model: "shared" }],
  ["missing provider", { model: "shared" }],
])("keeps a %s unavailable instead of choosing an alternate model", async (_label, identity) => {
  const other = { provider: "other-cloud", model: "shared", label: "Other", baseUrl: null };
  patchWorkingPage({ models: [other], model: other });
  getTranscript.mockResolvedValueOnce({
    messages: [{ id: "assistant", role: "assistant", parts: [{ type: "text", text: "Saved" }], metadata: { runId: "saved", ...identity } }],
    draft: { text: "saved draft", attachments: [] },
  });
  await reopenAgentChatSession("saved");
  expect(readAgentChat().model).toBeNull();
  expect(readAgentChat().error).toContain("Select a model before sending another message.");
});

it("keeps an explicitly empty historical selection unavailable instead of borrowing session settings", async () => {
  const local = { provider: "llamacpp", model: "local", label: "Local", baseUrl: null };
  patchWorkingPage({ models: [local], model: local });
  getTranscript.mockResolvedValueOnce({
    messages: [{ id: "assistant", role: "assistant", parts: [{ type: "text", text: "Saved" }], metadata: { runId: "saved", provider: "", model: "" } }],
    draft: { text: "saved draft", attachments: [] },
  });
  await reopenAgentChatSession("saved");
  expect(readAgentChat().model).toBeNull();
  expect(readAgentChat().error).toContain("did not record a complete provider and model selection");
});

it("restores command-only sessions with neutral history guidance and no AI model", async () => {
  patchWorkingPage({ models: [{ provider: "extension-command", model: "command", label: "Foreign", baseUrl: null }] });
  getSession.mockResolvedValueOnce({ id: "command-session", workspace_root: "/repo", provider: "extension-command", model: "command" });
  await reopenAgentChatSession("command-session");
  expect(readAgentChat()).toMatchObject({ model: null, error: "This session contains command history. Select an AI model to send a follow-up message." });
});

it("saves attachment removal against the reply session instead of the first-session prompt", () => {
  patchWorkingPage({ prompt: "separate first draft", attachments: [
    { token: "remove", path: "/repo/remove.ts", name: "remove.ts" },
    { token: "keep", path: "/repo/keep.ts", name: "keep.ts" },
  ] });
  patchAgentChat({ sessionId: "reply-session", reply: "follow-up @keep" });
  removeReplyAttachment("remove");
  expect(queueSessionDraft).toHaveBeenCalledWith("reply-session", {
    text: "follow-up @keep",
    attachments: [{ token: "keep", path: "/repo/keep.ts", name: "keep.ts" }],
  }, expect.any(Function));
});
