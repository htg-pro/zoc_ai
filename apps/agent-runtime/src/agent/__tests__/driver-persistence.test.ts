/** Feature: zoc-agent-chat-rebuild, R15.6, R16.1, R16.3, task 21. */
import { describe, expect, it, vi } from "vitest";

import { RunDriver } from "../run-driver.ts";
import { RunRecord } from "../run-store.ts";
import type { ZocUIChunk, ZocUIMessage } from "../build-agent.ts";
import { ErrorCode, HttpError } from "../../http/errors.ts";

const record = () =>
  new RunRecord({
    runId: "r1",
    sessionId: "s1",
    provider: "local-llamacpp",
    model: "m1",
    conversationMode: "agent",
    permissionMode: "ask",
  });

describe("driver persistence uses the actual framed transcript", () => {
  it("persists synthetic EOF lifecycle and the same authoritative sequence sent over SSE", async () => {
    let saved: readonly ZocUIMessage[] = [];
    const r = record();
    const driver = new RunDriver({
      record: r,
      messageId: "a1",
      open: (binding) => {
        binding.persistOnSettled?.(async (messages) => {
          saved = messages;
        });
        return new ReadableStream<ZocUIChunk>({
          start: (controller) => {
            controller.enqueue({ type: "start", messageId: "a1" });
            controller.enqueue({ type: "text-start", id: "t1" });
            controller.enqueue({ type: "text-delta", id: "t1", delta: "answer" });
            controller.enqueue({ type: "text-end", id: "t1" });
            controller.close();
          },
        });
      },
    });
    driver.announceQueued(1);
    await driver.start();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.metadata).toMatchObject({ lastSeq: r.lastSeq });
    const lifecycle = saved[0]?.parts.find((part) => part.type === "data-zoc-run");
    expect(lifecycle).toMatchObject({
      type: "data-zoc-run",
      data: { state: "completed", seq: r.lastSeq },
    });
    expect(saved[0]?.parts).toContainEqual({ type: "text", text: "answer", state: "done" });
  });

  it("persists forced-cancellation receipts and partial text within the cancel grace", async () => {
    let resolveSaved!: (messages: readonly ZocUIMessage[]) => void;
    const saved = new Promise<readonly ZocUIMessage[]>((resolve) => {
      resolveSaved = resolve;
    });
    let controller!: ReadableStreamDefaultController<ZocUIChunk>;
    const r = record();
    const driver = new RunDriver({
      record: r,
      messageId: "a1",
      graceMs: 5,
      open: (binding) => {
        binding.persistOnSettled?.(async (messages, aborted) => {
          expect(aborted).toBe(true);
          resolveSaved(messages);
        });
        return new ReadableStream<ZocUIChunk>({
          start: (c) => {
            controller = c;
            c.enqueue({ type: "start", messageId: "a1" });
            c.enqueue({
              type: "tool-input-available",
              toolCallId: "c1",
              toolName: "workspace_run_command",
              input: {},
            } as ZocUIChunk);
          },
        });
      },
    });
    const draining = driver.start();
    await new Promise((resolve) => setTimeout(resolve, 1));
    driver.cancel();
    await expect(driver.settled).resolves.toBe("cancelled");
    const messages = await saved;
    expect(messages[0]?.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          type: "data-zoc-run",
          data: expect.objectContaining({ state: "cancelled", seq: r.lastSeq }),
        }),
        expect.objectContaining({ type: "tool-workspace_run_command", state: "output-error" }),
      ]),
    );
    controller.close();
    await draining;
  });

  it("preserves an unavailable workspace envelope when opening fails", async () => {
    const r = record();
    const driver = new RunDriver({
      record: r,
      messageId: "a1",
      open: () => {
        throw HttpError.badGateway(
          ErrorCode.WORKSPACE_UNAVAILABLE,
          "The workspace service is unavailable.",
        );
      },
    });
    await driver.start();
    const replay = r.replayFrom(0);
    expect(replay.ok && replay.chunks.at(-1)?.chunk).toMatchObject({
      type: "data-zoc-run",
      data: { state: "failed", code: ErrorCode.WORKSPACE_UNAVAILABLE },
    });
  });

  it("retains partial text and completed effect receipts when the provider stream fails", async () => {
    let controller!: ReadableStreamDefaultController<ZocUIChunk>;
    const saved: ZocUIMessage[][] = [];
    const r = record();
    const driver = new RunDriver({
      record: r,
      messageId: "a1",
      open: (binding) => {
        binding.persistOnSettled?.(async (messages) => {
          saved.push([...messages]);
        });
        return new ReadableStream<ZocUIChunk>({
          start: (c) => {
            controller = c;
          },
        });
      },
    });
    const running = driver.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.enqueue({ type: "start", messageId: "a1" });
    controller.enqueue({ type: "text-start", id: "t1" });
    controller.enqueue({ type: "text-delta", id: "t1", delta: "The file was updated." });
    controller.enqueue({
      type: "tool-input-available",
      toolCallId: "c1",
      toolName: "workspace_write",
      input: { path: "x" },
    } as ZocUIChunk);
    controller.enqueue({
      type: "tool-output-available",
      toolCallId: "c1",
      output: { ok: true },
    } as ZocUIChunk);
    await vi.waitFor(() => expect(driver.snapshot()?.message.parts).toHaveLength(2));
    controller.error(new Error("provider ended mid-answer"));
    await running;
    await driver.persistenceSettled();
    expect(await driver.settled).toBe("failed");
    expect(saved[0]?.[0]?.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ type: "text", text: "The file was updated." }),
        expect.objectContaining({
          type: "tool-workspace_write",
          state: "output-available",
          output: { ok: true },
        }),
        expect.objectContaining({
          type: "data-zoc-run",
          data: expect.objectContaining({ state: "failed" }),
        }),
      ]),
    );
    expect(saved[0]?.[0]?.metadata?.lastSeq).toBe(r.lastSeq);
  });

  it("reports transcript assembly failure instead of claiming the partial was saved", async () => {
    let controller!: ReadableStreamDefaultController<ZocUIChunk>;
    const checkpoint = vi.fn(async () => {});
    const onInternalError = vi.fn();
    const driver = new RunDriver({
      record: record(),
      messageId: "a1",
      graceMs: 1,
      onInternalError,
      open: (binding) => {
        binding.persistOnCheckpoint?.(checkpoint);
        binding.persistOnSettled?.(async () => {});
        return new ReadableStream<ZocUIChunk>({
          start: (c) => {
            controller = c;
          },
        });
      },
    });
    const running = driver.start();
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.enqueue({ type: "start", messageId: "a1" });
    controller.enqueue({ type: "text-start", id: "t1" });
    controller.enqueue({ type: "text-delta", id: "t1", delta: "A durable partial" });
    await driver.checkpointNow();
    controller.enqueue({
      type: "tool-output-available",
      toolCallId: "missing-input",
      output: { ok: true },
    } as ZocUIChunk);
    await vi.waitFor(() => expect(driver.record.abort.signal.aborted).toBe(true));
    controller.close();
    await running;
    await expect(driver.persistenceSettled()).rejects.toThrow("No tool invocation");
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(onInternalError).toHaveBeenCalledOnce();
  });

  it("sequences and deduplicates queued steering and refuses new instructions after settlement", async () => {
    const r = record();
    const driver = new RunDriver({
      record: r,
      messageId: "a1",
      open: () => new ReadableStream({ start: (controller) => controller.close() }),
    });
    expect(driver.steer({ steeringId: "st1", text: "check" })).toEqual({
      steeringId: "st1",
      status: "queued",
    });
    expect(driver.steer({ steeringId: "st1", text: "check" }).status).toBe("queued");
    expect(r.lastSeq).toBe(1);
    expect(() => driver.steer({ steeringId: "st1", text: "changed" })).toThrow();
    await driver.start();
    expect(() => driver.steer({ steeringId: "st2", text: "another" })).toThrow();
  });
});
