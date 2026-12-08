import { beforeEach, expect, it, vi } from "vitest";
import { webcrypto } from "node:crypto";

const postMessage = vi.fn(async () => []);
const listMessages = vi.fn(async (): Promise<readonly unknown[]> => []);
vi.mock("../workspace-services-client", () => ({
  getWorkspaceServicesClient: async () => ({ postMessage, listMessages }),
}));
vi.mock("../runtime-endpoint", () => ({
  resolveRuntimeEndpoint: async () => ({
    baseUrl: "http://127.0.0.1:3011",
    port: 3011,
    token: "runtime-token",
  }),
  runtimeAuthHeaders: (endpoint: { token: string }) => ({
    authorization: `Bearer ${endpoint.token}`,
  }),
}));
vi.mock("../trust", () => ({
  getTrustConfig: () => ({
    trust: "restricted",
    runMode: "ask",
    commandAllowlist: [],
    mcpAllowlist: [],
    networkAllowlist: [],
    protectDeletions: true,
    protectDotfiles: true,
    protectExternal: true,
  }),
}));
vi.mock("../hooks-config", () => ({ hooksForRun: () => [] }));

import {
  postAgentRun,
  postAgentCancel,
  postAgentDecision,
  postAgentInterject,
  subscribeRunMessages,
} from "../canonical-run-client";
import type { ZocUIMessage } from "@/features/chat/wire/ui-message";
import {
  conversationSaveFailures,
  retryConversationSaves,
} from "@/features/chat/conversation-save-state";
import { clearKnowledgeSelection, selectKnowledgeSource } from "@/features/knowledge/selection";
import { setEditorSelection } from "@/features/editor/document-buffers/selection";

const request = {
  sessionId: "session-test",
  input: "Fix the failing test",
  mode: "agent" as const,
  model: "local-model",
  provider: "llamacpp",
  baseUrl: "http://127.0.0.1:8080/v1",
  workspaceRoot: "/repo",
  reviewChanges: true,
  temperature: 0.2,
  maxTokens: 512,
  contextFiles: [{ token: "test.ts", path: "/repo/test.ts" }],
};

function transcript(runId: string): Response {
  const chunks = [
    {
      type: "start",
      messageId: `msg_${runId}`,
      messageMetadata: {
        runId,
        model: "local-model",
        startedAt: "2026-11-22T00:00:00Z",
        finishedAt: null,
        schemaVersion: 1,
      },
    },
    { type: "text-start", id: "text-1" },
    { type: "text-delta", id: "text-1", delta: "Fixed " },
    { type: "text-delta", id: "text-1", delta: "the test." },
    { type: "text-end", id: "text-1" },
    {
      type: "tool-input-available",
      toolCallId: "read-1",
      toolName: "read_file",
      input: { path: "test.ts" },
    },
    { type: "tool-output-available", toolCallId: "read-1", output: { content: "test" } },
    {
      type: "data-zoc-run",
      id: runId,
      data: {
        type: "run-lifecycle",
        runId,
        messageId: `msg_${runId}`,
        seq: 8,
        ts: "2026-11-22T00:00:01Z",
        state: "completed",
      },
    },
  ];
  return new Response(
    chunks.map((chunk, index) => `id: ${index + 1}\ndata: ${JSON.stringify(chunk)}\n\n`).join(""),
    { headers: { "content-type": "text/event-stream" } },
  );
}

beforeEach(() => {
  vi.clearAllMocks();
  postMessage.mockResolvedValue([]);
  listMessages.mockResolvedValue([]);
  clearKnowledgeSelection();
  setEditorSelection(null);
});

it("binds the exact dirty editor selection to its hash, range and model", async () => {
  const previousCrypto = globalThis.crypto;
  vi.stubGlobal("crypto", webcrypto);
  try {
    const { includeEditorSelection, runtimeSubmission } = await import("../canonical-run-client");
    const selection = {
      path: "/repo/test.ts",
      workspaceRoot: "/repo",
      text: "retry(3)",
      hash: "a".repeat(64),
      dirty: true,
      range: { line: 4, column: 2, endLine: 4, endColumn: 10 },
    };
    const context = await includeEditorSelection(await runtimeSubmission(request, "key"), selection);
    expect(context.mentions.at(-1)).toMatchObject({
      kind: "symbol",
      ref: "/repo/test.ts",
      content: "retry(3)",
      label: expect.stringContaining("Unsaved selection"),
    });
    expect(context.contextManifest?.entries[0]).toMatchObject({
      kind: "summary",
      dirty: true,
      hash: expect.stringMatching(/^sha256:[a-f0-9]{64}$/),
      sourceHash: `sha256:${selection.hash}`,
      ranges: [{ startLine: 4, endLine: 4, startColumn: 2, endColumn: 10 }],
      destinationModel: "local-model",
    });
    expect(
      await includeEditorSelection(await runtimeSubmission(request, "key"), {
        ...selection,
        workspaceRoot: "/elsewhere",
      }),
    ).not.toHaveProperty("contextManifest");
  } finally {
    vi.stubGlobal("crypto", previousCrypto);
  }
});

it("reattaches a task to its original owner and commits the snapshot cursor without readmitting", async () => {
  const { recoverRuntimeRun } = await import("../canonical-run-client");
  const snapshot = {
    id: "msg_task-live",
    role: "assistant",
    parts: [{ type: "text", text: "Partial answer", state: "done" }],
    metadata: { runId: "task-live", lastSeq: 9 },
  };
  const fetcher = vi.fn(async (url: string) =>
    url.includes("/sessions/")
      ? new Response(
          JSON.stringify({
            schemaVersion: 1,
            sessionId: "task-session",
            workspaceRoot: "/repo",
            runs: [
              {
                runId: "task-live",
                sessionId: "task-session",
                messageId: "msg_task-live",
                streamUrl: "/v1/runs/task-live/stream",
                state: "awaiting-approval",
                lastSeq: 9,
                snapshot,
              },
            ],
          }),
        )
      : new Response(
          `id: 10\ndata: ${JSON.stringify({ type: "data-zoc-run", id: "task-live", data: { type: "run-lifecycle", runId: "task-live", messageId: "msg_task-live", seq: 10, ts: "2026-11-22T00:00:01Z", state: "completed" } })}\n\n`,
          { headers: { "content-type": "text/event-stream" } },
        ),
  );
  vi.stubGlobal("fetch", fetcher);
  expect(await recoverRuntimeRun("task-session", "/repo")).toMatchObject({
    runId: "task-live",
    message: snapshot,
  });
  const messages: ZocUIMessage[] = [];
  await new Promise<void>((resolve, reject) =>
    subscribeRunMessages("task-live", {
      onMessage: (message) => messages.push(message),
      onError: reject,
      onStatus: (status) => {
        if (status === "closed") resolve();
      },
    }),
  );
  expect(fetcher.mock.calls.some(([url]) => url.endsWith("/stream?fromSeq=9"))).toBe(true);
  expect(fetcher.mock.calls.some(([url]) => url.endsWith("/v1/runs"))).toBe(false);
  expect(messages.at(-1)?.parts.filter((part) => part.type === "text")).toEqual([
    { type: "text", text: "Partial answer", state: "done" },
  ]);
});

it("retains distinct admission scopes for deep workspaces with the same path prefix", async () => {
  vi.stubGlobal("crypto", webcrypto);
  try {
    const { runtimeSubmission } = await import("../canonical-run-client");
    const prefix = "/repos/" + "group/".repeat(45);
    const root = prefix + "first";
    const first = await runtimeSubmission({ ...request, workspaceRoot: root }, "key");
    const other = await runtimeSubmission({ ...request, workspaceRoot: prefix + "second" }, "key");
    expect(first.workspaceRoot).toBe(root);
    expect(first.workspaceGeneration).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(first.workspaceGeneration).not.toEqual(other.workspaceGeneration);
  } finally {
    vi.unstubAllGlobals();
  }
});

it("carries selected knowledge only from the submitted session", async () => {
  selectKnowledgeSource("session-test", "source-1", true, "Find the retry policy");
  const { runtimeSubmission } = await import("../canonical-run-client");
  expect((await runtimeSubmission(request, "key")).knowledge).toEqual({
    query: "Find the retry policy",
    sourceIds: ["source-1"],
  });
  expect(
    (await runtimeSubmission({ ...request, sessionId: "other" }, "key")).knowledge,
  ).toBeUndefined();
  selectKnowledgeSource("session-test", "source-1", true);
  expect((await runtimeSubmission(request, "key")).knowledge?.query).toBe(request.input);
});

it("admits visible chat only through Node, carrying the selected model and settings", async () => {
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) =>
    url.endsWith("/v1/runs")
      ? new Response(
          JSON.stringify({ runId: "run-mounted", streamUrl: "/v1/runs/run-mounted/stream" }),
        )
      : transcript("run-mounted"),
  );
  vi.stubGlobal("fetch", fetcher);
  const result = await postAgentRun(request);
  expect(postMessage).toHaveBeenCalledWith(
    "session-test",
    expect.objectContaining({ role: "user" }),
  );
  expect(postMessage).toHaveBeenCalledWith(
    "session-test",
    expect.objectContaining({
      metadata: { contextRefs: [{ path: "/repo/test.ts", token: "test.ts", name: "test.ts" }] },
    }),
  );
  const admission = fetcher.mock.calls.find(([url]) => url.endsWith("/v1/runs"));
  const body = JSON.parse(String(admission?.[1]?.body));
  expect(body).toMatchObject({
    sessionId: request.sessionId,
    mode: "agent",
    permissionMode: "ask",
    isolation: true,
    workspaceRoot: "/repo",
    sampling: { temperature: 0.2, maxTokens: 512 },
    modelRef: { provider: "local-llamacpp", modelId: "local-model", baseUrl: request.baseUrl },
    mentions: [{ kind: "file", ref: "/repo/test.ts" }],
  });
  expect(body.idempotencyKey).toContain(body.userMessageId);
  expect(body).not.toHaveProperty("apiKey");
  const messages: ZocUIMessage[] = [];
  await new Promise<void>((resolve, reject) => {
    subscribeRunMessages(result.runId, {
      onMessage: (message) => messages.push(message),
      onStatus: (status) => {
        if (status === "closed") resolve();
      },
      onError: reject,
    });
  });
  expect(messages.at(-1)?.parts).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ type: "text", text: "Fixed the test." }),
      expect.objectContaining({
        type: "tool-read_file",
        state: "output-available",
        toolCallId: "read-1",
        output: { content: "test" },
      }),
    ]),
  );
  expect(fetcher.mock.calls.every(([url]) => !url.includes("/v1/agent"))).toBe(true);
});

it("reuses the admission identity after an uncertain response", async () => {
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) => {
    if (url.endsWith("/v1/runs")) throw new TypeError("response lost");
    return new Response("{}");
  });
  vi.stubGlobal("fetch", fetcher);
  await expect(postAgentRun({ ...request, sessionId: "uncertain" })).rejects.toThrow(
    "response lost",
  );
  await expect(postAgentRun({ ...request, sessionId: "uncertain" })).rejects.toThrow(
    "response lost",
  );
  const bodies = fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)));
  expect(bodies[0].idempotencyKey).toBe(bodies[1].idempotencyKey);
  expect(bodies[0].userMessageId).toBe(bodies[1].userMessageId);
});

it("does not admit or silently switch engines when saving the user turn fails", async () => {
  postMessage.mockRejectedValueOnce(new Error("Disk full"));
  const fetcher = vi.fn();
  vi.stubGlobal("fetch", fetcher);
  await expect(postAgentRun({ ...request, sessionId: "disk-full" })).rejects.toThrow("Disk full");
  expect(fetcher).not.toHaveBeenCalled();
});

it("routes cancellation, steering, and the specific approval identity to the same owner", async () => {
  const fetcher = vi.fn(async (_url: string, _init?: RequestInit) => new Response("{}"));
  vi.stubGlobal("fetch", fetcher);
  await postAgentCancel("owned");
  await postAgentDecision({ runId: "owned", requestId: "approval-specific", decision: "reject" });
  await postAgentInterject({ runId: "owned", text: "Stop editing and explain" });
  expect(fetcher.mock.calls.map((call) => call[0])).toEqual([
    "http://127.0.0.1:3011/v1/runs/owned/cancel",
    "http://127.0.0.1:3011/v1/runs/owned/approvals",
    "http://127.0.0.1:3011/v1/runs/owned/steer",
  ]);
  expect(JSON.parse(String(fetcher.mock.calls[1]?.[1]?.body))).toMatchObject({
    kind: "tool",
    requestId: "approval-specific",
    decision: "reject",
  });
});

it("surfaces denied cancellation and keeps steering failures actionable", async () => {
  vi.stubGlobal(
    "fetch",
    vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            code: "run_not_found",
            message: "This runtime restarted; inspect the saved conversation.",
            retryable: false,
          }),
          { status: 404 },
        ),
    ),
  );
  await expect(postAgentCancel("missing")).rejects.toThrow("This runtime restarted");
  await expect(postAgentInterject({ runId: "missing", text: "context" })).rejects.toThrow(
    "This runtime restarted",
  );
});

it("retains a failed response snapshot for explicit retry after leaving the conversation", async () => {
  postMessage.mockImplementationOnce(async () => []).mockRejectedValueOnce(new Error("Disk full"));
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string) =>
      url.endsWith("/v1/runs")
        ? new Response(
            JSON.stringify({ runId: "save-failed", streamUrl: "/v1/runs/save-failed/stream" }),
          )
        : transcript("save-failed"),
    ),
  );
  const { runId } = await postAgentRun({ ...request, sessionId: "save-recovery" });
  const errors = vi.fn();
  await new Promise<void>((resolve) => {
    subscribeRunMessages(runId, {
      onMessage: vi.fn(),
      onError: errors,
      onStatus: (status) => {
        if (status === "closed") resolve();
      },
    });
  });
  expect(errors).toHaveBeenCalledOnce();
  expect(conversationSaveFailures("save-recovery")).toMatchObject([
    { key: runId, message: expect.stringContaining("Disk full") },
  ]);
  postMessage.mockResolvedValue([]);
  listMessages.mockResolvedValue([]);
  await retryConversationSaves("save-recovery");
  expect(postMessage.mock.calls.at(-1)).toEqual([
    "save-recovery",
    expect.objectContaining({
      role: "assistant",
      metadata: expect.objectContaining({ lastSeq: 8 }),
      parts: expect.arrayContaining([
        expect.objectContaining({
          type: "tool-read_file",
          toolCallId: "read-1",
          state: "output-available",
        }),
      ]),
    }),
  ]);
  expect(conversationSaveFailures("save-recovery")).toEqual([]);
});

const extensionRequest = (key: string) => ({
  sessionId: `s_${key}`,
  userMessageId: `user_${key}`,
  idempotencyKey: key,
  workspaceRoot: "/repo",
  workspaceGeneration: "launch-1",
  pluginId: "plugin",
  command: "test",
  args: [],
  policy: {
    trust: "trusted" as const,
    runMode: "ask" as const,
    commandAllowlist: [],
    mcpAllowlist: [],
    networkAllowlist: [],
    protectDeletions: true,
    protectDotfiles: true,
    protectExternal: true,
  },
});
const extensionEndpoint = { baseUrl: "http://runtime-command", port: 1, token: "owner-token" };
function extensionMessage(runId: string): ZocUIMessage {
  return {
    id: `msg_${runId}`,
    role: "assistant",
    metadata: { runId, lastSeq: 9 } as ZocUIMessage["metadata"],
    parts: [
      {
        type: "tool-workspace_run_command",
        toolCallId: `${runId}:command`,
        state: "output-available",
        input: {},
        output: { ok: true, value: { exitCode: 0, stdout: "done", stderr: "", timedOut: false } },
      },
      {
        type: "data-zoc-run",
        data: {
          type: "run-lifecycle",
          runId,
          messageId: `msg_${runId}`,
          seq: 9,
          ts: "2026-11-23T00:00:00Z",
          agentName: null,
          state: "completed",
        },
      },
    ],
  } as ZocUIMessage;
}

it("lost command admission responses revoke their exact invocation without admitting again", async () => {
  const { postCommandRun } = await import("../canonical-run-client");
  const fetcher = vi.fn(async (url: string, _init?: RequestInit): Promise<Response> => {
    if (url.endsWith("/cancel")) return new Response("{}", { status: 202 });
    throw new Error("response lost");
  });
  vi.stubGlobal("fetch", fetcher);
  const request = extensionRequest("lost-command");
  await expect(postCommandRun(request, extensionEndpoint)).rejects.toThrow("response lost");
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    "http://runtime-command/v1/commands",
    "http://runtime-command/v1/commands",
    "http://runtime-command/v1/commands/cancel",
  ]);
  expect(fetcher.mock.calls.map(([, init]) => JSON.parse(String(init?.body)))).toEqual([
    request,
    request,
    request,
  ]);
});

it("detached command observers receive eventual durable completion without opening an SSE reader", async () => {
  vi.useFakeTimers();
  try {
    const { postCommandRun, waitForCommandRun } = await import("../canonical-run-client");
    const fetcher = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            runId: "durable-command",
            streamUrl: "/v1/runs/durable-command/stream",
            queuePosition: null,
          }),
        ),
    );
    vi.stubGlobal("fetch", fetcher);
    await postCommandRun(extensionRequest("durable-command"), extensionEndpoint);
    const completion = waitForCommandRun("durable-command");
    await vi.advanceTimersByTimeAsync(1);
    listMessages.mockResolvedValue([extensionMessage("durable-command")]);
    await vi.advanceTimersByTimeAsync(1000);
    await expect(completion).resolves.toMatchObject({ exitCode: 0, stdout: "done" });
    expect(fetcher).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

it("synthetic interrupted command wakes its observer without advancing the committed snapshot", async () => {
  const { postCommandRun, waitForCommandRun } = await import("../canonical-run-client");
  const fetcher = vi.fn(async (url: string) =>
    url.endsWith("/v1/commands")
      ? new Response(
          JSON.stringify({
            runId: "interrupted-command",
            streamUrl: "/v1/runs/interrupted-command/stream",
          }),
        )
      : new Response(JSON.stringify({ code: "run_not_found", message: "restarted" }), {
          status: 404,
        }),
  );
  vi.stubGlobal("fetch", fetcher);
  await postCommandRun(extensionRequest("interrupted-command"), extensionEndpoint);
  const observed = expect(waitForCommandRun("interrupted-command")).rejects.toThrow(
    /interrupted|terminal receipt|stream/i,
  );
  const messages: ZocUIMessage[] = [];
  const subscription = subscribeRunMessages("interrupted-command", {
    onMessage: (message) => messages.push(message),
    onError: vi.fn(),
    onStatus: vi.fn(),
  });
  await observed;
  subscription.stop();
  expect(
    messages.some((message) =>
      message.parts.some(
        (part) => part.type === "data-zoc-run" && part.data.state === "interrupted",
      ),
    ),
  ).toBe(true);
  expect(postMessage).not.toHaveBeenCalled();
});

it("a hung durable history read cannot defeat the command observer deadline", async () => {
  vi.useFakeTimers();
  try {
    const { postCommandRun, waitForCommandRun } = await import("../canonical-run-client");
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              runId: "hung-history-command",
              streamUrl: "/v1/runs/hung-history-command/stream",
            }),
          ),
      ),
    );
    await postCommandRun(extensionRequest("hung-history-command"), extensionEndpoint);
    listMessages.mockReturnValue(new Promise(() => {}));
    const observed = expect(waitForCommandRun("hung-history-command")).rejects.toThrow(
      "deadline expired",
    );
    await vi.advanceTimersByTimeAsync(30 * 60_000);
    await observed;
  } finally {
    vi.useRealTimers();
  }
});

it("command owner controls keep the launch endpoint and carry a bounded cancellation signal", async () => {
  const { postCommandRun, postAgentCancel } = await import("../canonical-run-client");
  const fetcher = vi.fn(async (url: string, _init?: RequestInit) =>
    url.endsWith("/v1/commands")
      ? new Response(
          JSON.stringify({
            runId: "bounded-control-command",
            streamUrl: "/v1/runs/bounded-control-command/stream",
          }),
        )
      : new Response("{}", { status: 202 }),
  );
  vi.stubGlobal("fetch", fetcher);
  await postCommandRun(extensionRequest("bounded-control-command"), extensionEndpoint);
  await postAgentCancel("bounded-control-command");
  const [url, init] = fetcher.mock.calls[1]!;
  expect(url).toBe("http://runtime-command/v1/runs/bounded-control-command/cancel");
  expect(init?.signal).toBeInstanceOf(AbortSignal);
  expect(init?.headers).toMatchObject({ authorization: "Bearer owner-token" });
});
