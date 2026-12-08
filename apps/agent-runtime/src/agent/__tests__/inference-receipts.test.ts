/** Feature: zoc-agent-chat-rebuild, R13.8, R13.10, R15.6, R16.1. */
import { describe, expect, it, vi } from "vitest";
import { MockLanguageModelV3, convertReadableStreamToArray } from "ai/test";
import type { LanguageModel } from "ai";
import type { InferenceReceipt } from "@zoc-studio/shared-types";

import { observeInference } from "../inference-receipts.ts";
import { resolveModel } from "../../providers/registry.ts";

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV3["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;
const NS = 1_000_000n;
const usage = (output: number | undefined): Extract<StreamPart, { type: "finish" }>["usage"] => ({
  inputTokens: { total: 20, noCache: 20, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: output, text: output, reasoning: 0 },
});
const finished = (output: number | undefined): StreamPart => ({
  type: "finish",
  usage: usage(output),
  finishReason: { unified: "stop", raw: "stop" },
});

function timedModel(
  parts: readonly (readonly [number, StreamPart])[],
  clock: { at: bigint },
  onEnd?: () => void,
): MockLanguageModelV3 {
  return new MockLanguageModelV3({
    doStream: async () => {
      let cursor = 0;
      return {
        stream: new ReadableStream<StreamPart>(
          {
            pull(controller) {
              const entry = parts[cursor++];
              if (entry === undefined) {
                onEnd?.();
                controller.close();
                return;
              }
              clock.at = BigInt(entry[0]) * NS;
              controller.enqueue(entry[1]);
            },
          },
          { highWaterMark: 0 },
        ),
      };
    },
  });
}

function measured(model: LanguageModel, clock: { at: bigint }, local = false) {
  const receipts: InferenceReceipt[] = [];
  const wrapped = observeInference(model, {
    providerId: local ? "local-llamacpp" : "openai",
    modelId: "m",
    nowNs: () => clock.at,
    onReceipt: (receipt) => receipts.push(receipt),
  });
  if (typeof wrapped === "string" || wrapped.specificationVersion !== "v3")
    throw new Error("Expected a streaming adapter.");
  return { model: wrapped, receipts };
}

it.each(["local-llamacpp", "xai"])(
  "meters final %s provider counters and keeps adapter-default zeros unknown",
  async (providerId) => {
    const clock = { at: 0n };
    const settle = vi.fn(() => null);
    const beginRequest = vi.fn(() => ({ reserve: () => 100, settle }));
    const model = observeInference(timedModel([[20, finished(0)]], clock), {
      providerId,
      modelId: "m",
      tokenMeter: { beginRequest },
    });
    if (typeof model === "string" || model.specificationVersion !== "v3")
      throw new Error("Expected a streaming adapter.");
    const request = await model.doStream({ prompt: [] });
    expect(beginRequest).toHaveBeenCalledOnce();
    expect(settle).not.toHaveBeenCalled();
    await convertReadableStreamToArray(request.stream);
    expect(settle.mock.calls).toEqual([[20, null, true, false]]);
  },
);

it("reserves an incomplete request when the provider never supplies a finish", async () => {
  const clock = { at: 0n };
  const settle = vi.fn(() => null);
  const model = observeInference(
    timedModel([[20, { type: "text-delta", id: "t", delta: "partial" }]], clock),
    {
      providerId: "openai",
      modelId: "m",
      tokenMeter: { beginRequest: () => ({ reserve: () => 100, settle }) },
    },
  );
  if (typeof model === "string" || model.specificationVersion !== "v3")
    throw new Error("Expected a streaming adapter.");
  await convertReadableStreamToArray((await model.doStream({ prompt: [] })).stream);
  expect(settle.mock.calls).toEqual([[null, null, false, false]]);
});

describe("provider inference observations without sockets", () => {
  it("counts prefill in request duration, ignores empty/start chunks, and retains provider counters", async () => {
    const clock = { at: 1000n * NS };
    const f = measured(
      timedModel(
        [
          [1200, { type: "stream-start", warnings: [] }],
          [1400, { type: "text-start", id: "t" }],
          [1500, { type: "text-delta", id: "t", delta: "" }],
          [1900, { type: "text-delta", id: "t", delta: "first" }],
          [2500, { type: "text-delta", id: "t", delta: "last" }],
          [3000, finished(6)],
        ],
        clock,
        () => {
          clock.at = 40_000n * NS;
        },
      ),
      clock,
    );
    await convertReadableStreamToArray((await f.model.doStream({ prompt: [] })).stream);
    expect(f.receipts).toHaveLength(1);
    expect(f.receipts[0]).toMatchObject({
      requestStartedNs: "1000000000",
      firstOutputNs: "1900000000",
      completedNs: "3000000000",
      firstOutputKind: "text",
      outputTokens: 6,
      status: "completed",
      usageComplete: true,
      error: null,
    });
    expect(
      (Number(f.receipts[0]?.firstOutputNs) - Number(f.receipts[0]?.requestStartedNs)) / 1e6,
    ).toBe(900);
    expect(
      (6 * 1e9) / (Number(f.receipts[0]?.completedNs) - Number(f.receipts[0]?.requestStartedNs)),
    ).toBe(3);
    expect(f.receipts[0]?.runtimePid).toBe(process.pid);
    expect(f.receipts[0]?.clockId).toBeTruthy();
  });

  it("leaves provider-token throughput unavailable when counters are absent", async () => {
    const clock = { at: 1000n * NS };
    const f = measured(
      timedModel(
        [
          [1100, { type: "text-delta", id: "t", delta: "a long answer with many characters" }],
          [1200, finished(undefined)],
        ],
        clock,
      ),
      clock,
    );
    await convertReadableStreamToArray((await f.model.doStream({ prompt: [] })).stream);
    expect(f.receipts[0]).toMatchObject({
      status: "completed",
      outputTokens: null,
      usageComplete: false,
    });
  });

  it("accepts a reported zero and does not replace it with a text estimate", async () => {
    const clock = { at: 1000n * NS };
    const f = measured(
      timedModel(
        [
          [1100, { type: "text-delta", id: "t", delta: "hi" }],
          [1200, finished(0)],
        ],
        clock,
      ),
      clock,
    );
    await convertReadableStreamToArray((await f.model.doStream({ prompt: [] })).stream);
    expect(f.receipts[0]).toMatchObject({ outputTokens: 0, usageComplete: true });
  });

  it("rejects compatible-adapter zero defaults when raw completion usage is missing", async () => {
    const clock = { at: 1000n * NS };
    const end = {
      ...finished(0),
      usage: { ...usage(0), raw: { prompt_tokens: 20 } },
    } as StreamPart;
    const f = measured(
      timedModel(
        [
          [1100, { type: "text-delta", id: "t", delta: "hi" }],
          [1200, end],
        ],
        clock,
      ),
      clock,
      true,
    );
    await convertReadableStreamToArray((await f.model.doStream({ prompt: [] })).stream);
    expect(f.receipts[0]).toMatchObject({
      outputTokens: null,
      usageComplete: false,
      nativeTimings: null,
    });
  });

  it.each(["reasoning-delta", "tool-input-delta"] as const)(
    "measures first nonempty %s as model output",
    async (type) => {
      const clock = { at: 1000n * NS };
      const f = measured(
        timedModel(
          [
            [1100, { type, id: "t", delta: "x" }],
            [1200, finished(1)],
          ],
          clock,
        ),
        clock,
      );
      await convertReadableStreamToArray((await f.model.doStream({ prompt: [] })).stream);
      expect(f.receipts[0]).toMatchObject({
        firstOutputNs: "1100000000",
        firstOutputKind: type === "reasoning-delta" ? "reasoning" : "tool-input",
      });
    },
  );

  it("records silent completion without inventing a first output stamp", async () => {
    const clock = { at: 1000n * NS };
    const f = measured(timedModel([[1100, finished(0)]], clock), clock);
    await convertReadableStreamToArray((await f.model.doStream({ prompt: [] })).stream);
    expect(f.receipts[0]).toMatchObject({
      firstOutputNs: null,
      firstOutputKind: null,
      outputTokens: 0,
    });
  });

  it("observes local provider output before tool-call healing delays presentation", async () => {
    const clock = { at: 1000n * NS };
    const f = measured(
      timedModel(
        [
          [
            1100,
            {
              type: "raw",
              rawValue: { choices: [{ delta: { content: "<tool_call>{" }, finish_reason: null }] },
            },
          ],
          [1900, { type: "tool-call", toolCallId: "c", toolName: "read", input: "{}" }],
          [2000, finished(4)],
        ],
        clock,
      ),
      clock,
      true,
    );
    const chunks = await convertReadableStreamToArray(
      (await f.model.doStream({ prompt: [] })).stream,
    );
    expect(f.receipts[0]).toMatchObject({
      firstOutputNs: "1100000000",
      firstOutputKind: "text",
      completedNs: "2000000000",
    });
    expect(chunks.some((chunk) => chunk.type === "raw")).toBe(false);
  });

  it.each([false, true])(
    "rejects raw model output after finish (prior output: %s)",
    async (priorOutput) => {
      const clock = { at: 1000n * NS };
      const parts: [number, StreamPart][] = priorOutput
        ? [[1100, { type: "text-delta", id: "t", delta: "early" }]]
        : [];
      parts.push(
        [1200, finished(2)],
        [
          1300,
          {
            type: "raw",
            rawValue: { choices: [{ delta: { content: "late" }, finish_reason: null }] },
          },
        ],
      );
      const f = measured(timedModel(parts, clock), clock, true);
      await convertReadableStreamToArray((await f.model.doStream({ prompt: [] })).stream);
      expect(f.receipts[0]).toMatchObject({
        status: "failed",
        usageComplete: false,
        completedNs: "1300000000",
        firstOutputNs: priorOutput ? "1100000000" : null,
        nativeTimings: null,
      });
      expect(f.receipts[0]?.error).toBeTruthy();
    },
  );

  it("records dispatch rejection as failed without a first output or counter", async () => {
    const clock = { at: 1000n * NS };
    const f = measured(
      new MockLanguageModelV3({
        doStream: async () => {
          clock.at = 1100n * NS;
          throw new Error("provider failed");
        },
      }),
      clock,
    );
    await expect(f.model.doStream({ prompt: [] })).rejects.toThrow("provider failed");
    expect(f.receipts[0]).toMatchObject({
      status: "failed",
      usageComplete: false,
      firstOutputNs: null,
      outputTokens: null,
      completedNs: "1100000000",
    });
    expect(f.receipts[0]?.error?.code).toBeTruthy();
  });

  it("records provider error chunks and incomplete streams without claiming complete usage", async () => {
    for (const parts of [
      [
        [1100, { type: "text-delta", id: "t", delta: "partial" }],
        [1200, { type: "error", error: new Error("stream failed") }],
      ],
      [[1100, { type: "text-delta", id: "t", delta: "partial" }]],
    ] as readonly (readonly [number, StreamPart])[][]) {
      const clock = { at: 1000n * NS };
      const f = measured(timedModel(parts, clock), clock);
      await convertReadableStreamToArray((await f.model.doStream({ prompt: [] })).stream);
      expect(f.receipts).toHaveLength(1);
      expect(f.receipts[0]).toMatchObject({
        status: "failed",
        firstOutputNs: "1100000000",
        usageComplete: false,
      });
    }
  });

  it("records a stream read failure and preserves it for the consumer", async () => {
    const clock = { at: 1000n * NS };
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: new ReadableStream({
          pull(controller) {
            clock.at = 1200n * NS;
            controller.error(new Error("connection closed"));
          },
        }),
      }),
    });
    const f = measured(model, clock);
    await expect(
      convertReadableStreamToArray((await f.model.doStream({ prompt: [] })).stream),
    ).rejects.toThrow("connection closed");
    expect(f.receipts[0]).toMatchObject({
      status: "failed",
      completedNs: "1200000000",
      usageComplete: false,
    });
  });

  it("emits cancellation immediately even when dispatch has not settled", async () => {
    const clock = { at: 1000n * NS };
    let resolve!: (result: Awaited<ReturnType<MockLanguageModelV3["doStream"]>>) => void;
    const model = new MockLanguageModelV3({
      doStream: () =>
        new Promise((done) => {
          resolve = done;
        }),
    });
    const f = measured(model, clock);
    const controller = new AbortController();
    const pending = f.model.doStream({ prompt: [], abortSignal: controller.signal });
    await Promise.resolve();
    clock.at = 1100n * NS;
    controller.abort(new DOMException("cancelled", "AbortError"));
    expect(f.receipts[0]).toMatchObject({
      status: "cancelled",
      usageComplete: false,
      completedNs: "1100000000",
    });
    resolve({ stream: new ReadableStream({ start: (stream) => stream.close() }) });
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(f.receipts).toHaveLength(1);
  });

  it("cancels a pending provider read after partial output without a fabricated token total", async () => {
    const clock = { at: 1000n * NS };
    const cancel = vi.fn();
    let sent = false;
    const f = measured(
      new MockLanguageModelV3({
        doStream: async () => ({
          stream: new ReadableStream<StreamPart>(
            {
              pull(controller) {
                if (!sent) {
                  sent = true;
                  clock.at = 1100n * NS;
                  controller.enqueue({ type: "text-delta", id: "t", delta: "partial" });
                }
              },
              cancel,
            },
            { highWaterMark: 0 },
          ),
        }),
      }),
      clock,
    );
    const controller = new AbortController();
    const reader = (
      await f.model.doStream({ prompt: [], abortSignal: controller.signal })
    ).stream.getReader();
    await reader.read();
    clock.at = 1200n * NS;
    controller.abort();
    expect(f.receipts[0]).toMatchObject({
      status: "cancelled",
      firstOutputNs: "1100000000",
      completedNs: "1200000000",
      outputTokens: null,
      usageComplete: false,
    });
    await reader.cancel();
    expect(cancel).toHaveBeenCalledTimes(1);
  });

  it.each(["authoritative alias", "unqualified filename"])(
    "qualifies SDK native final timing identity for %s while removing raw response content",
    async (identity) => {
      const selectedId = "local:sha256-model-a";
      const responseModel = identity === "authoritative alias" ? selectedId : "model-a-Q4_K_M.gguf";
      let requestBody: Record<string, unknown> | null = null;
      const body =
        [
          {
            id: "cmpl-1",
            model: responseModel,
            choices: [{ index: 0, delta: { content: "hi" }, finish_reason: null }],
            hidden: "CANARY_RAW_OUTPUT",
          },
          {
            id: "cmpl-1",
            model: responseModel,
            choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
          },
          {
            id: "cmpl-1",
            model: responseModel,
            choices: [],
            usage: { prompt_tokens: 20, completion_tokens: 2 },
            timings: { prompt_n: 20, prompt_ms: 1, predicted_n: 2, predicted_ms: 1 },
            hidden: "CANARY_RAW_OUTPUT",
          },
        ]
          .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
          .join("") + "data: [DONE]\n\n";
      const fetchMock = vi.fn<typeof fetch>(async (_url, init) => {
        requestBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
        return new Response(body, {
          status: 200,
          headers: { "content-type": "text/event-stream" },
        });
      });
      const local = resolveModel({
        model: {
          provider: "local-llamacpp",
          modelId: selectedId,
          baseUrl: "http://127.0.0.1:8080/v1",
        },
        apiKey: null,
        fetch: fetchMock,
      });
      let at = 1000n * NS;
      const receipts: InferenceReceipt[] = [];
      const observed = observeInference(local.model, {
        providerId: "local-llamacpp",
        modelId: selectedId,
        nowNs: () => {
          const stamp = at;
          at += 100n * NS;
          return stamp;
        },
        onReceipt: (receipt) => receipts.push(receipt),
      });
      if (typeof observed === "string" || observed.specificationVersion !== "v3")
        throw new Error("Expected local stream model.");
      const parts = await convertReadableStreamToArray(
        (await observed.doStream({ prompt: [] })).stream,
      );
      expect(requestBody).toMatchObject({
        model: selectedId,
        stream: true,
        stream_options: { include_usage: true },
      });
      expect(parts.some((part) => part.type === "raw")).toBe(false);
      expect(JSON.stringify({ parts, receipts })).not.toContain("CANARY_RAW_OUTPUT");
      expect(receipts[0]).toMatchObject({
        providerResponseId: "cmpl-1",
        outputTokens: 2,
        usageComplete: true,
        modelId: selectedId,
      });
      if (identity === "authoritative alias") {
        expect(receipts[0]).toMatchObject({
          nativeTimingsUnavailableReason: null,
          nativeTimings: {
            source: "llama-server-timings",
            promptTokens: 20,
            promptMs: 1,
            predictedTokens: 2,
            predictedMs: 1,
          },
        });
      } else {
        expect(receipts[0]?.nativeTimings).toBeNull();
        expect(receipts[0]?.nativeTimingsUnavailableReason).toContain("identity");
      }
      expect(fetchMock).toHaveBeenCalledTimes(1);
    },
  );

  it.each(["count", "model", "identity", "duration", "partial", "invalid"])(
    "rejects %s native timing evidence",
    async (fault) => {
      const clock = { at: 1000n * NS };
      const raw = {
        id: fault === "identity" ? "wrong" : "id-1",
        model: fault === "model" ? "wrong" : "m",
        choices: fault === "partial" ? [{ delta: { content: "text" }, finish_reason: null }] : [],
        usage: { completion_tokens: fault === "count" ? 3 : 2 },
        timings: {
          prompt_n: 20,
          prompt_ms: 10,
          predicted_n: 2,
          predicted_ms: fault === "duration" ? 1000 : fault === "invalid" ? -1 : 50,
        },
      };
      const f = measured(
        timedModel(
          [
            [1050, { type: "response-metadata", id: "id-1" }],
            [1100, { type: "text-delta", id: "t", delta: "hi" }],
            [1150, { type: "raw", rawValue: raw }],
            [1200, finished(2)],
          ],
          clock,
        ),
        clock,
        true,
      );
      await convertReadableStreamToArray((await f.model.doStream({ prompt: [] })).stream);
      expect(f.receipts[0]?.nativeTimings).toBeNull();
      expect(f.receipts[0]?.nativeTimingsUnavailableReason).toBeTruthy();
    },
  );
});
