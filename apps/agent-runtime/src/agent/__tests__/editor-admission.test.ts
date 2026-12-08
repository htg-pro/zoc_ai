/**
 * Feature: zoc-agent-chat-rebuild, R6.2, R16.1, R25.1.
 * Socket-free editor admission, provider identity, and cancellation regressions.
 */
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createEditorGenerator } from "../editor-generate.ts";
import { CompletionCache } from "../editor-inference.ts";
import { EmptySecretSource } from "../../providers/keys.ts";
import { qualifyLocalModelStatus } from "../task-model-qualification.ts";
import { RunManager } from "../run-driver.ts";
import { RunStore, SlotManager } from "../run-store.ts";
import { Router } from "../../http/routes.ts";
import {
  registerEditorRoutes,
  type EditorGenerateRequest,
  type EditorRoutesDeps,
} from "../../http/editor-routes.ts";
import { providerFetchThrough } from "../../composition.ts";
import type { WorkspaceClient } from "../../tools/workspace-client.ts";

const LOCAL = "local-llamacpp";
const MODEL = { provider: LOCAL, modelId: "selected-local", baseUrl: "http://127.0.0.1:43112/v1" };
const STATUS = {
  model_id: MODEL.modelId,
  base_url: MODEL.baseUrl,
  state: "ready",
  running: true,
  inference_verified: true,
};
const request = (signal = new AbortController().signal): EditorGenerateRequest => ({
  prompt: "complete this",
  provider: LOCAL,
  modelId: MODEL.modelId,
  baseUrl: MODEL.baseUrl,
  temperature: 0.1,
  maxOutputTokens: 128,
  stopSequences: [],
  signal,
});
const tick = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

function fixture(options: { graceMs?: number; providerDrainTimeoutMs?: number } = {}) {
  const manager = new RunManager({
    store: new RunStore(),
    slots: new SlotManager({ capacity: 3 }),
    ...options,
  });
  const controllers = new Map<string, ReadableStreamDefaultController<never>>();
  const chat = (runId: string) =>
    manager.submit({
      runId,
      messageId: `assistant:${runId}`,
      sessionId: "session",
      provider: LOCAL,
      model: MODEL.modelId,
      conversationMode: "ask",
      permissionMode: "ask",
      open: () =>
        new ReadableStream<never>({
          start: (controller) => {
            controllers.set(runId, controller);
          },
        }),
    });
  return { manager, controllers, chat };
}

function generator(
  manager: RunManager,
  qualify = (model: typeof MODEL) => qualifyLocalModelStatus(model, STATUS),
) {
  const calls: Record<string, unknown>[] = [];
  const streamImpl = ((options: Record<string, unknown>) => {
    calls.push(options);
    return {
      textStream: (async function* () {
        yield "suggestion";
      })(),
    };
  }) as unknown as NonNullable<Parameters<typeof createEditorGenerator>[0]["streamImpl"]>;
  const generate = createEditorGenerator({
    secrets: new EmptySecretSource(),
    streamImpl,
    qualifyModel: (model) => qualify(model as typeof MODEL),
    acquireSlot: (provider, signal) => manager.acquireInferenceSlot(provider, signal),
  });
  return { generate, calls };
}

afterEach(() => vi.useRealTimers());

describe("editor inference shares the chat FIFO and one local slot", () => {
  it("waits behind chat and keeps the next chat behind its held lease", async () => {
    const f = fixture();
    const first = f.chat("chat-1");
    const g = generator(f.manager);
    const editor = g.generate(request())[Symbol.asyncIterator]();
    const token = editor.next();
    const second = f.chat("chat-2");
    await tick();
    expect(g.calls).toHaveLength(0);
    expect(f.controllers.has("chat-2")).toBe(false);
    f.controllers.get("chat-1")?.close();
    await first.driver.inferenceDrained;
    expect(await token).toMatchObject({ value: "suggestion" });
    expect(f.controllers.has("chat-2")).toBe(false);
    expect(f.manager.slots.activeCount).toBe(1);
    await editor.return?.();
    await tick();
    expect(f.controllers.has("chat-2")).toBe(true);
    f.controllers.get("chat-2")?.close();
    await second.driver.inferenceDrained;
  });

  it("removes cancelled queued suggestions without issuing model calls", async () => {
    const f = fixture();
    const first = f.chat("chat-1");
    const abort = new AbortController();
    const g = generator(f.manager);
    const editor = g.generate(request(abort.signal))[Symbol.asyncIterator]();
    const rejected = expect(editor.next()).rejects.toThrow();
    await tick();
    abort.abort(new Error("superseded"));
    await rejected;
    expect(g.calls).toHaveLength(0);
    expect(f.manager.slots.queueDepth).toBe(0);
    f.controllers.get("chat-1")?.close();
    await first.driver.inferenceDrained;
  });

  it("refuses a reused local endpoint after queued admission and releases capacity", async () => {
    const f = fixture();
    const first = f.chat("chat-1");
    let status = STATUS;
    const g = generator(f.manager, (model) => qualifyLocalModelStatus(model, status));
    const editor = g.generate(request())[Symbol.asyncIterator]();
    const rejected = expect(editor.next()).rejects.toThrow(/qualified/u);
    await tick();
    status = { ...STATUS, model_id: "different-model" };
    f.controllers.get("chat-1")?.close();
    await rejected;
    await first.driver.inferenceDrained;
    expect(g.calls).toHaveLength(0);
    expect(f.manager.slots.activeCount).toBe(0);
  });

  it("holds chat capacity after visible cancellation until the provider closes", async () => {
    vi.useFakeTimers();
    const f = fixture({ graceMs: 5, providerDrainTimeoutMs: 50 });
    const first = f.chat("chat-1");
    const second = f.chat("chat-2");
    await tick();
    f.manager.cancel("chat-1");
    await vi.advanceTimersByTimeAsync(6);
    expect(await first.driver.settled).toBe("cancelled");
    expect(f.manager.slots.activeCount).toBe(1);
    expect(f.controllers.has("chat-2")).toBe(false);
    f.controllers.get("chat-1")?.close();
    await first.driver.inferenceDrained;
    await tick();
    expect(f.controllers.has("chat-2")).toBe(true);
    f.controllers.get("chat-2")?.close();
    await second.driver.inferenceDrained;
  });

  it("reports an unavailable provider when cancellation cannot drain it", async () => {
    vi.useFakeTimers();
    const f = fixture({ graceMs: 5, providerDrainTimeoutMs: 10 });
    const first = f.chat("chat-1");
    const queued = f.chat("chat-2");
    await tick();
    f.manager.cancel("chat-1");
    await vi.advanceTimersByTimeAsync(20);
    expect(await queued.driver.settled).toBe("failed");
    expect(f.manager.unavailableProviders).toEqual([LOCAL]);
    expect(() => f.chat("chat-3")).toThrow(/previous provider request/u);
    expect(f.manager.slots.activeCount).toBe(1);
    f.controllers.get("chat-1")?.close();
    await first.driver.inferenceDrained;
    await tick();
    expect(f.manager.unavailableProviders).toEqual([]);
    expect(f.manager.slots.activeCount).toBe(0);
  });

  it("retains an aborted editor lease through late tokens and its drain watchdog", async () => {
    vi.useFakeTimers();
    const f = fixture({ graceMs: 5, providerDrainTimeoutMs: 10 });
    const abort = new AbortController();
    let emitLate!: () => void;
    let finish!: () => void;
    const late = new Promise<void>((resolve) => {
      emitLate = resolve;
    });
    const drained = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const streamImpl = (() => ({
      textStream: (async function* () {
        yield "preview";
        await late;
        yield "late token";
        await drained;
      })(),
    })) as unknown as NonNullable<Parameters<typeof createEditorGenerator>[0]["streamImpl"]>;
    const generate = createEditorGenerator({
      secrets: new EmptySecretSource(),
      streamImpl,
      qualifyModel: (model) => qualifyLocalModelStatus(model, STATUS),
      acquireSlot: (provider, signal) => f.manager.acquireInferenceSlot(provider, signal),
    });
    const editor = generate(request(abort.signal))[Symbol.asyncIterator]();
    expect(await editor.next()).toMatchObject({ value: "preview" });
    let editorFinished = false;
    const pending = editor.next().then((result) => {
      editorFinished = true;
      return result;
    });
    const queued = f.chat("chat-queued");
    abort.abort();
    await vi.advanceTimersByTimeAsync(11);
    expect(await queued.driver.settled).toBe("failed");
    expect(f.manager.unavailableProviders).toEqual([LOCAL]);
    expect(f.manager.slots.activeCount).toBe(1);
    expect(f.controllers.has("chat-queued")).toBe(false);
    emitLate();
    await tick();
    expect(editorFinished).toBe(false);
    expect(f.manager.slots.activeCount).toBe(1);
    finish();
    expect(await pending).toMatchObject({ done: true });
    await tick();
    expect(f.manager.unavailableProviders).toEqual([]);
    expect(f.manager.slots.activeCount).toBe(0);
  });

  it("holds real SDK editor admission until an abort-ignoring raw HTTP response ends", async () => {
    vi.useFakeTimers();
    const f = fixture({ providerDrainTimeoutMs: 10 });
    const abort = new AbortController();
    let raw!: ReadableStreamDefaultController<Uint8Array>;
    const rawFetch = vi.fn(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              raw = controller;
              controller.enqueue(
                new TextEncoder().encode(
                  `data: ${JSON.stringify({
                    id: "fixture",
                    object: "chat.completion.chunk",
                    created: 0,
                    model: MODEL.modelId,
                    choices: [
                      {
                        index: 0,
                        delta: { role: "assistant", content: "preview" },
                        finish_reason: null,
                      },
                    ],
                  })}\n\n`,
                ),
              );
            },
          }),
          { headers: { "content-type": "text/event-stream" } },
        ),
    );
    const generate = createEditorGenerator({
      secrets: new EmptySecretSource(),
      fetch: rawFetch,
      qualifyModel: (model) => qualifyLocalModelStatus(model, STATUS),
      acquireSlot: (provider, signal) => f.manager.acquireInferenceSlot(provider, signal),
    });
    const editor = generate(request(abort.signal))[Symbol.asyncIterator]();
    expect(await editor.next()).toMatchObject({ value: "preview" });
    let finished = false;
    const pending = editor.next().then(
      () => {
        finished = true;
      },
      () => {
        finished = true;
      },
    );
    const queued = f.chat("chat-queued");
    abort.abort();
    await vi.advanceTimersByTimeAsync(11);
    expect(await queued.driver.settled).toBe("failed");
    expect(f.manager.slots.activeCount).toBe(1);
    expect(f.manager.unavailableProviders).toEqual([LOCAL]);
    expect(finished).toBe(false);
    raw.close();
    await pending;
    await tick();
    expect(f.manager.slots.activeCount).toBe(0);
    expect(f.manager.unavailableProviders).toEqual([]);
    expect(rawFetch).toHaveBeenCalledTimes(1);
  });
});

describe("editor identity and native network consent", () => {
  it("keeps provider, endpoint and language completion cache entries separate and bounded", () => {
    const cache = new CompletionCache();
    const key = {
      prefix: "x",
      suffix: "",
      modelId: "same-name",
      provider: LOCAL,
      baseUrl: MODEL.baseUrl,
      language: "python",
    };
    cache.put(key, "local-result", 0);
    expect(cache.get({ ...key, provider: "openai" }, 1)).toBeNull();
    expect(cache.get({ ...key, baseUrl: "http://127.0.0.1:43113/v1" }, 1)).toBeNull();
    expect(cache.get({ ...key, language: "typescript" }, 1)).toBeNull();
    for (let i = 0; i < 300; i++) cache.put({ ...key, prefix: `${i}` }, "result", 1);
    expect(cache.size).toBe(256);
  });

  it("requires actual native authorization for external requests, while loopback can recover", async () => {
    const fetchImpl = vi.fn(async () => new Response("{}"));
    const unavailable = {
      checkNetwork: async () => ({
        ok: false,
        code: "workspace_unavailable",
        message: "unavailable",
      }),
    } as unknown as WorkspaceClient;
    const guarded = providerFetchThrough(unavailable, fetchImpl);
    await expect(guarded("https://api.openai.com/v1/chat/completions")).rejects.toThrow(
      /authorize/u,
    );
    expect(fetchImpl).not.toHaveBeenCalled();
    await guarded("http://127.0.0.1:43112/v1/chat/completions");
    expect(fetchImpl).toHaveBeenCalledTimes(1);
    const allowed = {
      checkNetwork: async () => ({ ok: true, value: { allowed: true } }),
    } as unknown as WorkspaceClient;
    await providerFetchThrough(allowed, fetchImpl)("https://api.openai.com/v1/chat/completions");
    expect(fetchImpl).toHaveBeenCalledTimes(2);
  });
});

function editorRoutes(deps: EditorRoutesDeps) {
  const router = new Router();
  registerEditorRoutes(router, deps);
  return async (path: string, body: object): Promise<string> => {
    const match = router.match("POST", path);
    if (typeof match === "number") throw new Error("route missing");
    const req = Readable.from([Buffer.from(JSON.stringify(body))]) as IncomingMessage;
    const chunks: string[] = [];
    const res = Object.assign(new EventEmitter(), {
      writeHead: () => {},
      write: (chunk: string) => {
        chunks.push(chunk);
        return true;
      },
      end: (chunk: string) => chunks.push(chunk),
    }) as unknown as ServerResponse;
    await match.route.handler({
      req,
      res,
      params: match.params,
      query: new URLSearchParams(),
      env: { token: "test", workspaceRoot: "/workspace", workspaceServicesUrl: "http://127.0.0.1" },
    });
    return chunks.join("");
  };
}

describe("editor routes without sockets", () => {
  it("qualifies cached suggestions again after a local model unload", async () => {
    let status = STATUS;
    const generate = vi.fn(() =>
      (async function* () {
        yield "cached suggestion";
      })(),
    );
    const invoke = editorRoutes({
      generate,
      qualifyModel: (model) => qualifyLocalModelStatus(model, status),
    });
    const body = {
      prefix: "x",
      suffix: "",
      language: "python",
      filePath: "app.py",
      provider: LOCAL,
      model: MODEL.modelId,
      baseUrl: MODEL.baseUrl,
    };
    expect(await invoke("/v1/completions", body)).toContain("cached suggestion");
    status = { ...STATUS, running: false };
    expect(await invoke("/v1/completions", body)).not.toContain("cached suggestion");
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("never supplies a partial inline edit as an authoritative replacement", async () => {
    const invoke = editorRoutes({
      generate: () =>
        (async function* () {
          yield "partial code";
          throw new Error("provider failed");
        })(),
    });
    const output = await invoke("/v1/inline-edit", { instruction: "simplify", code: "original" });
    expect(output).toContain("event: token");
    expect(output).toContain('data: {"text":"","complete":false}');
  });
});
