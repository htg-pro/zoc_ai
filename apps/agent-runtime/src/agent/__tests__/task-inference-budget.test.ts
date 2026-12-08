/** Feature: zoc-agent-chat-rebuild, R16.1, R25.1, task 21. */
import { describe, expect, it, vi } from "vitest";
import { convertReadableStreamToArray } from "ai/test";
import type { InferenceReceipt, TaskUsage } from "@zoc-studio/shared-types";

import { ErrorCode } from "../../http/errors.ts";
import { resolveModel } from "../../providers/registry.ts";
import { observeInference } from "../inference-receipts.ts";
import { meterLocalTaskFetch, TaskTokenMeter } from "../task-inference-budget.ts";

const emptyUsage: TaskUsage = {
  iterations: 0,
  steps: 0,
  inputTokens: 0,
  outputTokens: 0,
  elapsedMs: 0,
  tokensKnown: true,
};

function localModel(meter: TaskTokenMeter, fetch: typeof globalThis.fetch) {
  const ref = {
    provider: "local-llamacpp",
    modelId: "local:fixture",
    baseUrl: "http://127.0.0.1:8080/v1",
  };
  const resolved = resolveModel({ model: ref, apiKey: null, fetch: meterLocalTaskFetch(fetch) });
  const receipts: InferenceReceipt[] = [];
  const model = observeInference(resolved.model, {
    providerId: ref.provider,
    modelId: ref.modelId,
    tokenMeter: meter,
    onReceipt: (receipt) => receipts.push(receipt),
  });
  if (typeof model === "string" || model.specificationVersion !== "v3")
    throw new Error("Expected a v3 model.");
  return { model, receipts };
}

function providerResponse(prompt: number, output: number, streaming: boolean, reason = "stop") {
  const id = "response-1";
  const model = "local:fixture";
  const usage = { prompt_tokens: prompt, completion_tokens: output };
  if (!streaming)
    return Response.json({
      id,
      model,
      choices: [
        { index: 0, message: { role: "assistant", content: "reply" }, finish_reason: reason },
      ],
      usage,
    });
  const chunks = [
    { id, model, choices: [{ index: 0, delta: { content: "reply" }, finish_reason: null }] },
    { id, model, choices: [{ index: 0, delta: {}, finish_reason: reason }] },
    { id, model, choices: [], usage },
  ];
  return new Response(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join(""), {
    headers: { "content-type": "text/event-stream" },
  });
}

describe("task inference admissions", () => {
  it("counts the exact SDK prompt and tool definitions, then clamps generation across stream and child", async () => {
    const requests: { path: string; body: Record<string, unknown> }[] = [];
    let count = 90;
    let output = 30;
    const fetch = vi.fn<typeof globalThis.fetch>(async (url, init) => {
      const path = new URL(String(url)).pathname;
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      requests.push({ path, body });
      return path.endsWith("/input_tokens")
        ? Response.json({ input_tokens: count })
        : providerResponse(count, output, body.stream === true);
    });
    const meter = new TaskTokenMeter(200, 4, 120);
    const { model, receipts } = localModel(meter, fetch);
    const first = await model.doStream({
      prompt: [{ role: "system", content: "Read the workspace." }],
      tools: [{ type: "function", name: "read", inputSchema: { type: "object" } }],
      maxOutputTokens: 60,
    });
    await convertReadableStreamToArray(first.stream);
    expect(requests[0]).toMatchObject({
      path: "/v1/chat/completions/input_tokens",
      body: {
        messages: [{ role: "system", content: "Read the workspace." }],
        tools: [{ function: { name: "read" } }],
      },
    });
    expect(requests[1]?.body).toEqual(requests[0]?.body);
    expect(receipts[0]).toMatchObject({ status: "completed", outputTokens: 30 });

    count = 70;
    output = 10;
    const { model: child } = localModel(meter, fetch);
    const result = await child.doGenerate({ prompt: [], maxOutputTokens: 60 });
    expect(result.usage.outputTokens.total).toBe(10);
    expect(requests[3]?.body).toEqual({ ...requests[2]?.body, max_tokens: 10 });
    await expect(model.doStream({ prompt: [] })).rejects.toThrow("tokens budget");
    expect(fetch).toHaveBeenCalledTimes(4);
    const usage = { ...emptyUsage };
    meter.settle(usage, emptyUsage);
    expect(usage).toMatchObject({
      steps: 2,
      tokensKnown: true,
      inputTokens: 160,
      outputTokens: 40,
    });
  });

  it.each([
    { input: 121, reason: "context budget" },
    { input: -1, reason: "could not count tokens" },
  ])(
    "blocks generation on overlarge or invalid token counts ($input)",
    async ({ input, reason }) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async () =>
        Response.json({ input_tokens: input }),
      );
      const meter = new TaskTokenMeter(200, 1, 120);
      const { model, receipts } = localModel(meter, fetch);
      await expect(model.doStream({ prompt: [] })).rejects.toThrow(reason);
      expect(fetch).toHaveBeenCalledOnce();
      expect(receipts).toEqual([]);
      const usage = { ...emptyUsage };
      meter.settle(usage, emptyUsage);
      expect(usage).toEqual(emptyUsage);
    },
  );

  it("does not start generation when cancelled during the tokenizer response", async () => {
    const abort = new AbortController();
    const fetch = vi.fn<typeof globalThis.fetch>(async () => {
      abort.abort();
      return Response.json({ input_tokens: 90 });
    });
    const { model, receipts } = localModel(new TaskTokenMeter(200, 1, 120), fetch);
    await expect(model.doStream({ prompt: [], abortSignal: abort.signal })).rejects.toMatchObject({
      name: "AbortError",
    });
    expect(fetch).toHaveBeenCalledOnce();
    expect(receipts).toEqual([]);
  });

  it.each([
    { output: 21, reason: "stop" },
    { output: 20, reason: "length" },
  ])(
    "reports a typed budget stop for $reason with $output output tokens",
    async ({ output, reason }) => {
      const fetch = vi.fn<typeof globalThis.fetch>(async (url) =>
        String(url).endsWith("/input_tokens")
          ? Response.json({ input_tokens: 80 })
          : providerResponse(80, output, true, reason),
      );
      const { model, receipts } = localModel(new TaskTokenMeter(100, 3, 90), fetch);
      const result = await model.doStream({ prompt: [], maxOutputTokens: 30 });
      await expect(convertReadableStreamToArray(result.stream)).rejects.toThrow("tokens budget");
      expect(receipts[0]).toMatchObject({
        status: "failed",
        outputTokens: output,
        error: { code: ErrorCode.BUDGET_EXCEEDED },
      });
    },
  );

  it("shares in-flight token reservations and dispatch steps across concurrent delegates", () => {
    const meter = new TaskTokenMeter(100, 2, 100);
    const first = meter.beginRequest(30);
    const second = meter.beginRequest(40);
    expect(first.reserve(30)).toBe(30);
    expect(second.reserve(30)).toBe(10);
    first.settle(30, 5, true);
    second.settle(30, 5, true);
    expect(() => meter.beginRequest(4)).toThrow("steps budget");
  });
});
