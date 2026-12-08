/**
 * Feature: zoc-agent-chat-rebuild, R16.1, R25.1.
 * Socket-free raw provider EOF and bounded-buffer regression coverage.
 */
import { describe, expect, it, vi } from "vitest";
import { ProviderDrainTracker } from "../provider-drain.ts";
import { RunManager } from "../run-driver.ts";
import { RunStore, SlotManager } from "../run-store.ts";
import type { ZocUIChunk } from "../build-agent.ts";

const tick = async () => {
  for (let i = 0; i < 8; i++) await Promise.resolve();
};

describe("provider transport drain", () => {
  it("preserves response status, headers and bytes until normal EOF", async () => {
    const tracker = new ProviderDrainTracker(
      async () =>
        new Response("answer", {
          status: 201,
          headers: { "x-test": "yes" },
        }),
    );
    const response = await tracker.fetch("http://127.0.0.1/v1");
    expect(response.status).toBe(201);
    expect(response.headers.get("x-test")).toBe("yes");
    expect(await response.text()).toBe("answer");
    await tracker.drained();
    expect(tracker.activeCount).toBe(0);
  });

  it("keeps early consumer cancellation pending until the raw response closes", async () => {
    let raw!: ReadableStreamDefaultController<Uint8Array>;
    const tracker = new ProviderDrainTracker(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              raw = controller;
            },
          }),
        ),
    );
    const response = await tracker.fetch("http://127.0.0.1/v1");
    await response.body!.cancel();
    expect(tracker.activeCount).toBe(1);
    raw.enqueue(new TextEncoder().encode("late"));
    await tick();
    expect(tracker.activeCount).toBe(1);
    raw.close();
    await tracker.drained();
    expect(tracker.activeCount).toBe(0);
  });

  it("drains an abort-ignoring body without treating abort as provider EOF", async () => {
    let raw!: ReadableStreamDefaultController<Uint8Array>;
    const abort = new AbortController();
    const tracker = new ProviderDrainTracker(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              raw = controller;
            },
          }),
        ),
    );
    const response = await tracker.fetch("http://127.0.0.1/v1", { signal: abort.signal });
    abort.abort(new Error("cancelled"));
    await expect(response.text()).rejects.toThrow("cancelled");
    expect(tracker.activeCount).toBe(1);
    raw.enqueue(new Uint8Array(100_000));
    await tick();
    expect(tracker.activeCount).toBe(1);
    raw.close();
    await tracker.drained();
    expect(tracker.activeCount).toBe(0);
  });

  it("bounds unread response buffering and drains it when the consumer cancels", async () => {
    let produced = 0;
    const tracker = new ProviderDrainTracker(
      async () =>
        new Response(
          new ReadableStream({
            pull(controller) {
              if (produced === 20) controller.close();
              else {
                produced++;
                controller.enqueue(new Uint8Array(16 * 1024));
              }
            },
          }),
        ),
    );
    const response = await tracker.fetch("http://127.0.0.1/v1");
    await tick();
    await tick();
    expect(produced).toBeLessThanOrEqual(5);
    expect(tracker.activeCount).toBe(1);
    await response.body!.cancel();
    await tracker.drained();
    expect(produced).toBe(20);
  });

  it("tracks a header wait and clears failed or bodyless calls", async () => {
    let finish!: (response: Response) => void;
    const upstream = vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          finish = resolve;
        }),
    );
    const tracker = new ProviderDrainTracker(upstream);
    const pending = tracker.fetch("http://127.0.0.1/v1");
    expect(tracker.activeCount).toBe(1);
    finish(new Response(null, { status: 204 }));
    expect((await pending).status).toBe(204);
    await tracker.drained();
    upstream.mockRejectedValueOnce(new Error("fetch failed"));
    await expect(tracker.fetch("http://127.0.0.1/v1")).rejects.toThrow("fetch failed");
    expect(tracker.activeCount).toBe(0);
  });
});

describe("run and managed-child transport admission", () => {
  it("retains chat admission when the visible stream ends before raw provider EOF", async () => {
    let raw!: ReadableStreamDefaultController<Uint8Array>;
    const tracker = new ProviderDrainTracker(
      async () =>
        new Response(
          new ReadableStream({
            start(controller) {
              raw = controller;
            },
          }),
        ),
    );
    const manager = new RunManager({
      store: new RunStore(),
      slots: new SlotManager({ capacity: 1 }),
    });
    const opened: string[] = [];
    let closeNext!: () => void;
    const first = manager.submit({
      runId: "first",
      messageId: "msg-first",
      sessionId: "s",
      provider: "local-llamacpp",
      model: "fixture",
      conversationMode: "ask",
      permissionMode: "ask",
      open: async (binding) => {
        binding.providerDrain?.(() => tracker.drained());
        await tracker.fetch("http://127.0.0.1/v1", { signal: binding.signal });
        return new ReadableStream<ZocUIChunk>({
          start(controller) {
            opened.push("first");
            binding.signal.addEventListener("abort", () => controller.close(), { once: true });
          },
        });
      },
    });
    const next = manager.submit({
      runId: "next",
      messageId: "msg-next",
      sessionId: "next",
      provider: "local-llamacpp",
      model: "fixture",
      conversationMode: "ask",
      permissionMode: "ask",
      open: () =>
        new ReadableStream<ZocUIChunk>({
          start(controller) {
            opened.push("next");
            closeNext = () => controller.close();
          },
        }),
    });
    await vi.waitFor(() => expect(opened).toEqual(["first"]));
    manager.cancel("first");
    expect(await first.driver.settled).toBe("cancelled");
    expect(manager.slots.activeRunIds).toEqual(["first"]);
    expect(opened).toEqual(["first"]);
    raw.close();
    await first.driver.inferenceDrained;
    await tick();
    expect(opened).toEqual(["first", "next"]);
    closeNext();
    await next.driver.inferenceDrained;
    await tick();
    expect(manager.slots.activeCount).toBe(0);
  });

  it("waits for parent provider EOF before giving capacity to a managed child", async () => {
    let providerEOF!: () => void;
    const drained = new Promise<void>((resolve) => {
      providerEOF = resolve;
    });
    const manager = new RunManager({
      store: new RunStore(),
      slots: new SlotManager({ capacity: 1 }),
    });
    let closeParent!: () => void;
    const parent = manager.submit({
      runId: "parent",
      messageId: "msg-parent",
      sessionId: "s",
      provider: "local-llamacpp",
      model: "fixture",
      conversationMode: "agent",
      permissionMode: "ask",
      open: (binding) => {
        binding.providerDrain?.(() => drained);
        return new ReadableStream<ZocUIChunk>({
          start(controller) {
            closeParent = () => controller.close();
          },
        });
      },
    });
    await tick();
    let childOpened = false;
    const work = manager.withChildSlot("parent", async () => {
      const child = manager.submit({
        runId: "child",
        parentRunId: "parent",
        messageId: "msg-child",
        sessionId: "s",
        provider: "local-llamacpp",
        model: "fixture",
        conversationMode: "ask",
        permissionMode: "ask",
        open: () =>
          new ReadableStream<ZocUIChunk>({
            start(controller) {
              childOpened = true;
              controller.close();
            },
          }),
      });
      await child.driver.inferenceDrained;
      return "child result";
    });
    await tick();
    expect(childOpened).toBe(false);
    expect(manager.slots.activeRunIds).toEqual(["parent"]);
    providerEOF();
    expect(await work).toBe("child result");
    expect(childOpened).toBe(true);
    expect(manager.slots.activeRunIds).toEqual(["parent"]);
    closeParent();
    await parent.driver.inferenceDrained;
  });
});
