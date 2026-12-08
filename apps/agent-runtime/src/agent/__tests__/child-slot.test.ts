/** Feature: zoc-agent-chat-rebuild, task 29.1 (R25.1, R25.6). */
import { describe, expect, it, vi } from "vitest";
import type { ZocUIChunk } from "../build-agent.ts";
import { RunManager } from "../run-driver.ts";
import { RunStore, SlotManager } from "../run-store.ts";

const tick = async (): Promise<void> => {
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
};

function harness(capacity = 1, local = true, queueLimit = 32) {
  const slots = new SlotManager({ capacity, isLocal: () => local, queueLimit });
  const manager = new RunManager({ store: new RunStore(), slots, graceMs: 5 });
  const close = new Map<string, () => void>();
  const opened = vi.fn();
  function submit(runId: string, parentRunId?: string) {
    return manager.submit({
      runId,
      parentRunId,
      messageId: `msg_${runId}`,
      sessionId: `session_${runId}`,
      provider: "local",
      model: "fixture",
      conversationMode: "agent",
      permissionMode: "ask",
      open: () => {
        opened(runId);
        return new ReadableStream<ZocUIChunk>({
          start(controller) {
            close.set(runId, () => controller.close());
          },
        });
      },
    });
  }
  return { slots, manager, submit, close, opened };
}

describe("managed child inference slots", () => {
  it("yields the sole local slot, then resumes the same parent stream", async () => {
    const h = harness();
    const parent = h.submit("parent");
    await tick();
    const result = h.manager.withChildSlot("parent", async () => {
      const child = h.submit("child", "parent");
      await tick();
      expect(h.slots.activeRunIds).toEqual(["child"]);
      h.close.get("child")?.();
      await child.driver.settled;
      return "child result";
    });
    expect(await result).toBe("child result");
    expect(h.slots.activeRunIds).toEqual(["parent"]);
    expect(h.opened.mock.calls.filter(([id]) => id === "parent")).toHaveLength(1);
    h.close.get("parent")?.();
    await parent.driver.settled;
  });

  it("waits for every concurrent child and reads the parent through FIFO admission", async () => {
    const h = harness();
    const parent = h.submit("parent");
    await tick();
    let firstReturned = false;
    const first = h.manager
      .withChildSlot("parent", async () => {
        const child = h.submit("child_a", "parent");
        await child.driver.settled;
        return "a";
      })
      .then((value) => {
        firstReturned = true;
        return value;
      });
    const second = h.manager.withChildSlot("parent", async () => {
      const child = h.submit("child_b", "parent");
      await child.driver.settled;
      return "b";
    });
    await tick();
    const outsider = h.submit("outsider");
    h.close.get("child_a")?.();
    await tick();
    expect(firstReturned).toBe(false);
    expect(h.slots.activeRunIds).toEqual(["child_b"]);
    h.close.get("child_b")?.();
    await tick();
    expect(firstReturned).toBe(false);
    expect(h.slots.activeRunIds).toEqual(["outsider"]);
    expect(h.slots.queuedRunIds).toEqual(["parent"]);
    h.close.get("outsider")?.();
    await outsider.driver.settled;
    expect(await Promise.all([first, second])).toEqual(["a", "b"]);
    expect(h.slots.activeRunIds).toEqual(["parent"]);
    h.close.get("parent")?.();
    await parent.driver.settled;
  });

  it("cancels a suspended parent and all descendants without readmitting the parent", async () => {
    const h = harness();
    const parent = h.submit("parent");
    await tick();
    let childDrained!: Promise<void>;
    const childWork = h.manager.withChildSlot("parent", async () => {
      const child = h.submit("child", "parent");
      childDrained = child.driver.inferenceDrained;
      await child.driver.settled;
    });
    const rejected = expect(childWork).rejects.toBeDefined();
    await tick();
    expect(h.manager.cancel("parent")).toBe(true);
    expect(h.manager.record("child")?.abort.signal.aborted).toBe(true);
    expect(h.manager.record("parent")?.abort.signal.aborted).toBe(true);
    await rejected;
    await parent.driver.settled;
    await tick();
    expect(h.slots.activeRunIds).toEqual(["child"]);
    expect(h.slots.queuedRunIds).toEqual([]);
    h.close.get("child")?.();
    h.close.get("parent")?.();
    await Promise.all([childDrained, parent.driver.inferenceDrained]);
    await tick();
    expect(h.slots.activeRunIds).toEqual([]);
    expect(h.slots.queuedRunIds).toEqual([]);
  });

  it("cancels a parent queued for resume without reopening it", async () => {
    const h = harness();
    const parent = h.submit("parent");
    await tick();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const childWork = h.manager.withChildSlot("parent", () => pending);
    const rejected = expect(childWork).rejects.toBeDefined();
    const outsider = h.submit("outsider");
    finish();
    await tick();
    expect(h.slots.queuedRunIds).toEqual(["parent"]);
    h.manager.cancel("parent");
    await rejected;
    await parent.driver.settled;
    expect(h.slots.queuedRunIds).toEqual([]);
    h.close.get("outsider")?.();
    await outsider.driver.settled;
    expect(h.opened.mock.calls.filter(([id]) => id === "parent")).toHaveLength(1);
  });

  it("reacquires capacity after a child fails and preserves its error", async () => {
    const h = harness();
    const parent = h.submit("parent");
    await tick();
    await expect(
      h.manager.withChildSlot("parent", async () => {
        throw new Error("child failed");
      }),
    ).rejects.toThrow("child failed");
    expect(h.slots.activeRunIds).toEqual(["parent"]);
    h.close.get("parent")?.();
    await parent.driver.settled;
  });

  it("fails closed if the resume queue filled while the parent yielded", async () => {
    const h = harness(1, false, 1);
    const parent = h.submit("parent");
    await tick();
    let finish!: () => void;
    const pending = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const work = h.manager.withChildSlot("parent", () => pending);
    const rejected = expect(work).rejects.toThrow("queue is full");
    const active = h.submit("active");
    const queued = h.submit("queued");
    finish();
    await rejected;
    await parent.driver.settled;
    expect(h.manager.record("parent")?.abort.signal.aborted).toBe(true);
    h.close.get("active")?.();
    await active.driver.settled;
    await tick();
    h.close.get("queued")?.();
    await queued.driver.settled;
    expect(h.opened.mock.calls.filter(([id]) => id === "parent")).toHaveLength(1);
  });
});
