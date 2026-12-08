/** Feature: zoc-agent-chat-rebuild, R15.2. */
import { afterEach, expect, it, vi } from "vitest";

const getTranscript = vi.fn(
  async (): Promise<{ revision: number; recovery?: Record<string, string> }> => ({ revision: 0 }),
);
const applyTranscriptOperations = vi.fn(
  async (_id: string, _request: unknown): Promise<unknown> => ({}),
);
vi.mock("@/lib/workspace-services-client", async (original) => ({
  ...(await original<typeof import("@/lib/workspace-services-client")>()),
  getWorkspaceServicesClient: async () => ({ getTranscript, applyTranscriptOperations }),
}));

import { WorkspaceServicesRequestError } from "@/lib/workspace-services-client";
import { queueSessionDraft, flushSessionDraft } from "../session-drafts";
import { conversationSaveFailures, retryConversationSaves } from "../conversation-save-state";

afterEach(() => {
  vi.clearAllMocks();
  vi.useRealTimers();
});

it("serializes an in-flight draft and saves the newer text to the same session", async () => {
  vi.useFakeTimers();
  let finish!: () => void;
  applyTranscriptOperations.mockImplementationOnce(
    () =>
      new Promise<void>((resolve) => {
        finish = resolve;
      }),
  );
  queueSessionDraft("draft-order", { text: "old", attachments: [] }, vi.fn());
  const saving = flushSessionDraft("draft-order");
  await vi.waitFor(() => expect(applyTranscriptOperations).toHaveBeenCalledOnce());
  queueSessionDraft(
    "draft-order",
    { text: "new", attachments: [{ path: "/repo/new.ts" }] },
    vi.fn(),
  );
  const secondFlush = flushSessionDraft("draft-order");
  finish();
  await Promise.all([saving, secondFlush]);
  expect(applyTranscriptOperations.mock.calls).toMatchObject([
    ["draft-order", { operations: [{ type: "set-draft", draft: { text: "old" } }] }],
    [
      "draft-order",
      {
        operations: [
          { type: "set-draft", draft: { text: "new", attachments: [{ path: "/repo/new.ts" }] } },
        ],
      },
    ],
  ]);
  await flushSessionDraft("draft-order");
  expect(applyTranscriptOperations).toHaveBeenCalledTimes(2);
});

it("retains failed drafts and stable operation identity for an explicit retry", async () => {
  vi.useFakeTimers();
  applyTranscriptOperations.mockRejectedValueOnce(new Error("Disk full"));
  const onError = vi.fn();
  queueSessionDraft("draft-failed", { text: "keep me", attachments: [] }, onError);
  await expect(flushSessionDraft("draft-failed")).rejects.toThrow("Disk full");
  expect(onError).toHaveBeenCalledOnce();
  expect(conversationSaveFailures("draft-failed")).toMatchObject([
    { key: "draft", message: expect.stringContaining("Disk full") },
  ]);
  const operation = applyTranscriptOperations.mock.calls[0]?.[1];
  await retryConversationSaves("draft-failed");
  expect(applyTranscriptOperations.mock.calls[1]?.[1]).toEqual(operation);
  expect(conversationSaveFailures("draft-failed")).toEqual([]);
});

it("retains a newer draft queued as the previous write promise settles", async () => {
  vi.useFakeTimers();
  let finish!: (value: unknown) => void;
  const operation = new Promise((resolve) => {
    finish = resolve;
  });
  applyTranscriptOperations.mockReturnValueOnce(operation);
  queueSessionDraft("draft-microtask", { text: "old", attachments: [] }, vi.fn());
  const saving = flushSessionDraft("draft-microtask");
  await vi.waitFor(() => expect(applyTranscriptOperations).toHaveBeenCalledOnce());
  const newer = operation.then(() => {
    queueSessionDraft("draft-microtask", { text: "new", attachments: [] }, vi.fn());
  });
  finish({});
  await Promise.all([saving, newer]);
  await flushSessionDraft("draft-microtask");
  expect(applyTranscriptOperations.mock.calls).toMatchObject([
    ["draft-microtask", { operations: [{ type: "set-draft", draft: { text: "old" } }] }],
    ["draft-microtask", { operations: [{ type: "set-draft", draft: { text: "new" } }] }],
  ]);
});

it("reprobes the revision after a concurrent message append without replacing messages", async () => {
  vi.useFakeTimers();
  getTranscript.mockResolvedValueOnce({ revision: 2 }).mockResolvedValueOnce({ revision: 3 });
  applyTranscriptOperations.mockRejectedValueOnce(
    new WorkspaceServicesRequestError(409, "Changed", {
      detail: { code: "transcript_revision_conflict" },
    }),
  );
  queueSessionDraft("draft-cas", { text: "text", attachments: [] }, vi.fn());
  await flushSessionDraft("draft-cas");
  expect(applyTranscriptOperations.mock.calls).toMatchObject([
    ["draft-cas", { expectedRevision: 2, operations: [{ type: "set-draft" }] }],
    ["draft-cas", { expectedRevision: 3, operations: [{ type: "set-draft" }] }],
  ]);
});

it("refuses the empty snapshot returned for unreadable history and retains the draft for retry", async () => {
  vi.useFakeTimers();
  getTranscript.mockResolvedValueOnce({
    revision: 0,
    recovery: { error: "transcript is corrupt and no readable backup is available" },
  });
  queueSessionDraft("corrupt-draft", { text: "local input", attachments: [] }, vi.fn());
  await expect(flushSessionDraft("corrupt-draft")).rejects.toThrow("Conversation unavailable");
  expect(applyTranscriptOperations).not.toHaveBeenCalled();
  expect(conversationSaveFailures("corrupt-draft")).toHaveLength(1);
  await retryConversationSaves("corrupt-draft");
  expect(applyTranscriptOperations).toHaveBeenCalledWith(
    "corrupt-draft",
    expect.objectContaining({
      operations: [{ type: "set-draft", draft: { text: "local input", attachments: [] } }],
    }),
  );
});
