/** Feature: zoc-agent-chat-rebuild, R15.6, R16.1, R16.3, task 21. */
import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { tool } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { z } from "zod";

import { RunManager } from "../../agent/run-driver.ts";
import { RunStore, SlotManager } from "../../agent/run-store.ts";
import { Router } from "../routes.ts";
import { registerRunRoutes, runBodySchema, type RunPlan } from "../run-routes.ts";
import { ErrorCode } from "../errors.ts";
import { RunAdmissionRegistry } from "../run-admission.ts";
import { streamRun } from "../../agent/build-agent.ts";
import { COMPLETION_TOOL } from "../../tools/registry.ts";

const BASE = {
  sessionId: "s1",
  userMessageId: "u1",
  idempotencyKey: "k1",
  workspaceGeneration: "g1",
  prompt: "check",
  mode: "agent",
  permissionMode: "ask",
  modelRef: { provider: "local-llamacpp", modelId: "m" },
};
const env = {
  token: "test",
  workspaceRoot: "/workspace",
  workspaceServicesUrl: "http://127.0.0.1",
};

function fixture(planOverride?: () => Promise<RunPlan>) {
  const manager = new RunManager({ store: new RunStore(), slots: new SlotManager() });
  const router = new Router();
  let planned = 0;
  let opened = 0;
  let ids = 0;
  const plan = async (): Promise<RunPlan> => {
    planned += 1;
    if (planOverride !== undefined) return planOverride();
    return {
      provider: "local-llamacpp",
      model: "m",
      open: () => {
        opened += 1;
        return new ReadableStream({ start: (controller) => controller.close() });
      },
    };
  };
  registerRunRoutes(router, {
    manager,
    plan,
    newRunId: () => `r${++ids}`,
    newMessageId: () => `a${ids}`,
  });
  const invoke = async (
    method: string,
    path: string,
    body?: unknown,
    query = new URLSearchParams(),
  ) => {
    const match = router.match(method, path);
    if (typeof match === "number") throw new Error(`Missing route ${path}`);
    const req = Readable.from(
      body === undefined ? [] : [Buffer.from(JSON.stringify(body))],
    ) as IncomingMessage;
    let status = 0;
    let response: unknown;
    const res = {
      writeHead: (value: number) => {
        status = value;
      },
      end: (text: string) => {
        response = JSON.parse(text) as unknown;
      },
    } as unknown as ServerResponse;
    await match.route.handler({
      req,
      res,
      params: match.params,
      query,
      env,
    });
    return { status, body: response };
  };
  return { manager, invoke, counts: () => ({ planned, opened, ids }) };
}

describe("canonical run admission without sockets", () => {
  it("reads only the selected retained run's canonical inference receipts without another dispatch", async () => {
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          initialDelayInMs: null,
          chunkDelayInMs: null,
          chunks: [
            { type: "stream-start", warnings: [] },
            { type: "text-start", id: "t" },
            { type: "text-delta", id: "t", delta: "hi" },
            { type: "text-end", id: "t" },
            {
              type: "finish",
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: { total: 2, noCache: 2, cacheRead: 0, cacheWrite: 0 },
                outputTokens: { total: 1, text: 1, reasoning: 0 },
              },
            },
          ],
        }),
      }),
    });
    const f = fixture(async () => ({
      provider: "local-llamacpp",
      model: "m",
      open: (binding) =>
        streamRun({
          ...binding,
          provider: "local-llamacpp",
          model: "m",
          languageModel: model,
          conversationMode: "agent",
          permissionMode: "ask",
          instructions: { instructions: "test", appliedSources: [], skipped: [] },
          request: {
            instructions: "test",
            pin: null,
            mentions: [],
            toolSchemas: [],
            messages: [{ id: "u1", role: "user", text: "hi" }],
            contextLimit: 1000,
            sessionMessageCount: 1,
          },
          bind: () => ({
            descriptors: [
              {
                name: COMPLETION_TOOL,
                kind: "read",
                description: "",
                tool: tool({ inputSchema: z.object({ summary: z.string() }) }),
              },
            ],
          }),
        }),
    }));
    await f.invoke("POST", "/v1/runs", BASE);
    await f.manager.driver("r1")?.settled;
    const response = await f.invoke(
      "GET",
      "/v1/runs/r1/inference",
      undefined,
      new URLSearchParams({ expectedSessionId: "s1", expectedWorkspaceRoot: "/workspace" }),
    );
    expect(response).toMatchObject({
      status: 200,
      body: {
        schemaVersion: 1,
        workspaceRoot: "/workspace",
        runId: "r1",
        sessionId: "s1",
        state: "completed",
        inferenceReceipts: [
          {
            providerId: "local-llamacpp",
            modelId: "m",
            outputTokens: 1,
            status: "completed",
            usageComplete: true,
          },
        ],
      },
    });
    expect(model.doStreamCalls).toHaveLength(1);
    expect((await f.invoke("GET", "/v1/runs/r1/inference")).body).toEqual(response.body);
    expect(model.doStreamCalls).toHaveLength(1);
    await expect(
      f.invoke(
        "GET",
        "/v1/runs/r1/inference",
        undefined,
        new URLSearchParams({ expectedSessionId: "different" }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    await expect(
      f.invoke(
        "GET",
        "/v1/runs/r1/inference",
        undefined,
        new URLSearchParams({ expectedWorkspaceRoot: "/other" }),
      ),
    ).rejects.toMatchObject({ status: 409 });
    f.manager.store.delete("r1");
    await expect(f.invoke("GET", "/v1/runs/r1/inference")).rejects.toMatchObject({ status: 404 });
  });

  it("does not invent inference observations for a run that never dispatched a model", async () => {
    const f = fixture();
    await f.invoke("POST", "/v1/runs", BASE);
    await f.manager.driver("r1")?.settled;
    expect(await f.invoke("GET", "/v1/runs/r1/inference")).toMatchObject({
      status: 200,
      body: { runId: "r1", inferenceReceipts: [] },
    });
    await expect(f.invoke("GET", "/v1/runs/missing/inference")).rejects.toMatchObject({
      status: 404,
    });
  });

  it("coalesces concurrent retries before planning and dispatch", async () => {
    const f = fixture();
    const replies = await Promise.all([
      f.invoke("POST", "/v1/runs", BASE),
      f.invoke("POST", "/v1/runs", {
        ...BASE,
        modelRef: { modelId: "m", provider: "local-llamacpp" },
      }),
    ]);
    expect(replies[0]).toEqual(replies[1]);
    expect(f.counts()).toEqual({ planned: 1, opened: 1, ids: 1 });
    await f.manager.driver("r1")?.settled;
  });

  it("rejects changed content or settings under the same message identity", async () => {
    const f = fixture();
    await f.invoke("POST", "/v1/runs", BASE);
    await expect(
      f.invoke("POST", "/v1/runs", { ...BASE, idempotencyKey: "k2", prompt: "different" }),
    ).rejects.toMatchObject({ status: 409, envelope: { code: ErrorCode.IDEMPOTENCY_CONFLICT } });
    expect(f.counts().planned).toBe(1);
  });

  it("isolates keys by workspace generation and session", async () => {
    const f = fixture();
    await f.invoke("POST", "/v1/runs", BASE);
    await f.invoke("POST", "/v1/runs", { ...BASE, workspaceGeneration: "g2" });
    await f.invoke("POST", "/v1/runs", { ...BASE, sessionId: "s2" });
    expect(f.counts().planned).toBe(3);
  });

  it("retries a failed pre-admission plan without retaining a poisoned key", async () => {
    let calls = 0;
    const f = fixture(async () => {
      if (++calls === 1) throw new Error("not ready");
      return {
        provider: "openai",
        model: "m",
        open: () => new ReadableStream({ start: (controller) => controller.close() }),
      };
    });
    await expect(f.invoke("POST", "/v1/runs", BASE)).rejects.toThrow("not ready");
    await f.invoke("POST", "/v1/runs", BASE);
    expect(calls).toBe(2);
  });

  it("retains an expired key as a tombstone instead of repeating tool effects", async () => {
    const f = fixture();
    await f.invoke("POST", "/v1/runs", BASE);
    await f.manager.driver("r1")?.settled;
    f.manager.store.delete("r1");
    await expect(f.invoke("POST", "/v1/runs", BASE)).rejects.toMatchObject({
      status: 410,
      envelope: { code: ErrorCode.RUN_NOT_FOUND },
    });
    expect(f.counts().planned).toBe(1);
  });

  it("bounds retained admissions without evicting a key that might repeat effects", async () => {
    const admissions = new RunAdmissionRegistry(1);
    const response = { runId: "r1", streamUrl: "/stream", queuePosition: null };
    await admissions.admit(BASE, "/workspace", async () => response);
    expect(() =>
      admissions.admit(
        { ...BASE, userMessageId: "u2", idempotencyKey: "k2" },
        "/workspace",
        async () => response,
      ),
    ).toThrow();
    await expect(
      admissions.admit(BASE, "/workspace", async () => {
        throw new Error("duplicate");
      }),
    ).resolves.toEqual(response);
  });

  it("reports actual route support without claiming model inference qualification", async () => {
    const f = fixture();
    const response = await f.invoke("GET", "/v1/capabilities");
    expect(response.body).toMatchObject({
      status: "ready",
      supportedActions: ["chat.submit", "chat.cancel", "chat.steer"],
      inference: { status: "unverified" },
    });
  });

  it("rejects invalid manifest ranges and unbounded sampling/budgets", () => {
    expect(runBodySchema.safeParse({ ...BASE, sampling: { topP: 0 } }).success).toBe(false);
    expect(runBodySchema.safeParse({ ...BASE, budgets: { maxSteps: 101 } }).success).toBe(false);
    expect(
      runBodySchema.safeParse({
        ...BASE,
        contextManifest: {
          entries: [
            {
              path: "a",
              hash: `sha256:${"a".repeat(64)}`,
              ranges: [{ startLine: 2, endLine: 1 }],
              kind: "selection",
              estimatedTokens: 1,
              truncated: false,
            },
          ],
        },
      }).success,
    ).toBe(false);
  });
});
