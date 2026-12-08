/**
 * `ZocChatTransport` — zoc-agent-chat-rebuild task 11.1 (R5.2, R7.7, R7.8, R16.1,
 * R16.3, R16.4, R16.5).
 *
 * Feature: zoc-agent-chat-rebuild, task 11.1 (R5.2, R7.7, R7.8, R16.1, R16.3, R16.4).
 *
 * A stub `fetch` and a stub clock throughout: what the transport owns is protocol
 * behaviour — which frames reach `useChat`, when a re-attach happens, what the request
 * body contains — and none of that is a claim about a real socket. The two integration
 * claims that *are* about a socket (the runtime's own framing, and admission) belong to
 * the runtime's suite and are already covered there.
 *
 * The assertions with teeth are the negative ones: no duplicate reaches the hook, no
 * out-of-order part reaches it, no credential reaches the wire, and a stream that cannot
 * be recovered ends with exactly one interrupted row rather than simply stopping.
 */

import { describe, expect, it, vi } from "vitest";
import type { UIMessageChunk } from "ai";
import type { RunLifecyclePart } from "@zoc-studio/shared-types";

import {
  MAX_REATTACH_ATTEMPTS,
  REATTACH_BASE_DELAYS_MS,
  RuntimeRequestError,
  ZocChatTransport,
  type ActiveRun,
  type SubmissionContext,
  type ZocTransportOptions,
} from "@/features/chat/wire/zoc-transport";
import type { ZocUIMessage } from "@/features/chat/wire/ui-message";

const BASE = "http://127.0.0.1:41000";
const TOKEN = "launch-token-0123456789abcdef";

/** One SSE frame as the runtime writes it. */
function frame(seq: number, chunk: unknown): string {
  return `id: ${seq}\ndata: ${JSON.stringify(chunk)}\n\n`;
}

function textChunk(seq: number, text: string): unknown {
  return { type: "text-delta", id: `t${seq}`, delta: text };
}

function lifecycle(seq: number, state: RunLifecyclePart["state"]): unknown {
  return {
    type: "data-zoc-run",
    id: "run_1",
    data: {
      type: "run-lifecycle",
      seq,
      runId: "run_1",
      messageId: "msg_1",
      ts: "2026-07-30T00:00:00.000Z",
      agentName: null,
      state,
    },
  };
}

/** An SSE response body from a list of pre-rendered frames. */
function sse(frames: readonly string[], status = 200): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const text of frames) controller.enqueue(encoder.encode(text));
      controller.close();
    },
  });
  return new Response(body, { status, headers: { "content-type": "text/event-stream" } });
}

function submission(overrides: Partial<SubmissionContext> = {}): SubmissionContext {
  return {
    mode: "agent",
    permissionMode: "ask",
    modelRef: { provider: "openai", modelId: "gpt-4o" },
    mentions: [],
    ...overrides,
  };
}

function userMessage(text: string): ZocUIMessage {
  return { id: "m1", role: "user", parts: [{ type: "text", text }] } as ZocUIMessage;
}

interface Harness {
  transport: ZocChatTransport;
  calls: Array<{ url: string; init: RequestInit | undefined }>;
  sleeps: number[];
  progress: Array<ActiveRun & { sessionId: string }>;
}

/**
 * A transport over a scripted `fetch`.
 *
 * `streamResponses` is consumed one per stream attempt, so a test scripts a drop simply by
 * listing a short body followed by a longer one — which is what a re-attach observes.
 */
function harness(options: {
  streamResponses: Array<() => Response>;
  runResponse?: () => Response;
  activeRun?: ActiveRun | null;
  submissionContext?: SubmissionContext;
}): Harness {
  const calls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const sleeps: number[] = [];
  const progress: Array<ActiveRun & { sessionId: string }> = [];
  let streamIndex = 0;

  const fetchImpl = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, init });
    if (url.endsWith("/v1/runs")) {
      return (
        options.runResponse?.() ??
        new Response(JSON.stringify({ runId: "run_1", streamUrl: "/v1/runs/run_1/stream" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        })
      );
    }
    if (url.includes("/cancel")) return new Response(JSON.stringify({ accepted: true }));
    const next = options.streamResponses[streamIndex];
    streamIndex += 1;
    return next?.() ?? sse([]);
  });

  const transportOptions: ZocTransportOptions = {
    endpoint: async () => ({ baseUrl: BASE, token: TOKEN }),
    submission: () => options.submissionContext ?? submission(),
    activeRun: () => options.activeRun ?? null,
    onRunProgress: (run) => progress.push(run),
    fetchImpl: fetchImpl as unknown as typeof fetch,
    // No real waiting: the jitter's *bound* is what the contract states, and the schedule
    // is asserted from what was requested rather than from elapsed time.
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    // Maximum jitter, so each recorded sleep equals its base and the schedule is readable.
    random: () => 0.999_999,
  };

  return { transport: new ZocChatTransport(transportOptions), calls, sleeps, progress };
}

async function collect(stream: ReadableStream<UIMessageChunk>): Promise<UIMessageChunk[]> {
  const chunks: UIMessageChunk[] = [];
  const reader = stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    chunks.push(value);
  }
  return chunks;
}

const seqsOf = (chunks: readonly UIMessageChunk[]): Array<number | undefined> =>
  chunks.map((chunk) => (chunk as { data?: { seq?: number } }).data?.seq);

async function send(harnessed: Harness): Promise<UIMessageChunk[]> {
  const stream = await harnessed.transport.sendMessages({
    trigger: "submit-message",
    chatId: "s1",
    messageId: undefined,
    messages: [userMessage("explain this file")],
    abortSignal: undefined,
  });
  return collect(stream);
}

describe("the run request (R7.8)", () => {
  it("sends only the seven declared fields", async () => {
    const harnessed = harness({
      streamResponses: [() => sse([frame(1, lifecycle(1, "completed"))])],
      submissionContext: submission({
        mode: "plan",
        permissionMode: "auto",
        mentions: [{ kind: "file", ref: "src/a.ts", label: "a.ts" }],
      }),
    });
    await send(harnessed);

    const submit = harnessed.calls.find((call) => call.url.endsWith("/v1/runs"));
    const body = JSON.parse(String(submit?.init?.body)) as Record<string, unknown>;

    expect(Object.keys(body).sort()).toEqual([
      "mentions",
      "mode",
      "modelRef",
      "permissionMode",
      // Settings → Permissions, carried to the process that gates tool calls. Until it was sent, the
      // page governed only the in-process `checkAction` surfaces and not the agent's own gate.
      "policy",
      "prompt",
      "sessionId",
    ]);
    expect(body.sessionId).toBe("s1");
    expect(body.prompt).toBe("explain this file");
    expect(body.mode).toBe("plan");
    // The policy is the workspace's own, not a default this transport invented. The runtime reads an
    // absent field as `DEFAULT_PERMISSION_CONFIG`, so sending a wrong shape here would be worse than
    // sending nothing — it would look configured while gating the wrong things.
    expect(body.policy).toMatchObject({
      trust: expect.any(String),
      runMode: expect.any(String),
      commandAllowlist: expect.any(Array),
      protectDeletions: expect.any(Boolean),
      protectDotfiles: expect.any(Boolean),
      protectExternal: expect.any(Boolean),
    });
    expect(body.permissionMode).toBe("auto");
    expect(body.mentions).toEqual([{ kind: "file", ref: "src/a.ts", label: "a.ts" }]);
  });

  it("asks for a worktree only when the surface requested one (ui-rebuild UR9.1)", async () => {
    // The key-set assertion above is the other half: with isolation off the field is absent, so a
    // `false` never travels. The runtime's schema defaults it, and an explicit `false` would be the
    // surface claiming it considered isolation for every Run ever submitted.
    const harnessed = harness({
      streamResponses: [() => sse([frame(1, lifecycle(1, "completed"))])],
      submissionContext: submission({ isolation: true }),
    });
    await send(harnessed);

    const submit = harnessed.calls.find((call) => call.url.endsWith("/v1/runs"));
    const body = JSON.parse(String(submit?.init?.body)) as Record<string, unknown>;
    expect(body.isolation).toBe(true);
    expect(Object.keys(body).sort()).toEqual([
      "isolation",
      "mentions",
      "mode",
      "modelRef",
      "permissionMode",
      "policy",
      "prompt",
      "sessionId",
    ]);
  });

  it("never carries a credential, and never carries the transcript", async () => {
    const harnessed = harness({
      streamResponses: [() => sse([frame(1, lifecycle(1, "completed"))])],
    });
    await send(harnessed);

    const submit = harnessed.calls.find((call) => call.url.endsWith("/v1/runs"));
    const raw = String(submit?.init?.body);
    for (const forbidden of ["apiKey", "api_key", "token", "authorization", "messages"]) {
      expect(raw).not.toContain(forbidden);
    }
    // The token travels as a header, which is where a per-launch credential belongs.
    const headers = submit?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("sends the newest user message even when assistant turns follow in the list", async () => {
    const harnessed = harness({
      streamResponses: [() => sse([frame(1, lifecycle(1, "completed"))])],
    });
    const stream = await harnessed.transport.sendMessages({
      trigger: "submit-message",
      chatId: "s1",
      messageId: undefined,
      messages: [
        userMessage("first question"),
        {
          id: "a1",
          role: "assistant",
          parts: [{ type: "text", text: "an answer" }],
        } as ZocUIMessage,
        userMessage("second question"),
      ],
      abortSignal: undefined,
    });
    await collect(stream);

    const submit = harnessed.calls.find((call) => call.url.endsWith("/v1/runs"));
    expect(JSON.parse(String(submit?.init?.body)).prompt).toBe("second question");
  });

  it("throws the runtime's envelope rather than a bare failure", async () => {
    const harnessed = harness({
      streamResponses: [],
      runResponse: () =>
        new Response(
          JSON.stringify({
            code: "no_key_configured",
            message: "OpenAI needs an API key before it can be used. Add one in Settings.",
            details: null,
            retryable: false,
          }),
          { status: 400, headers: { "content-type": "application/json" } },
        ),
    });

    await expect(send(harnessed)).rejects.toThrow(RuntimeRequestError);
    await expect(send(harnessed)).rejects.toMatchObject({
      status: 400,
      envelope: { code: "no_key_configured", retryable: false },
    });
  });

  it("does not pass the hook's abort signal to the submission", async () => {
    // Aborting the submit would leave a Run the runtime already admitted with no reader.
    // Cancellation is `cancel()`, out of band (R16.1).
    const harnessed = harness({
      streamResponses: [() => sse([frame(1, lifecycle(1, "completed"))])],
    });
    const controller = new AbortController();
    const stream = await harnessed.transport.sendMessages({
      trigger: "submit-message",
      chatId: "s1",
      messageId: undefined,
      messages: [userMessage("hi")],
      abortSignal: controller.signal,
    });
    await collect(stream);

    const submit = harnessed.calls.find((call) => call.url.endsWith("/v1/runs"));
    expect(submit?.init?.signal).toBeUndefined();
  });
});

describe("the sequence contract (R7.7, R16.4)", () => {
  it("forwards a gapless stream in order and ends on the terminal part", async () => {
    const harnessed = harness({
      streamResponses: [
        () =>
          sse([
            frame(1, lifecycle(1, "running")),
            frame(2, textChunk(2, "hello")),
            frame(3, lifecycle(3, "completed")),
          ]),
      ],
    });

    const chunks = await send(harnessed);
    expect(chunks).toHaveLength(3);
    expect(seqsOf(chunks)).toEqual([1, undefined, 3]);
  });

  it("drops a duplicate rather than rendering the part twice", async () => {
    const harnessed = harness({
      streamResponses: [
        () =>
          sse([
            frame(1, lifecycle(1, "running")),
            frame(1, lifecycle(1, "running")),
            frame(2, textChunk(2, "hello")),
            frame(2, textChunk(2, "hello")),
            frame(3, lifecycle(3, "completed")),
          ]),
      ],
    });

    const chunks = await send(harnessed);
    expect(chunks).toHaveLength(3);
  });

  it("skips a keepalive comment without counting it as a part", async () => {
    const harnessed = harness({
      streamResponses: [
        () =>
          sse([
            frame(1, lifecycle(1, "running")),
            ": keepalive\n\n",
            frame(2, lifecycle(2, "completed")),
          ]),
      ],
    });
    expect(await send(harnessed)).toHaveLength(2);
  });

  it("decodes CRLF frames and multiline data across arbitrary network chunks", async () => {
    const raw =
      'id: 1\r\ndata: {"type":"text-delta",\r\ndata: "id":"text-1","delta":"hello"}\r\n\r\n' +
      frame(2, lifecycle(2, "completed")).replaceAll("\n", "\r\n");
    const harnessed = harness({
      streamResponses: [() => sse([...raw])],
    });

    const chunks = await send(harnessed);

    expect(chunks).toHaveLength(2);
    expect(chunks[0]).toMatchObject({ type: "text-delta", delta: "hello" });
    expect((chunks[1] as { data?: RunLifecyclePart }).data?.state).toBe("completed");
    expect(harnessed.calls.filter((call) => call.url.includes("/stream"))).toHaveLength(1);
  });

  it("honors an unsequenced terminal lifecycle without adding an interrupted row", async () => {
    const harnessed = harness({
      streamResponses: [() => sse([`data: ${JSON.stringify(lifecycle(1, "completed"))}\n\n`])],
    });

    const chunks = await send(harnessed);

    expect(chunks).toHaveLength(1);
    expect((chunks[0] as { data?: RunLifecyclePart }).data?.state).toBe("completed");
    expect(harnessed.calls.filter((call) => call.url.includes("/stream"))).toHaveLength(1);
  });

  it("re-attaches on a gap rather than rendering out of order", async () => {
    // The first connection jumps from 1 to 3. Rendering `seq 3` would paint something the
    // renderer cannot un-paint when `seq 2` arrives, so the connection is torn down.
    const harnessed = harness({
      streamResponses: [
        () => sse([frame(1, lifecycle(1, "running")), frame(3, textChunk(3, "late"))]),
        () =>
          sse([
            frame(2, textChunk(2, "middle")),
            frame(3, textChunk(3, "late")),
            frame(4, lifecycle(4, "completed")),
          ]),
      ],
    });

    const chunks = await send(harnessed);
    // Exactly one of each, in order: 1 from the first attempt, 2–4 from the second.
    expect(chunks).toHaveLength(4);
    expect((chunks[1] as { delta?: string }).delta).toBe("middle");
    expect((chunks[2] as { delta?: string }).delta).toBe("late");

    // And the re-attach asked to resume from what was rendered, not from zero.
    const streams = harnessed.calls.filter((call) => call.url.includes("/stream"));
    expect(streams[0]?.url).toContain("fromSeq=0");
    expect(streams[1]?.url).toContain("fromSeq=1");
  });

  it("resumes from the highest rendered seq after a dropped socket", async () => {
    const harnessed = harness({
      streamResponses: [
        () => sse([frame(1, lifecycle(1, "running")), frame(2, textChunk(2, "partial"))]),
        () => sse([frame(3, lifecycle(3, "completed"))]),
      ],
    });

    const chunks = await send(harnessed);
    expect(chunks).toHaveLength(3);
    const streams = harnessed.calls.filter((call) => call.url.includes("/stream"));
    expect(streams[1]?.url).toContain("fromSeq=2");
  });

  it("reports progress so the surface can persist the resume point", async () => {
    const harnessed = harness({
      streamResponses: [
        () => sse([frame(1, lifecycle(1, "running")), frame(2, lifecycle(2, "completed"))]),
      ],
    });
    await send(harnessed);

    expect(harnessed.progress.map((run) => run.lastRenderedSeq)).toEqual([0, 1, 2]);
    expect(harnessed.progress.every((run) => run.sessionId === "s1")).toBe(true);
    expect(harnessed.progress.every((run) => run.runId === "run_1")).toBe(true);
  });
});

describe("bounded re-attach (R16.3, R16.5)", () => {
  it("retries at most five times, with full jitter over the documented bases", async () => {
    const harnessed = harness({
      // Every attempt drops with no terminal part.
      streamResponses: Array.from({ length: 10 }, () => () => sse([])),
    });

    await send(harnessed);

    // Six connections: the first plus five re-attaches.
    const streams = harnessed.calls.filter((call) => call.url.includes("/stream"));
    expect(streams).toHaveLength(MAX_REATTACH_ATTEMPTS + 1);
    // `random()` is pinned near 1, so each requested delay is its base.
    expect(harnessed.sleeps).toEqual(REATTACH_BASE_DELAYS_MS.map((base) => base - 1));
  });

  it("emits exactly one interrupted row when the budget is exhausted", async () => {
    const harnessed = harness({
      streamResponses: Array.from({ length: 10 }, () => () => sse([])),
    });

    const chunks = await send(harnessed);
    expect(chunks).toHaveLength(1);
    const part = (chunks[0] as { data?: RunLifecyclePart }).data;
    expect(part?.state).toBe("interrupted");
    expect(part?.code).toBe("stream_lost");
    // A data part, not an `error` chunk: the surface reconciles the lifecycle row by
    // `runId`, so this updates the row the user is watching rather than adding an
    // unexplained error beneath it.
    expect((chunks[0] as { type?: string }).type).toBe("data-zoc-run");
  });

  it("keeps the parts that did arrive before giving up", async () => {
    const harnessed = harness({
      streamResponses: [
        () => sse([frame(1, lifecycle(1, "running")), frame(2, textChunk(2, "half an answer"))]),
        ...Array.from({ length: 9 }, () => () => sse([])),
      ],
    });

    const chunks = await send(harnessed);
    expect(chunks).toHaveLength(3);
    expect((chunks[1] as { delta?: string }).delta).toBe("half an answer");
    expect((chunks[2] as { data?: RunLifecyclePart }).data?.state).toBe("interrupted");
    // The interrupted part's `seq` continues the space rather than restarting it.
    expect((chunks[2] as { data?: RunLifecyclePart }).data?.seq).toBe(3);
  });

  it("does not retry a 409, because the gap can never be closed", async () => {
    const harnessed = harness({
      streamResponses: [
        () =>
          new Response(JSON.stringify({ code: "resume_window_expired", retryable: false }), {
            status: 409,
          }),
        () => sse([frame(1, lifecycle(1, "completed"))]),
      ],
    });

    const chunks = await send(harnessed);
    expect(harnessed.calls.filter((call) => call.url.includes("/stream"))).toHaveLength(1);
    expect(harnessed.sleeps).toEqual([]);
    expect((chunks[0] as { data?: RunLifecyclePart }).data?.code).toBe("stream_lost");
  });

  it("does not retry a 404 either", async () => {
    const harnessed = harness({
      streamResponses: [
        () => new Response(JSON.stringify({ code: "run_not_found" }), { status: 404 }),
        () => sse([frame(1, lifecycle(1, "completed"))]),
      ],
    });

    await send(harnessed);
    expect(harnessed.calls.filter((call) => call.url.includes("/stream"))).toHaveLength(1);
  });

  it("recovers within the budget rather than reporting interruption", async () => {
    const harnessed = harness({
      streamResponses: [
        () => sse([]),
        () => sse([]),
        () => sse([frame(1, lifecycle(1, "completed"))]),
      ],
    });

    const chunks = await send(harnessed);
    expect(chunks).toHaveLength(1);
    expect((chunks[0] as { data?: RunLifecyclePart }).data?.state).toBe("completed");
    expect(harnessed.sleeps).toHaveLength(2);
  });
});

describe("reconnectToStream (R16.3)", () => {
  it("answers null when the Session has no active Run", async () => {
    const harnessed = harness({ streamResponses: [], activeRun: null });
    expect(await harnessed.transport.reconnectToStream({ chatId: "s1" })).toBeNull();
    expect(harnessed.calls).toEqual([]);
  });

  it("resumes from the surface's lastRenderedSeq, not from zero", async () => {
    const harnessed = harness({
      streamResponses: [() => sse([frame(8, lifecycle(8, "completed"))])],
      activeRun: { runId: "run_1", streamUrl: "/v1/runs/run_1/stream", lastRenderedSeq: 7 },
    });

    const stream = await harnessed.transport.reconnectToStream({ chatId: "s1" });
    expect(stream).not.toBeNull();
    const chunks = await collect(stream as ReadableStream<UIMessageChunk>);

    expect(chunks).toHaveLength(1);
    expect(harnessed.calls[0]?.url).toContain("fromSeq=7");
    // No `POST /v1/runs`: a reconnect must not open a second Run for one turn.
    expect(harnessed.calls.some((call) => call.url.endsWith("/v1/runs"))).toBe(false);
  });
});

describe("cancel (R16.1)", () => {
  it("posts to the cancel route and never aborts the stream", async () => {
    const harnessed = harness({ streamResponses: [] });
    await harnessed.transport.cancel("run_1");

    expect(harnessed.calls).toHaveLength(1);
    expect(harnessed.calls[0]?.url).toBe(`${BASE}/v1/runs/run_1/cancel`);
    expect(harnessed.calls[0]?.init?.method).toBe("POST");
  });

  it("reports failed cancellation so the control can be retried", async () => {
    const options: ZocTransportOptions = {
      endpoint: async () => ({ baseUrl: BASE, token: TOKEN }),
      submission,
      fetchImpl: (async () => {
        throw new Error("socket closed");
      }) as unknown as typeof fetch,
    };
    await expect(new ZocChatTransport(options).cancel("run_1")).rejects.toThrow("socket closed");
  });

  it("releases the socket when a transcript reader is disposed without cancelling the run", async () => {
    const socketCancelled = vi.fn();
    let socketSignal: AbortSignal | null | undefined;
    const socket = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(frame(1, lifecycle(1, "running"))));
      },
      cancel: socketCancelled,
    });
    const calls: string[] = [];
    const transport = new ZocChatTransport({
      endpoint: async () => ({ baseUrl: BASE, token: TOKEN }),
      submission,
      activeRun: () => ({ runId: "run_1", streamUrl: "/v1/runs/run_1/stream", lastRenderedSeq: 0 }),
      fetchImpl: (async (input, init) => {
        calls.push(String(input));
        socketSignal = init?.signal;
        return new Response(socket);
      }) as typeof fetch,
      sleep: async () => undefined,
    });
    const stream = await transport.reconnectToStream({ chatId: "s1" });
    const reader = stream!.getReader();
    await reader.read();
    await reader.cancel();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(socketCancelled).toHaveBeenCalledTimes(1);
    expect(socketSignal?.aborted).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0]).not.toContain("/cancel");
    expect(socket.locked).toBe(false);
  });
});

describe("approval decisions (R11.7, R11.8, R11.9)", () => {
  it("posts one tool decision with the chosen scope, authenticated", async () => {
    const harnessed = harness({ streamResponses: [] });
    await harnessed.transport.decideApproval("run_1", {
      requestId: "req_9",
      decision: "approve",
      scope: "run",
    });

    expect(harnessed.calls).toHaveLength(1);
    expect(harnessed.calls[0]?.url).toBe(`${BASE}/v1/runs/run_1/approvals`);
    expect(harnessed.calls[0]?.init?.method).toBe("POST");
    // `kind` is what lets one route carry both a tool decision and a Plan_Approval, so it is on the
    // wire rather than implied by the fields present.
    expect(JSON.parse(String(harnessed.calls[0]?.init?.body))).toEqual({
      kind: "tool",
      requestId: "req_9",
      decision: "approve",
      scope: "run",
    });
    const headers = harnessed.calls[0]?.init?.headers as Record<string, string>;
    expect(headers.authorization).toBe(`Bearer ${TOKEN}`);
  });

  it("defaults to the narrowest scope when none is given", async () => {
    const harnessed = harness({ streamResponses: [] });
    await harnessed.transport.decideApproval("run_1", { requestId: "req_9", decision: "reject" });
    expect(JSON.parse(String(harnessed.calls[0]?.init?.body)).scope).toBe("call");
  });

  it("throws the envelope rather than swallowing it, unlike cancel", async () => {
    // The three ways this fails are all things the user has to be told: already decided (409, from
    // another window on a shared Session), the window closed (410, R11.9), or the Run is gone (404).
    // A dock that kept asking after any of them would be asking an unanswerable question.
    const options: ZocTransportOptions = {
      endpoint: async () => ({ baseUrl: BASE, token: TOKEN }),
      submission,
      fetchImpl: (async () =>
        new Response(
          JSON.stringify({
            code: "already_decided",
            message: "That request has already been decided.",
            details: null,
            retryable: false,
          }),
          { status: 409, headers: { "content-type": "application/json" } },
        )) as unknown as typeof fetch,
    };

    const failure = await new ZocChatTransport(options)
      .decideApproval("run_1", { requestId: "req_9", decision: "approve", scope: "call" })
      .catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(RuntimeRequestError);
    if (failure instanceof RuntimeRequestError) {
      expect(failure.status).toBe(409);
      expect(failure.envelope.code).toBe("already_decided");
      expect(failure.envelope.retryable).toBe(false);
      // The message is what the dock renders beside the request, so it has to survive the throw.
      expect(failure.message).toBe("That request has already been decided.");
    }
  });
});
