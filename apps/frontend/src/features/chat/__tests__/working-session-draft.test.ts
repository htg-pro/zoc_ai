/** Feature: zoc-agent-chat-rebuild, R15.2 — durable drafts before the first run. */
import { beforeEach, expect, it, vi } from "vitest";

const { createSession, getTranscript, applyTranscriptOperations } = vi.hoisted(() => ({
  createSession: vi.fn(async (): Promise<{ id: string }> => ({ id: "first-draft" })),
  getTranscript: vi.fn(async () => ({ revision: 3 })),
  applyTranscriptOperations: vi.fn(async () => ({})),
}));
vi.mock("@/lib/workspace-services-client", async (original) => ({
  ...await original<typeof import("@/lib/workspace-services-client")>(),
  getWorkspaceServicesClient: async () => ({ createSession, getTranscript, applyTranscriptOperations }),
}));

import { saveWorkingDraft, setWorkingPrompt } from "../working-session-draft";
import { flushSessionDraft } from "../session-drafts";
import { patchWorkingPage, readWorkingPage, resetWorkingPage } from "@/screens/working-page-store";

beforeEach(() => {
  vi.clearAllMocks();
  resetWorkingPage();
  patchWorkingPage({ workspaceRoot: "/repo" });
  createSession.mockResolvedValue({ id: "first-draft" });
});

it("creates and saves a first-session draft without requiring a selected model", async () => {
  setWorkingPrompt("Unsent prompt");
  expect(await saveWorkingDraft()).toBe("first-draft");
  await flushSessionDraft("first-draft");
  expect(createSession).toHaveBeenCalledOnce();
  expect(createSession).toHaveBeenCalledWith({ title: "Unsent prompt", workspace_root: "/repo" });
  expect(readWorkingPage()).toMatchObject({ startedSessionId: "first-draft", startedSessionWorkspaceRoot: "/repo" });
  expect(applyTranscriptOperations).toHaveBeenCalledWith("first-draft", expect.objectContaining({ expectedRevision: 3, operations: [{ type: "set-draft", draft: { text: "Unsent prompt", attachments: [] } }] }));
});

it("coalesces creation and saves the latest text and attachments typed while it is pending", async () => {
  let finish!: (session: { id: string }) => void;
  createSession.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  setWorkingPrompt("old");
  const pending = saveWorkingDraft();
  await vi.waitFor(() => expect(createSession).toHaveBeenCalledOnce());
  patchWorkingPage({ attachments: [{ path: "/repo/a.ts", token: "a.ts", name: "a.ts" }] });
  setWorkingPrompt("new @a.ts");
  finish({ id: "first-draft" });
  await pending;
  await flushSessionDraft("first-draft");
  expect(createSession).toHaveBeenCalledOnce();
  expect(applyTranscriptOperations).toHaveBeenLastCalledWith("first-draft", expect.objectContaining({ operations: [{ type: "set-draft", draft: { text: "new @a.ts", attachments: [{ path: "/repo/a.ts", token: "a.ts", name: "a.ts" }] } }] }));
});

it("preserves a late old draft without selecting it over a newer session", async () => {
  let finish!: (session: { id: string }) => void;
  createSession.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  setWorkingPrompt("old draft");
  const old = saveWorkingDraft();
  await vi.waitFor(() => expect(createSession).toHaveBeenCalledOnce());
  patchWorkingPage({ draftEpoch: (readWorkingPage().draftEpoch ?? 0) + 1, startedSessionId: null, prompt: "" });
  createSession.mockResolvedValueOnce({ id: "new-draft" });
  setWorkingPrompt("new draft");
  await saveWorkingDraft();
  finish({ id: "old-draft" });
  await old;
  await Promise.all([flushSessionDraft("old-draft"), flushSessionDraft("new-draft")]);
  expect(readWorkingPage()).toMatchObject({ prompt: "new draft", startedSessionId: "new-draft" });
  expect(applyTranscriptOperations.mock.calls).toEqual(expect.arrayContaining([
    ["old-draft", expect.objectContaining({ operations: [{ type: "set-draft", draft: { text: "old draft", attachments: [] } }] })],
    ["new-draft", expect.objectContaining({ operations: [{ type: "set-draft", draft: { text: "new draft", attachments: [] } }] })],
  ]));
});

it("saves an empty draft when its text is erased while first-session creation is pending", async () => {
  let finish!: (session: { id: string }) => void;
  createSession.mockImplementationOnce(() => new Promise((resolve) => { finish = resolve; }));
  setWorkingPrompt("temporary text");
  const pending = saveWorkingDraft();
  await vi.waitFor(() => expect(createSession).toHaveBeenCalledOnce());
  setWorkingPrompt("");
  finish({ id: "first-draft" });
  await pending;
  await flushSessionDraft("first-draft");
  expect(readWorkingPage().prompt).toBe("");
  expect(applyTranscriptOperations).toHaveBeenLastCalledWith("first-draft", expect.objectContaining({
    operations: [{ type: "set-draft", draft: { text: "", attachments: [] } }],
  }));
});

it("keeps a failed creation visible and retries with the current draft", async () => {
  createSession.mockRejectedValueOnce(new Error("Disk full"));
  patchWorkingPage({ prompt: "keep this" });
  await expect(saveWorkingDraft()).rejects.toThrow("Disk full");
  expect(readWorkingPage()).toMatchObject({ prompt: "keep this", draftSaveError: expect.stringContaining("Disk full") });
  await saveWorkingDraft();
  await flushSessionDraft("first-draft");
  expect(readWorkingPage()).toMatchObject({ startedSessionId: "first-draft", draftSaveError: null });
});
