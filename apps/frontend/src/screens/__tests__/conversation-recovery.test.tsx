/** Feature: zoc-agent-chat-rebuild, R15.2, R15.6, R16.4 — atomic mounted restore and explicit recovery. */
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { TranscriptSnapshot } from "@zoc-studio/shared-types";
import type { LlamaCppStatus } from "@/lib/tauri-bridge";
import { message, receipt, terminal } from "@/features/chat/__tests__/inference-receipt-fixtures";
import { restoreConversation } from "@/features/chat/restore-conversation";
import { WorkspaceServicesRequestError } from "@/lib/workspace-services-client";
import {
  clearConversationSaveFailure,
  reportConversationSaveFailure,
} from "@/features/chat/conversation-save-state";

const seams = vi.hoisted(() => ({
  getSession: vi.fn(async (id: string) => ({
    id,
    workspace_root: "/repo",
    provider: "openai",
    model: "model-1",
  })),
  getTranscript: vi.fn<() => Promise<TranscriptSnapshot>>(),
  queueSessionDraft: vi.fn(),
  flushSessionDraft: vi.fn(async (_id: string) => undefined),
  recoverRuntimeRun: vi.fn(async () => null as unknown),
  subscribeRunMessages: vi.fn<typeof import("@/lib/canonical-run-client").subscribeRunMessages>(
    () => ({ stop: vi.fn() }),
  ),
  postAgentRun: vi.fn(),
  postAgentInterject: vi.fn(),
  postAgentDecision: vi.fn(),
}));
vi.mock("@/lib/workspace-services-client", async (original) => ({
  ...(await original<typeof import("@/lib/workspace-services-client")>()),
  getWorkspaceServicesClient: async () => ({
    getSession: seams.getSession,
    getTranscript: seams.getTranscript,
  }),
}));
vi.mock("@/features/chat/session-drafts", () => ({
  queueSessionDraft: seams.queueSessionDraft,
  flushSessionDraft: seams.flushSessionDraft,
}));
vi.mock("@/lib/canonical-run-client", () => ({
  recoverRuntimeRun: seams.recoverRuntimeRun,
  subscribeRunMessages: seams.subscribeRunMessages,
  postAgentRun: seams.postAgentRun,
  postAgentInterject: seams.postAgentInterject,
  postAgentCancel: vi.fn(),
  postAgentDecision: seams.postAgentDecision,
}));

const { AgentChat } = await import("../AgentChat");
const actions = await import("../agent-chat-actions");
const { patchAgentChat, readAgentChat, resetAgentChat } = await import("../agent-chat-store");
const { patchWorkingPage, resetWorkingPage } = await import("../working-page-store");

function snapshot(runId = "good", overrides: Partial<TranscriptSnapshot> = {}): TranscriptSnapshot {
  return {
    schemaVersion: 1,
    revision: 8,
    runJournal: [],
    checkpoints: [],
    messages: [
      { id: `user-${runId}`, role: "user", parts: [{ type: "text", text: `Prompt ${runId}` }] },
      {
        ...message(
          runId,
          [receipt({ requestId: `request-${runId}` })],
          [{ type: "text", text: `Answer ${runId}` }, terminal(runId)],
        ),
      },
    ],
    draft: { text: "saved draft", attachments: [] },
    ...overrides,
  };
}
const corrupt = () =>
  snapshot("bad", {
    messages: [],
    draft: null,
    recovery: { error: "transcript is corrupt and no readable backup is available" },
  });
function healthy(): void {
  patchAgentChat({
    turns: restoreConversation(snapshot().messages).turns,
    status: "closed",
    sessionId: "healthy-session",
    workspaceRoot: "/repo",
    reply: "retained draft",
    model: { provider: "openai", model: "model-1", label: "Model", baseUrl: null },
  });
}
const box = () => screen.getByRole("textbox", { name: "Ask a follow-up, or start a new task" });
const nativeStatus: LlamaCppStatus = {
  running: true,
  state: "ready",
  loaded_model_id: "local",
  loaded_model_path: "/models/local.gguf",
  base_url: "http://127.0.0.1:18080",
  port: 18080,
  host: "127.0.0.1",
  n_gpu_layers: 0,
  n_ctx: 4096,
  n_threads: 4,
  n_batch: 128,
  temperature: 0.7,
  top_p: 0.9,
  top_k: 40,
  repeat_penalty: 1.1,
  max_tokens: 512,
  flash_attn: false,
  last_error: null,
};
function lifecycle(runId: string, state: "running" | "failed" | "interrupted") {
  const part = terminal(runId);
  if (part.type !== "data-zoc-run") throw new Error("Expected lifecycle fixture");
  return { ...part, data: { ...part.data, state } };
}

function commandPartial(runId: string) {
  const partial = message(
    runId,
    [],
    [
      { type: "text", text: "Partial answer after the approved command" },
      {
        type: "data-zoc-permission",
        data: {
          type: "permission-request",
          seq: 2,
          runId,
          messageId: `assistant-${runId}`,
          ts: "2026-11-24T00:00:00Z",
          agentName: null,
          requestId: `${runId}:approval`,
          toolCallId: `${runId}:command`,
          toolName: "workspace_run_command",
          kind: "execute",
          prompt: "Allow the approved command?",
          paths: [],
          reason: "main-workspace",
          offeredScopes: ["call"],
          expiresAt: "2099-01-01T00:00:00Z",
          decision: "approve",
          decidedScope: "call",
        },
      },
      {
        type: "tool-workspace_run_command",
        toolCallId: `${runId}:command`,
        state: "output-available",
        input: { command: "record-effect" },
        output: {
          ok: true,
          value: { exitCode: 0, stdout: "effect recorded once", stderr: "", timedOut: false },
        },
      },
      lifecycle(runId, "running"),
    ],
  );
  return { ...partial, metadata: { ...partial.metadata!, finishedAt: null } };
}

beforeEach(() => {
  actions.stopAgentChat();
  resetAgentChat();
  resetWorkingPage();
  vi.clearAllMocks();
  seams.flushSessionDraft.mockResolvedValue(undefined);
  seams.recoverRuntimeRun.mockResolvedValue(null);
  seams.getTranscript.mockResolvedValue(snapshot());
  patchWorkingPage({
    workspaceRoot: "/repo",
    models: [{ provider: "openai", model: "model-1", label: "Model", baseUrl: null }],
  });
});
afterEach(() => {
  actions.stopAgentChat();
  resetAgentChat();
  resetWorkingPage();
  clearConversationSaveFailure("healthy-session", "draft");
});

it("restores exact backup turns, receipt ownership, draft, and selected backup identity", async () => {
  const first = snapshot("first");
  const second = snapshot("second");
  seams.getTranscript.mockResolvedValueOnce(
    snapshot("second", {
      messages: [...first.messages, ...second.messages],
      draft: {
        text: "backup predecessor draft",
        attachments: [{ path: "/repo/keep.ts", token: "keep", name: "keep.ts" }],
      },
      recovery: { backup: "messages.v1.r000000000008.json" },
    }),
  );
  render(<AgentChat />);
  await act(() => actions.reopenAgentChatSession("backup-session"));
  const warning = screen.getByRole("alert", { name: "Session history notice" });
  expect(warning).toHaveAttribute("data-session-id", "backup-session");
  expect(warning).toHaveAttribute("data-backup-name", "messages.v1.r000000000008.json");
  expect(warning).toHaveTextContent(
    "Conversation recovered from a backup. The original records were preserved.",
  );
  expect(screen.getByText("Answer first")).toBeInTheDocument();
  expect(screen.getByText("Answer second")).toBeInTheDocument();
  expect(box()).toHaveValue("backup predecessor draft");
  const receipts = await screen.findAllByRole("region", { name: "Inference receipts" });
  expect(receipts.map((region) => region.dataset.runId)).toEqual(["first", "second"]);
  expect(seams.postAgentRun).not.toHaveBeenCalled();
  expect(seams.queueSessionDraft).not.toHaveBeenCalled();
});

it("keeps prior turns and editable local input when the failed target has no readable backup", async () => {
  healthy();
  seams.getTranscript.mockResolvedValue(corrupt());
  render(<AgentChat />);
  await act(() => actions.reopenAgentChatSession("corrupt-target"));
  const warning = screen.getByRole("alert", { name: "Session restoration" });
  expect(warning).toHaveAttribute("data-session-id", "corrupt-target");
  expect(warning).toHaveAttribute("data-restore-state", "unavailable");
  const firstAttempt = Number(warning.dataset.restoreAttempt);
  expect(firstAttempt).toBeGreaterThan(0);
  expect(warning).toHaveTextContent(
    "Conversation unavailable: transcript is corrupt and no readable backup is available.",
  );
  expect(readAgentChat().sessionId).toBe("healthy-session");
  expect(screen.getByText("Answer good")).toBeInTheDocument();
  expect(box()).toBeEnabled();
  expect(box()).toHaveValue("retained draft");
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled();
  fireEvent.change(box(), { target: { value: "retained plus local edit" } });
  let finishRetry!: (value: TranscriptSnapshot) => void;
  seams.getTranscript.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishRetry = resolve;
      }),
  );
  fireEvent.click(within(warning).getByRole("button", { name: "Retry restore" }));
  const loading = screen.getByRole("status", { name: "Session restoration" });
  const retryAttempt = Number(loading.dataset.restoreAttempt);
  expect(retryAttempt).toBeGreaterThan(firstAttempt);
  expect(loading).toHaveAttribute("data-restore-state", "loading");
  await waitFor(() => expect(seams.getTranscript).toHaveBeenCalledTimes(2));
  await act(async () => finishRetry(corrupt()));
  await waitFor(() =>
    expect(screen.getByRole("alert", { name: "Session restoration" })).toHaveAttribute(
      "data-restore-state",
      "unavailable",
    ),
  );
  expect(screen.getByRole("alert", { name: "Session restoration" })).toHaveAttribute(
    "data-restore-attempt",
    String(retryAttempt),
  );
  expect(seams.getSession.mock.calls).toEqual([["corrupt-target"], ["corrupt-target"]]);
  expect(seams.flushSessionDraft).toHaveBeenCalledTimes(1);
  expect(seams.flushSessionDraft).toHaveBeenCalledWith("healthy-session");
  await actions.retryTurn("user-good");
  await actions.sendReply();
  expect(box()).toHaveValue("retained plus local edit");
  expect(seams.queueSessionDraft).not.toHaveBeenCalled();
  expect(seams.postAgentRun).not.toHaveBeenCalled();
  expect(seams.postAgentInterject).not.toHaveBeenCalled();
  expect(seams.recoverRuntimeRun).not.toHaveBeenCalled();
});

it("does not discard edits typed while a read is pending or turn them into target writes", async () => {
  healthy();
  let finish!: (value: TranscriptSnapshot) => void;
  seams.getTranscript.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
  );
  render(<AgentChat />);
  let reading!: Promise<void>;
  act(() => {
    reading = actions.reopenAgentChatSession("pending-target");
  });
  await waitFor(() => expect(seams.getTranscript).toHaveBeenCalledOnce());
  fireEvent.change(box(), { target: { value: "typed during read" } });
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  await act(async () => {
    finish(corrupt());
    await reading;
  });
  expect(box()).toHaveValue("typed during read");
  expect(screen.getByText("Answer good")).toBeInTheDocument();
  expect(seams.queueSessionDraft).not.toHaveBeenCalled();
});

it("saves input edited during a source draft flush before committing a different session", async () => {
  healthy();
  let finishTranscript!: (value: TranscriptSnapshot) => void;
  let finishSave!: () => void;
  seams.getTranscript.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishTranscript = resolve;
      }),
  );
  seams.flushSessionDraft.mockResolvedValueOnce(undefined).mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishSave = () => resolve(undefined);
      }),
  );
  render(<AgentChat />);
  let reopening!: Promise<void>;
  act(() => {
    reopening = actions.reopenAgentChatSession("different-session");
  });
  await waitFor(() => expect(seams.getTranscript).toHaveBeenCalledOnce());
  fireEvent.change(box(), { target: { value: "edited during read" } });
  await act(async () => {
    finishTranscript(snapshot("different"));
  });
  await waitFor(() => expect(seams.flushSessionDraft).toHaveBeenCalledTimes(2));
  fireEvent.change(box(), { target: { value: "edited again during save" } });
  await act(async () => {
    finishSave();
    await reopening;
  });
  expect(
    seams.queueSessionDraft.mock.calls.map(([sessionId, draft]) => [sessionId, draft.text]),
  ).toEqual([
    ["healthy-session", "edited during read"],
    ["healthy-session", "edited again during save"],
  ]);
  expect(seams.flushSessionDraft.mock.calls).toEqual([
    ["healthy-session"],
    ["healthy-session"],
    ["healthy-session"],
  ]);
  expect(readAgentChat().sessionId).toBe("different-session");
  expect(screen.getByText("Answer different")).toBeInTheDocument();
  expect(box()).toHaveValue("saved draft");
  expect(seams.postAgentRun).not.toHaveBeenCalled();
});

it("retrying a repaired current session reads its history and retains newer local input", async () => {
  healthy();
  seams.getTranscript.mockResolvedValueOnce(corrupt());
  render(<AgentChat />);
  await act(() => actions.reopenAgentChatSession("healthy-session"));
  fireEvent.change(box(), { target: { value: "newer local input" } });
  seams.getTranscript.mockResolvedValueOnce(
    snapshot("repaired", { draft: { text: "older disk draft", attachments: [] } }),
  );
  fireEvent.click(screen.getByRole("button", { name: "Retry restore" }));
  await screen.findByText("Answer repaired");
  expect(box()).toHaveValue("newer local input");
  expect(screen.queryByRole("alert", { name: "Session restoration" })).not.toBeInTheDocument();
  expect(seams.postAgentRun).not.toHaveBeenCalled();
  expect(seams.queueSessionDraft).not.toHaveBeenCalled();
});

it("retains the backup warning through live reconnect and subsequent draft edits", async () => {
  seams.getTranscript.mockResolvedValueOnce(
    snapshot("active", { recovery: { backup: "backup.json" } }),
  );
  seams.recoverRuntimeRun.mockResolvedValueOnce({ runId: "active", message: message("active") });
  render(<AgentChat />);
  await act(() => actions.reopenAgentChatSession("backup-active"));
  const warning = screen.getByRole("alert", { name: "Session history notice" });
  expect(warning).toHaveAttribute("data-backup-name", "backup.json");
  act(() => actions.setReply("follow-up after reconnect"));
  expect(screen.getByRole("alert", { name: "Session history notice" })).toHaveTextContent(
    "Conversation recovered from a backup.",
  );
  expect(seams.subscribeRunMessages).toHaveBeenCalledOnce();
  expect(seams.postAgentRun).not.toHaveBeenCalled();
});

it.each(["snapshot", "error"])(
  "ignores a late runtime discovery %s after a newer sent run takes ownership",
  async (result) => {
    let finish!: (value: unknown) => void;
    let fail!: (error: unknown) => void;
    seams.recoverRuntimeRun.mockImplementationOnce(
      () =>
        new Promise((resolve, reject) => {
          finish = resolve;
          fail = reject;
        }),
    );
    seams.postAgentRun.mockResolvedValueOnce({ runId: "new-run", sessionId: "restored-session" });
    render(<AgentChat />);
    let reopening!: Promise<void>;
    act(() => {
      reopening = actions.reopenAgentChatSession("restored-session");
    });
    await waitFor(() => expect(seams.recoverRuntimeRun).toHaveBeenCalledOnce());
    fireEvent.change(box(), { target: { value: "new task after restore" } });
    fireEvent.click(screen.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(readAgentChat().attachedRunId).toBe("new-run"));
    const ownedSubscription = seams.subscribeRunMessages.mock.results[0].value;
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "local input for new run" } });
    await act(async () => {
      if (result === "snapshot")
        finish({ runId: "older-active", message: message("older-active") });
      else fail(new Error("Old discovery failed"));
      await reopening;
    });
    expect(readAgentChat().attachedRunId).toBe("new-run");
    expect(readAgentChat().turns.map((turn) => turn.runId)).toEqual(["good", "new-run"]);
    expect(readAgentChat().error).toBeNull();
    expect(screen.getByRole("textbox")).toHaveValue("local input for new run");
    expect(seams.subscribeRunMessages).toHaveBeenCalledOnce();
    expect(ownedSubscription.stop).not.toHaveBeenCalled();
    expect(seams.postAgentRun).toHaveBeenCalledOnce();
  },
);

it("ignores an older runtime discovery while another session selection is reading", async () => {
  let finishDiscovery!: (value: unknown) => void;
  let finishTranscript!: (value: TranscriptSnapshot) => void;
  seams.recoverRuntimeRun.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishDiscovery = resolve;
      }),
  );
  render(<AgentChat />);
  let first!: Promise<void>;
  act(() => {
    first = actions.reopenAgentChatSession("first-session");
  });
  await waitFor(() => expect(seams.recoverRuntimeRun).toHaveBeenCalledOnce());
  seams.getTranscript.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finishTranscript = resolve;
      }),
  );
  let second!: Promise<void>;
  act(() => {
    second = actions.reopenAgentChatSession("second-session");
  });
  await waitFor(() => expect(seams.getTranscript).toHaveBeenCalledTimes(2));
  const pendingAttempt = screen.getByRole("status", { name: "Session restoration" }).dataset
    .restoreAttempt;
  await act(async () => {
    finishDiscovery({ runId: "older-active", message: message("older-active") });
    await first;
  });
  expect(readAgentChat().sessionId).toBe("first-session");
  expect(readAgentChat().attachedRunId).toBeNull();
  expect(screen.getByRole("status", { name: "Session restoration" })).toHaveAttribute(
    "data-session-id",
    "second-session",
  );
  expect(screen.getByRole("status", { name: "Session restoration" })).toHaveAttribute(
    "data-restore-attempt",
    pendingAttempt,
  );
  expect(seams.subscribeRunMessages).not.toHaveBeenCalled();
  await act(async () => {
    finishTranscript(corrupt());
    await second;
  });
  expect(screen.getByRole("alert", { name: "Session restoration" })).toHaveAttribute(
    "data-session-id",
    "second-session",
  );
  expect(seams.postAgentRun).not.toHaveBeenCalled();
});

it("retrying a failed save writes only the owned content and never re-admits a run", async () => {
  healthy();
  const retry = vi.fn(async () => clearConversationSaveFailure("healthy-session", "draft"));
  reportConversationSaveFailure("healthy-session", {
    key: "draft",
    message: "Draft save failed: Disk full",
    retry,
  });
  render(<AgentChat />);
  expect(screen.getByText(/Unsaved content is retained for retry/)).toBeInTheDocument();
  fireEvent.click(screen.getByRole("button", { name: "Retry save" }));
  await waitFor(() => expect(retry).toHaveBeenCalledOnce());
  expect(box()).toHaveValue("retained draft");
  expect(screen.getByText("Answer good")).toBeInTheDocument();
  expect(seams.postAgentRun).not.toHaveBeenCalled();
});

it("pauses a current conversation when its draft save discovers unreadable history", () => {
  healthy();
  render(<AgentChat />);
  fireEvent.change(box(), { target: { value: "unsaved local input" } });
  const onError = seams.queueSessionDraft.mock.calls.at(-1)?.[2] as (error: unknown) => void;
  act(() =>
    onError(
      new WorkspaceServicesRequestError(
        503,
        "Conversation unavailable: saved history is corrupt.",
        { detail: { code: "transcript_corrupt" } },
      ),
    ),
  );
  expect(screen.getByRole("alert", { name: "Session restoration" })).toHaveAttribute(
    "data-session-id",
    "healthy-session",
  );
  expect(box()).toHaveValue("unsaved local input");
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  expect(seams.postAgentRun).not.toHaveBeenCalled();
});

it("reports an unreadable draft without replacing the prior healthy conversation", async () => {
  healthy();
  const malformed = {
    ...snapshot(),
    draft: { text: "saved", attachments: {} },
  } as unknown as TranscriptSnapshot;
  seams.getTranscript.mockResolvedValueOnce(malformed);
  render(<AgentChat />);
  await act(() => actions.reopenAgentChatSession("malformed-target"));
  expect(screen.getByRole("alert", { name: "Session restoration" })).toHaveTextContent(
    "The saved draft is unreadable. Its original records were preserved.",
  );
  expect(screen.getByText("Answer good")).toBeInTheDocument();
  expect(box()).toHaveValue("retained draft");
});

it("preserves readable attachment references and reports unsupported saved references", async () => {
  const partial = {
    ...snapshot(),
    draft: {
      text: "saved draft",
      attachments: [null, {}, { path: "/repo/keep.ts", token: "keep", name: "keep.ts" }],
    },
  } as unknown as TranscriptSnapshot;
  seams.getTranscript.mockResolvedValueOnce(partial);
  render(<AgentChat />);
  await act(() => actions.reopenAgentChatSession("partial-attachments"));
  expect(screen.getByRole("alert", { name: "Session history notice" })).toHaveTextContent(
    "2 saved draft attachments could not be displayed",
  );
  expect(box()).toHaveValue("saved draft");
  expect(screen.getByText("Answer good")).toBeInTheDocument();
});

it("retains a failed engine turn and local input until the selected model is ready for an explicit retry", async () => {
  const local = { provider: "llamacpp", model: "local", label: "Local", baseUrl: null };
  patchWorkingPage({ model: local, models: [local], llamaStatus: nativeStatus });
  actions.enterAgentChat("engine-run", "Repair the project");
  render(<AgentChat />);
  const callbacks = seams.subscribeRunMessages.mock.calls[0][1];
  const base = message("engine-run");
  const failed = {
    ...base,
    metadata: {
      ...base.metadata!,
      provider: "local-llamacpp",
      model: "local",
      inferenceReceipts: [
        receipt({
          providerId: "local-llamacpp",
          modelId: "local",
          requestId: "failed-request",
          status: "failed",
          usageComplete: false,
          outputTokens: null,
          finishReason: null,
          error: { code: "provider_error", message: "llama-server exited unexpectedly" },
        }),
      ],
    },
    parts: [
      { type: "text" as const, text: "Partial answer before the crash" },
      {
        type: "data-zoc-error" as const,
        data: {
          type: "error" as const,
          seq: 5,
          runId: "engine-run",
          messageId: base.id,
          ts: "2026-11-23T00:00:01Z",
          code: "provider_error",
          message: "llama-server exited unexpectedly",
          retryable: true,
        },
      },
      lifecycle("engine-run", "failed"),
    ],
  };
  act(() => {
    callbacks.onMessage(failed);
    callbacks.onStatus("closed");
    patchWorkingPage({
      llamaStatus: {
        ...nativeStatus,
        running: false,
        state: "error",
        base_url: null,
        port: null,
        last_error: "llama-server exited unexpectedly",
      },
    });
  });
  fireEvent.change(box(), { target: { value: "retained next input" } });
  expect(screen.getByRole("alert", { name: "Run failure" })).toHaveTextContent(
    "llama-server exited unexpectedly",
  );
  expect(screen.getByRole("log", { name: "Agent transcript" })).toHaveAttribute(
    "data-run-state",
    "failed",
  );
  expect(screen.getByRole("button", { name: "Send" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Try again" })).toBeDisabled();
  await actions.retryTurn(readAgentChat().turns[0].id);
  await actions.sendReply();
  expect(box()).toHaveValue("retained next input");
  expect(seams.postAgentRun).not.toHaveBeenCalled();
  const inspector = await screen.findByRole("region", { name: "Inference receipts" });
  act(() => {
    const details = inspector.querySelector("details")!;
    details.open = true;
    fireEvent(details, new Event("toggle"));
  });
  await waitFor(() =>
    expect(inspector.querySelector('[data-request-id="failed-request"]')).toHaveAttribute(
      "data-inference-state",
      "failed",
    ),
  );
  act(() => patchWorkingPage({ llamaStatus: nativeStatus }));
  seams.postAgentRun.mockResolvedValueOnce({ runId: "retry-run", sessionId: "retry-session" });
  fireEvent.click(screen.getByRole("button", { name: "Try again" }));
  await waitFor(() => expect(readAgentChat().attachedRunId).toBe("retry-run"));
  expect(seams.postAgentRun).toHaveBeenCalledOnce();
  expect(screen.getByText("Partial answer before the crash")).toBeInTheDocument();
  expect(readAgentChat().turns.map((turn) => turn.runId)).toEqual(["engine-run", "retry-run"]);
});

it("restores partial history as unavailable after runtime discovery reports no active owner", async () => {
  seams.getTranscript.mockResolvedValueOnce(
    snapshot("partial", {
      messages: [
        snapshot("partial").messages[0],
        {
          ...message(
            "partial",
            [],
            [{ type: "text", text: "Saved partial response" }, lifecycle("partial", "running")],
          ),
        },
      ],
    }),
  );
  render(<AgentChat />);
  await act(() => actions.reopenAgentChatSession("partial-session"));
  const log = screen.getByRole("log", { name: "Agent transcript" });
  expect(log).toHaveAttribute("data-recorded-run-state", "running");
  expect(log).toHaveAttribute("data-run-state", "unavailable");
  expect(screen.getByRole("alert", { name: "Session history notice" })).toHaveTextContent(
    "interrupted work",
  );
  expect(screen.getByText("Saved partial response")).toBeInTheDocument();
  expect(seams.postAgentRun).not.toHaveBeenCalled();
  expect(seams.subscribeRunMessages).not.toHaveBeenCalled();
});

it("retains completed command receipts after a runtime connection error without claiming nothing was sent", async () => {
  patchWorkingPage({
    model: { provider: "openai", model: "model-1", label: "Model", baseUrl: null },
    startedSessionId: "command-session",
    startedSessionWorkspaceRoot: "/repo",
    startedRunId: "command-run",
  });
  actions.enterAgentChat("command-run", "Run the approved command and continue");
  const mounted = render(<AgentChat />);
  const callbacks = seams.subscribeRunMessages.mock.calls[0][1];
  act(() => {
    callbacks.onMessage(commandPartial("command-run"));
    callbacks.onStatus("open");
  });
  fireEvent.change(screen.getByRole("textbox"), { target: { value: "retained next input" } });
  act(() => {
    callbacks.onError(new TypeError("Failed to fetch"));
    callbacks.onStatus("interrupted");
  });
  const log = screen.getByRole("log", { name: "Agent transcript" });
  expect(log).toHaveAttribute("data-run-state", "interrupted");
  expect(log).toHaveAttribute("data-recorded-run-state", "running");
  expect(log).toHaveAttribute("aria-busy", "false");
  expect(screen.getByText("Partial answer after the approved command")).toBeInTheDocument();
  const receipt = within(screen.getByRole("list", { name: "Tool activity" }))
    .getByText("workspace_run_command · succeeded")
    .closest("details")!;
  fireEvent.click(within(receipt).getByText("workspace_run_command · succeeded"));
  expect(receipt).toHaveTextContent('"exitCode": 0');
  expect(receipt).toHaveAttribute("data-tool-call-id", "command-run:command");
  expect(receipt).toHaveAttribute("data-tool-state", "succeeded");
  expect(receipt).toHaveTextContent("effect recorded once");
  expect(box()).toHaveValue("retained next input");
  expect(readAgentChat().error).not.toContain("nothing was sent");
  expect(readAgentChat().error).toContain("Inspect the saved transcript and receipts");
  expect(screen.getByRole("alert", { name: "Run connection failure" })).toHaveTextContent(
    "Inspect the saved transcript and receipts",
  );
  mounted.rerender(<AgentChat />);
  await act(async () => patchWorkingPage({ llamaStatus: nativeStatus }));
  expect(seams.postAgentRun).not.toHaveBeenCalled();
  expect(seams.postAgentDecision).not.toHaveBeenCalled();
  expect(seams.subscribeRunMessages).toHaveBeenCalledOnce();
});

it("shows local interruption then restores the saved command receipt as unavailable without replay", async () => {
  patchWorkingPage({
    model: { provider: "openai", model: "model-1", label: "Model", baseUrl: null },
    startedSessionId: "command-session",
    startedSessionWorkspaceRoot: "/repo",
    startedRunId: "command-run",
  });
  actions.enterAgentChat("command-run", "Run the approved command and continue");
  render(<AgentChat />);
  const partial = commandPartial("command-run");
  const callbacks = seams.subscribeRunMessages.mock.calls[0][1];
  act(() => {
    callbacks.onMessage({
      ...partial,
      parts: [...partial.parts.slice(0, -1), lifecycle("command-run", "interrupted")],
    });
    callbacks.onStatus("closed");
  });
  const log = screen.getByRole("log", { name: "Agent transcript" });
  expect(log).toHaveAttribute("data-run-state", "interrupted");
  expect(log).toHaveAttribute("data-recorded-run-state", "interrupted");
  expect(log).toHaveAttribute("data-stream-state", "closed");
  expect(screen.getByRole("button", { name: "Try again" })).toBeEnabled();
  expect(screen.getByText("Allowed")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
  seams.getTranscript.mockResolvedValueOnce(
    snapshot("command-run", {
      messages: [snapshot("command-run").messages[0], partial],
      draft: { text: "saved recovery draft", attachments: [] },
    }),
  );
  await act(() => actions.reopenAgentChatSession("command-session", "command-run"));
  expect(log).toHaveAttribute("data-run-state", "unavailable");
  expect(log).toHaveAttribute("data-recorded-run-state", "running");
  expect(screen.getByRole("alert", { name: "Session history notice" })).toHaveTextContent(
    "interrupted work",
  );
  expect(screen.getByText("Partial answer after the approved command")).toBeInTheDocument();
  const receipt = within(screen.getByRole("list", { name: "Tool activity" }))
    .getByText("workspace_run_command · succeeded")
    .closest("details")!;
  expect(receipt).toHaveTextContent('"exitCode": 0');
  expect(receipt).toHaveAttribute("data-tool-call-id", "command-run:command");
  expect(receipt).toHaveAttribute("data-tool-state", "succeeded");
  expect(receipt).toHaveTextContent("effect recorded once");
  expect(box()).toHaveValue("saved recovery draft");
  expect(screen.getByText("Allowed")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Allow once" })).not.toBeInTheDocument();
  expect(seams.postAgentRun).not.toHaveBeenCalled();
  expect(seams.postAgentDecision).not.toHaveBeenCalled();
  expect(seams.subscribeRunMessages).toHaveBeenCalledOnce();
});
