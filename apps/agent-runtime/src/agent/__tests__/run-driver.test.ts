/**
 * The Run driver — zoc-agent-chat-rebuild R7.7, R16.1, 9.7.
 *
 * Feature: zoc-agent-chat-rebuild, task 9.7 (R7.7, R16.1).
 *
 * The tests that matter here are the cancellation ones, and they run on **real
 * timers on purpose**. R16.1's promise is a wall-clock one — "cancel takes effect
 * within 2 seconds" — and a fake clock would assert that the code advances a
 * counter, which is a different claim and the one that stays true after the grace
 * is accidentally moved behind an `await`.
 *
 * The chunk stream is a fixture rather than `streamRun`: what the driver owns is
 * everything that happens *around* the model's chunks — the `seq` space, the grace,
 * and the abandonment set — so the model is exactly the part worth replacing.
 */

import { describe, expect, it, vi } from "vitest";
import type { RunLifecyclePart } from "@zoc-studio/shared-types";

import type { ZocUIChunk, ZocUIMessage } from "../build-agent.ts";
import { CANCEL_GRACE_MS, RunDriver, RunManager } from "../run-driver.ts";
import { RunRecord, RunStore, SlotManager } from "../run-store.ts";
import { isZocDataChunk } from "../writer.ts";

/** A chunk stream under the test's control: `push`, `close`, and nothing else. */
function controllable(): {
  stream: ReadableStream<ZocUIChunk>;
  push: (chunk: ZocUIChunk) => void;
  close: () => void;
  fail: (error: unknown) => void;
} {
  let controller: ReadableStreamDefaultController<ZocUIChunk>;
  const stream = new ReadableStream<ZocUIChunk>({
    start(c) {
      controller = c;
    },
  });
  return {
    stream,
    push: (chunk) => controller.enqueue(chunk),
    close: () => controller.close(),
    fail: (error) => controller.error(error),
  };
}

function record(runId = "run_1"): RunRecord {
  return new RunRecord({
    runId,
    sessionId: "s1",
    provider: "openai",
    model: "gpt-4o",
    conversationMode: "agent",
    permissionMode: "ask",
  });
}

/**
 * A tool-input chunk. Cast because the fixture names a tool the `ZocUIMessage`
 * tool set has no member for, which is the point — the driver's abandonment logic
 * reads `type` and `toolCallId` and nothing else.
 */
function toolInput(toolCallId: string): ZocUIChunk {
  return {
    type: "tool-input-available",
    toolCallId,
    toolName: "workspace_run_command",
    input: { command: "sleep 5" },
  } as unknown as ZocUIChunk;
}

function toolOutput(toolCallId: string): ZocUIChunk {
  return { type: "tool-output-available", toolCallId, output: "done" } as unknown as ZocUIChunk;
}

function lifecycle(state: RunLifecyclePart["state"]): ZocUIChunk {
  return {
    type: "data-zoc-run",
    id: "run_1",
    data: {
      type: "run-lifecycle",
      seq: 0,
      runId: "run_1",
      messageId: "msg_1",
      ts: new Date().toISOString(),
      agentName: null,
      state,
    },
  } as unknown as ZocUIChunk;
}

/** Every chunk the record buffered, in `seq` order. */
function framed(driver: RunDriver): ReadonlyArray<{ type: string; seq: number }> {
  return driver.record.ring
    .snapshot()
    .map((entry) => ({ type: (entry.chunk as { type: string }).type, seq: entry.seq }));
}

function lifecycleParts(driver: RunDriver): RunLifecyclePart[] {
  return driver.record.ring
    .snapshot()
    .filter((entry) => (entry.chunk as { type: string }).type === "data-zoc-run")
    .map((entry) => (entry.chunk as { data: RunLifecyclePart }).data);
}

/** Yield to the microtask queue so the driver's read loop can advance. */
const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

describe("RunDriver: structured recovery checkpoints", () => {
  it("keeps earlier replay payloads immutable while the SDK reconciles lifecycle parts", async () => {
    const source = controllable();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      open: (binding) => {
        binding.persistOnSettled?.(async () => {});
        return source.stream;
      },
    });
    const running = driver.start();
    await settle();
    source.push({ type: "start", messageId: "msg_1" });
    source.push(lifecycle("running"));
    await vi.waitFor(() => expect(driver.snapshot()).not.toBeNull());
    source.push(lifecycle("completed"));
    source.close();
    await running;
    expect(lifecycleParts(driver).map((part) => part.state)).toEqual(["running", "completed"]);
    for (const entry of driver.record.ring.snapshot())
      if (isZocDataChunk(entry.chunk)) expect(entry.chunk.data.seq).toBe(entry.seq);
  });

  it("publishes successful completion only after the final transcript commit", async () => {
    const source = controllable();
    let commit!: () => void;
    const pending = new Promise<void>((resolve) => {
      commit = resolve;
    });
    const finish = vi.fn(async (_messages: readonly ZocUIMessage[]) => pending);
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      open: (binding) => {
        binding.persistOnSettled?.(finish);
        return source.stream;
      },
    });
    const running = driver.start();
    await settle();
    source.push({ type: "start", messageId: "msg_1" });
    source.push(toolInput("call_1"));
    source.push(toolOutput("call_1"));
    source.push(lifecycle("completed"));
    source.close();
    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
    expect(lifecycleParts(driver).some((part) => part.state === "completed")).toBe(false);
    expect(driver.record.phase).toBe("running");
    expect(driver.isSettled).toBe(false);
    // The private final candidate cannot advertise a cursor newer than the public replay ring.
    expect(driver.snapshot()).toBeNull();
    expect(driver.cancel()).toBe(false);
    expect(() => driver.steer({ steeringId: "too-late", text: "change the result" })).toThrow(
      "stopped accepting",
    );
    commit();
    await running;
    expect(await driver.settled).toBe("completed");
    await expect(driver.persistenceSettled()).resolves.toBeUndefined();
    const saved = finish.mock.calls[0]![0];
    expect(saved[0]?.metadata?.lastSeq).toBe(driver.record.lastSeq);
    expect(lifecycleParts(driver).at(-1)?.state).toBe("completed");
  });

  it.each([false, true])(
    "keeps an accepted cancellation terminal while its final save is pending (failure=%s)",
    async (failSave) => {
      const source = controllable();
      let releaseSave!: () => void;
      let rejectSave!: (error: Error) => void;
      const pending = new Promise<void>((resolve, reject) => {
        releaseSave = resolve;
        rejectSave = reject;
      });
      const error = new Error("cancelled transcript save failed");
      const finish = vi.fn(async () => pending);
      const driver = new RunDriver({
        record: record(),
        messageId: "msg_1",
        graceMs: 5,
        open: (binding) => {
          binding.persistOnSettled?.(finish);
          return source.stream;
        },
      });
      const running = driver.start();
      await settle();
      source.push({ type: "start", messageId: "msg_1" });
      source.push(toolInput("call_1"));
      source.push(toolOutput("call_1"));
      expect(driver.cancel()).toBe(true);
      // An uncooperative provider can still produce success after accepting abort.
      source.push(lifecycle("completed"));
      source.close();
      try {
        await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
        await expect(driver.settled).resolves.toBe("cancelled");
        expect(driver.record.phase).toBe("cancelled");
        expect(lifecycleParts(driver).some((part) => part.state === "completed")).toBe(false);
      } finally {
        if (failSave) rejectSave(error);
        else releaseSave();
        await running;
      }
      if (failSave) await expect(driver.persistenceSettled()).rejects.toBe(error);
      else await expect(driver.persistenceSettled()).resolves.toBeUndefined();
      expect(await driver.settled).toBe("cancelled");
      expect(lifecycleParts(driver).at(-1)?.state).toBe("cancelled");
    },
  );

  it("reports a failed final commit without publishing successful completion", async () => {
    const source = controllable();
    const error = new Error("final transcript storage unavailable");
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      open: (binding) => {
        binding.persistOnSettled?.(async () => {
          throw error;
        });
        return source.stream;
      },
    });
    const running = driver.start();
    await settle();
    source.push({ type: "start", messageId: "msg_1" });
    source.push(toolInput("call_1"));
    source.push(toolOutput("call_1"));
    source.push(lifecycle("completed"));
    source.close();
    await running;
    expect(await driver.settled).toBe("failed");
    expect(driver.record.phase).toBe("failed");
    await expect(driver.persistenceSettled()).rejects.toBe(error);
    expect(lifecycleParts(driver).some((part) => part.state === "completed")).toBe(false);
    expect(lifecycleParts(driver).at(-1)).toMatchObject({
      state: "failed",
      code: "transcript_save_failed",
    });
    const chunks = driver.record.ring.snapshot();
    expect(
      chunks.some(
        (entry) =>
          (entry.chunk as { data?: { code?: string } }).data?.code === "transcript_save_failed",
      ),
    ).toBe(true);
    expect(chunks.some((entry) => entry.chunk.type === "tool-output-available")).toBe(true);
    expect(chunks.map((entry) => entry.seq)).toEqual(chunks.map((_, index) => index + 1));
  });

  it("also refuses implicit success when its final transcript commit fails", async () => {
    const source = controllable();
    const error = new Error("final transcript storage unavailable");
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      open: (binding) => {
        binding.persistOnSettled?.(async () => {
          throw error;
        });
        return source.stream;
      },
    });
    const running = driver.start();
    await settle();
    source.push({ type: "start", messageId: "msg_1" });
    source.close();
    await running;
    expect(await driver.settled).toBe("failed");
    await expect(driver.persistenceSettled()).rejects.toBe(error);
    expect(lifecycleParts(driver)).toMatchObject([
      { state: "failed", code: "transcript_save_failed" },
    ]);
  });

  it("snapshots structured tool receipts with an exact cursor and persists partial output", async () => {
    const source = controllable();
    const checkpoint = vi.fn(async () => {});
    const finish = vi.fn(async () => {});
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      open: (binding) => {
        binding.persistOnCheckpoint?.(checkpoint);
        binding.persistOnSettled?.(finish);
        return source.stream;
      },
    });
    const running = driver.start();
    await settle();
    source.push({ type: "start", messageId: "msg_1" });
    source.push({ type: "text-start", id: "text" });
    source.push({ type: "text-delta", id: "text", delta: "Partial answer" });
    source.push(toolInput("call_1"));
    source.push(toolOutput("call_1"));
    await settle();
    await driver.checkpointNow();
    const snapshot = driver.snapshot()!;
    expect(snapshot.lastSeq).toBe(driver.lastSeq);
    expect(snapshot.message.parts).toMatchObject([
      { type: "text", text: "Partial answer" },
      {
        type: "tool-workspace_run_command",
        state: "output-available",
        toolCallId: "call_1",
        output: "done",
      },
    ]);
    expect(checkpoint).toHaveBeenCalledWith([snapshot.message], false, snapshot.lastSeq);
    snapshot.message.parts.splice(0);
    expect(driver.snapshot()!.message.parts).toHaveLength(2);
    expect(finish).not.toHaveBeenCalled();
    source.push(lifecycle("completed"));
    source.close();
    await running;
    await vi.waitFor(() => expect(finish).toHaveBeenCalledOnce());
  });

  it("stops before more effects when a checkpoint cannot be persisted", async () => {
    const source = controllable();
    const error = new Error("storage disconnected");
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      graceMs: 1,
      open: (binding) => {
        binding.persistOnCheckpoint?.(async () => {
          throw error;
        });
        binding.persistOnSettled?.(async () => {});
        return source.stream;
      },
    });
    const running = driver.start();
    await settle();
    source.push({ type: "start", messageId: "msg_1" });
    source.push(toolInput("call_1"));
    await settle();
    await expect(driver.checkpointNow()).rejects.toThrow("storage disconnected");
    expect(await driver.settled).toBe("cancelled");
    expect(
      driver.record.ring
        .snapshot()
        .some(
          (entry) =>
            (entry.chunk as { data?: { code?: string } }).data?.code === "transcript_save_failed",
        ),
    ).toBe(true);
    source.close();
    await running;
  });

  it("keeps a checkpoint failure terminal even when the final partial save succeeds", async () => {
    const source = controllable();
    const error = new Error("checkpoint disk failure");
    const checkpoint = vi.fn().mockRejectedValueOnce(error).mockResolvedValue(undefined);
    const finish = vi.fn(async () => {});
    const onInternalError = vi.fn();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      graceMs: 1,
      onInternalError,
      open: (binding) => {
        binding.persistOnCheckpoint?.(checkpoint);
        binding.persistOnSettled?.(finish);
        return source.stream;
      },
    });
    const running = driver.start();
    await settle();
    source.push({ type: "start", messageId: "msg_1" });
    source.push(toolInput("call_1"));
    await expect(driver.checkpointNow()).rejects.toBe(error);
    await expect(driver.checkpointNow()).rejects.toBe(error);
    await driver.settled;
    source.close();
    await running;
    await expect(driver.checkpointNow()).rejects.toBe(error);
    await expect(driver.persistenceSettled()).rejects.toBe(error);
    expect(checkpoint).toHaveBeenCalledOnce();
    expect(finish).toHaveBeenCalledOnce();
    expect(onInternalError).toHaveBeenCalledOnce();
    expect(onInternalError).toHaveBeenCalledWith(error);
  });

  it("never retries a queued save after an earlier checkpoint fails", async () => {
    const source = controllable();
    const error = new Error("first checkpoint failed");
    let rejectSave!: (error: unknown) => void;
    const checkpoint = vi.fn(
      () =>
        new Promise<void>((_resolve, reject) => {
          rejectSave = reject;
        }),
    );
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      graceMs: 1,
      open: (binding) => {
        binding.persistOnCheckpoint?.(checkpoint);
        binding.persistOnSettled?.(async () => {});
        return source.stream;
      },
    });
    const running = driver.start();
    await settle();
    source.push({ type: "start", messageId: "msg_1" });
    source.push({ type: "text-start", id: "text" });
    source.push({ type: "text-delta", id: "text", delta: "first" });
    const first = expect(driver.checkpointNow()).rejects.toBe(error);
    await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());
    source.push({ type: "text-delta", id: "text", delta: " later" });
    const second = expect(driver.checkpointNow()).rejects.toBe(error);
    await settle();
    rejectSave(error);
    await Promise.all([first, second]);
    source.close();
    await running;
    expect(checkpoint).toHaveBeenCalledOnce();
    await expect(driver.persistenceSettled()).rejects.toBe(error);
  });

  it("refuses further work when cancellation arrives during a successful save", async () => {
    const source = controllable();
    let resolveSave!: () => void;
    const checkpoint = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveSave = resolve;
        }),
    );
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      graceMs: 1,
      open: (binding) => {
        binding.persistOnCheckpoint?.(checkpoint);
        binding.persistOnSettled?.(async () => {});
        return source.stream;
      },
    });
    const running = driver.start();
    await settle();
    source.push({ type: "start", messageId: "msg_1" });
    source.push(toolInput("call_1"));
    const saving = expect(driver.checkpointNow()).rejects.toMatchObject({ name: "AbortError" });
    await vi.waitFor(() => expect(checkpoint).toHaveBeenCalledOnce());
    driver.cancel();
    resolveSave();
    await saving;
    source.close();
    await running;
    await expect(driver.persistenceSettled()).resolves.toBeUndefined();
  });

  it("stops when a structured checkpoint cannot be assembled", async () => {
    const source = controllable();
    const checkpoint = vi.fn(async () => {});
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      graceMs: 1,
      open: (binding) => {
        binding.persistOnCheckpoint?.(checkpoint);
        binding.persistOnSettled?.(async () => {});
        return source.stream;
      },
    });
    const running = driver.start();
    await settle();
    await expect(driver.checkpointNow()).rejects.toThrow("not available");
    expect(driver.record.abort.signal.aborted).toBe(true);
    expect(checkpoint).not.toHaveBeenCalled();
    source.close();
    await running;
    await expect(driver.persistenceSettled()).rejects.toThrow("not available");
  });

  it("does not authorize work without registered durable persistence", async () => {
    const source = controllable();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      graceMs: 1,
      open: () => source.stream,
    });
    const running = driver.start();
    await settle();
    await expect(driver.checkpointNow()).rejects.toThrow("not registered");
    expect(driver.record.abort.signal.aborted).toBe(true);
    source.close();
    await running;
  });
});

describe("RunDriver: the seq space", () => {
  it("numbers every chunk from 1, with no gaps, in emission order (R7.7)", async () => {
    const source = controllable();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      open: () => source.stream,
    });

    const running = driver.start();
    await settle();
    source.push(toolInput("call_1"));
    source.push(toolOutput("call_1"));
    source.push(lifecycle("completed"));
    source.close();
    await running;

    expect(framed(driver).map((entry) => entry.seq)).toEqual([1, 2, 3]);
    expect(framed(driver).map((entry) => entry.type)).toEqual([
      "tool-input-available",
      "tool-output-available",
      "data-zoc-run",
    ]);
    expect(await driver.settled).toBe("completed");
    expect(driver.record.phase).toBe("completed");
  });

  it("settles a stream that ends without a terminal lifecycle", async () => {
    // A provider stream that just stops is not a Run without an ending; the record
    // still has to reach a terminal phase or its Slot is never released.
    const source = controllable();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      open: () => source.stream,
    });

    const running = driver.start();
    await settle();
    source.close();
    await running;

    expect(await driver.settled).toBe("completed");
    expect(lifecycleParts(driver).at(-1)?.state).toBe("completed");
  });

  it("fails a broken response stream instead of reporting successful completion", async () => {
    const source = controllable();
    const onInternalError = vi.fn();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      open: () => source.stream,
      onInternalError,
    });
    const running = driver.start();
    await settle();
    source.fail(new Error("the response socket disappeared"));
    await running;

    expect(await driver.settled).toBe("failed");
    expect(lifecycleParts(driver).at(-1)?.state).toBe("failed");
    expect(onInternalError).toHaveBeenCalledOnce();
    expect(source.stream.locked).toBe(false);
  });

  it("fails a native SDK error chunk even when the stream closes normally", async () => {
    const source = controllable();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      open: () => source.stream,
    });
    const running = driver.start();
    source.push({ type: "error", errorText: "The request failed." });
    source.close();
    await running;

    expect(await driver.settled).toBe("failed");
    expect(lifecycleParts(driver).at(-1)?.state).toBe("failed");
  });

  it("reports a Run whose stream could never be opened, rather than hanging", async () => {
    const onInternalError = vi.fn();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      open: () => {
        throw new Error("the provider could not be reached");
      },
      onInternalError,
    });

    await driver.start();

    expect(await driver.settled).toBe("failed");
    expect(onInternalError).toHaveBeenCalledOnce();
    const [part] = lifecycleParts(driver);
    expect(part?.state).toBe("failed");
    // R9.8: the thrown message is not the user's sentence.
    expect(part?.message).not.toContain("provider could not be reached");
  });
});

describe("RunDriver: cancellation (R16.1)", () => {
  it("keeps cancellation as the outcome when opening the stream aborts", async () => {
    let rejectOpen!: (error: unknown) => void;
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      graceMs: 100,
      open: () =>
        new Promise((_resolve, reject) => {
          rejectOpen = reject;
        }),
    });
    const running = driver.start();
    driver.cancel();
    rejectOpen(new DOMException("Aborted", "AbortError"));
    await running;

    expect(await driver.settled).toBe("cancelled");
    expect(lifecycleParts(driver).map((part) => part.state)).toEqual(["cancelled"]);
  });

  it("aborts the signal the Run was dispatched with", async () => {
    const source = controllable();
    const seen: AbortSignal[] = [];
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      graceMs: 20,
      open: (binding) => {
        seen.push(binding.signal);
        return source.stream;
      },
    });

    void driver.start();
    await settle();
    expect(seen[0]?.aborted).toBe(false);

    driver.cancel();
    // Aborted synchronously with the request, not after the grace: a tool that does
    // honour its signal must get the whole grace to unwind, not what is left of it.
    expect(seen[0]?.aborted).toBe(true);
    await driver.settled;
  });

  /**
   * 9.7's guard, stated as the task states it.
   *
   * The tool never settles and never observes its signal — `sleep 5` in a shell is
   * exactly that — so the only thing that can end the Run is the grace. The
   * assertion is on the part's own `ts`, not on the test's stopwatch, because the
   * `ts` is what the transcript will claim and therefore what a user reads.
   */
  it("cancels a Run whose tool sleeps 5 s within 2000 ms of the request", async () => {
    const source = controllable();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      open: () => source.stream,
    });

    void driver.start();
    await settle();
    source.push(toolInput("call_1"));
    await settle();

    const requestedAtMs = Date.now();
    driver.cancel();
    const state = await driver.settled;
    const elapsedMs = Date.now() - requestedAtMs;

    expect(state).toBe("cancelled");
    expect(elapsedMs).toBeLessThan(2000);
    expect(elapsedMs).toBeGreaterThanOrEqual(CANCEL_GRACE_MS - 50);

    const cancelled = lifecycleParts(driver).find((part) => part.state === "cancelled");
    expect(cancelled).toBeDefined();
    const stampedAtMs = Date.parse(cancelled?.ts ?? "");
    expect(stampedAtMs - requestedAtMs).toBeGreaterThanOrEqual(0);
    expect(stampedAtMs - requestedAtMs).toBeLessThan(2000);
  }, 6000);

  it("abandons the unsettled tool with code cancelled, before the lifecycle", async () => {
    const source = controllable();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      graceMs: 20,
      open: () => source.stream,
    });

    void driver.start();
    await settle();
    source.push(toolInput("call_1"));
    source.push(toolInput("call_2"));
    source.push(toolOutput("call_2"));
    await settle();

    driver.cancel();
    await driver.settled;

    const types = framed(driver).map((entry) => entry.type);
    // Only `call_1` is abandoned: `call_2` settled, and reporting it as abandoned
    // would claim a step failed that had already succeeded.
    const abandoned = driver.record.ring
      .snapshot()
      .map(
        (entry) => entry.chunk as { type: string; toolCallId?: string; providerMetadata?: unknown },
      )
      .filter((chunk) => chunk.type === "tool-output-error");
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]?.toolCallId).toBe("call_1");
    expect(abandoned[0]?.providerMetadata).toEqual({
      zoc: { code: "cancelled", retryable: false, details: null },
    });

    // Order is the invariant: `SeqFraming` shuts on the terminal lifecycle, so an
    // abandonment written after it would be dropped and the transcript would end
    // with a tool still spinning.
    expect(types.indexOf("tool-output-error")).toBeLessThan(types.lastIndexOf("data-zoc-run"));
  });

  it("lets a tool that honours its signal finish inside the grace", async () => {
    const source = controllable();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      graceMs: 200,
      open: () => source.stream,
    });

    void driver.start();
    await settle();
    source.push(toolInput("call_1"));
    await settle();

    driver.cancel();
    // The tool unwinds and `streamRun` writes its own cancelled lifecycle.
    source.push(toolOutput("call_1"));
    source.push(lifecycle("cancelled"));
    source.close();

    expect(await driver.settled).toBe("cancelled");
    const errors = framed(driver).filter((entry) => entry.type === "tool-output-error");
    expect(errors).toEqual([]);
    // One cancelled row, not two: the forced close saw the framing already shut.
    expect(lifecycleParts(driver).filter((part) => part.state === "cancelled")).toHaveLength(1);
  });

  it("keeps draining an abandoned stream, so the partial answer still persists", async () => {
    // R15.6 persists through `onFinish`, which never runs if the reader is torn
    // down — so the chunks after a forced close are dropped by the framing rather
    // than by cancelling the stream.
    const source = controllable();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      graceMs: 20,
      open: () => source.stream,
    });

    const running = driver.start();
    await settle();
    source.push(toolInput("call_1"));
    await settle();
    driver.cancel();
    await driver.settled;

    const seqAfterCancel = driver.lastSeq;
    source.push(toolOutput("call_1"));
    source.close();
    await running;

    expect(driver.droppedAfterClose).toBe(1);
    expect(driver.lastSeq).toBe(seqAfterCancel);
  });

  it("is idempotent, and answers false once the Run has settled", async () => {
    const source = controllable();
    const driver = new RunDriver({
      record: record(),
      messageId: "msg_1",
      graceMs: 20,
      open: () => source.stream,
    });

    void driver.start();
    await settle();
    expect(driver.cancel()).toBe(true);
    expect(driver.cancel()).toBe(true);
    await driver.settled;
    expect(driver.cancel()).toBe(false);
    expect(lifecycleParts(driver).filter((part) => part.state === "cancelled")).toHaveLength(1);
  });
});

describe("RunManager: admission and the queue drain (R25.1, R25.2)", () => {
  it("releases drivers when the corresponding finished records are pruned", async () => {
    const store = new RunStore({ maxRetained: 2 });
    const instance = new RunManager({
      store,
      slots: new SlotManager({ capacity: 1, isLocal: () => false }),
    });
    for (const runId of ["old", "recent", "current"]) {
      const { driver } = instance.submit({
        runId,
        messageId: `msg_${runId}`,
        sessionId: "s1",
        provider: "openai",
        model: "gpt-4o",
        conversationMode: "agent",
        permissionMode: "ask",
        open: () => new ReadableStream({ start: (controller) => controller.close() }),
      });
      await driver.settled;
    }

    expect(instance.record("old")).toBeNull();
    expect(instance.driver("old")).toBeNull();
    expect(instance.driver("recent")).not.toBeNull();
  });

  function manager(capacity: number): {
    manager: RunManager;
    sources: Map<string, ReturnType<typeof controllable>>;
    submit: (runId: string) => ReturnType<RunManager["submit"]>;
  } {
    const store = new RunStore();
    const slots = new SlotManager({ capacity, isLocal: () => false });
    const instance = new RunManager({ store, slots, graceMs: 20 });
    const sources = new Map<string, ReturnType<typeof controllable>>();

    return {
      manager: instance,
      sources,
      submit: (runId) =>
        instance.submit({
          runId,
          messageId: `msg_${runId}`,
          sessionId: `session_${runId}`,
          provider: "openai",
          model: "gpt-4o",
          conversationMode: "agent",
          permissionMode: "ask",
          open: () => {
            const source = controllable();
            sources.set(runId, source);
            return source.stream;
          },
        }),
    };
  }

  it("starts a Run that fits and queues one that does not, with a position", async () => {
    const harness = manager(1);

    const first = harness.submit("run_a");
    const second = harness.submit("run_b");
    await settle();

    expect(first.queuePosition).toBeNull();
    expect(second.queuePosition).toBe(1);
    // The queued Run dispatched nothing: its `open` was never called, which is what
    // keeps a Run fourth in line from reading history or paying for a prompt.
    expect(harness.sources.has("run_a")).toBe(true);
    expect(harness.sources.has("run_b")).toBe(false);
  });

  it("reports the queued Run's position as a part, so it can change", async () => {
    const harness = manager(1);
    harness.submit("run_a");
    const second = harness.submit("run_b");
    harness.submit("run_c");
    await settle();

    expect(lifecycleParts(second.driver).map((part) => part.queuePosition)).toEqual([1]);

    // `run_a` finishes; `run_b` starts and `run_c` moves up. Without the
    // re-announcement, `run_c` would still be showing `2` forever.
    const third = harness.manager.driver("run_c");
    harness.sources.get("run_a")?.close();
    await harness.manager.driver("run_a")?.settled;
    await settle();

    expect(harness.sources.has("run_b")).toBe(true);
    expect(third).not.toBeNull();
    expect(lifecycleParts(third as RunDriver).map((part) => part.queuePosition)).toEqual([2, 1]);
  });

  it("cancels a queued Run without waiting out a grace it cannot use", async () => {
    const harness = manager(1);
    harness.submit("run_a");
    const second = harness.submit("run_b");
    await settle();

    const before = Date.now();
    expect(harness.manager.cancel("run_b")).toBe(true);
    expect(await second.driver.settled).toBe("cancelled");
    expect(Date.now() - before).toBeLessThan(20);
    // And it never dispatches, even though a Slot frees afterwards.
    harness.sources.get("run_a")?.close();
    await harness.manager.driver("run_a")?.settled;
    await settle();
    expect(harness.sources.has("run_b")).toBe(false);
  });

  it("answers hasActiveRun for the Session with a Run in flight", async () => {
    const harness = manager(2);
    harness.submit("run_a");
    await settle();

    expect(harness.manager.hasActiveRun("session_run_a")).toBe(true);
    expect(harness.manager.hasActiveRun("session_elsewhere")).toBe(false);

    harness.sources.get("run_a")?.close();
    await harness.manager.driver("run_a")?.settled;
    expect(harness.manager.hasActiveRun("session_run_a")).toBe(false);
  });
});

/**
 * Isolation rides the Slot budget — ui-rebuild UR9.1, UR9.5, UR9.6, task 11.5.
 *
 * Feature: zoc-agent-chat-rebuild, task 11.5 (UR9.1, UR9.5, UR9.6).
 *
 * What these pin is a *moment*, because that is all UR9.5 is: the worktree is created
 * between the Slot being granted and the stream being opened. Every other placement is
 * wrong in a way no type catches — at submit time it is a second concurrency limit with
 * its own bookkeeping, and after `open` it is a Run whose first tool call already wrote to
 * the shared checkout.
 */
describe("RunManager: isolation happens at admission (UR9.5)", () => {
  function isolatingManager(capacity: number): {
    manager: RunManager;
    sources: Map<string, ReturnType<typeof controllable>>;
    isolatedIds: string[];
    resolveIsolation: () => void;
    submit: (runId: string, isolated?: boolean) => ReturnType<RunManager["submit"]>;
  } {
    const store = new RunStore();
    const slots = new SlotManager({ capacity, isLocal: () => false });
    const sources = new Map<string, ReturnType<typeof controllable>>();
    const isolatedIds: string[] = [];
    // Held open so a test can look at the window between "Slot granted" and "stream
    // opened" — the window the whole requirement lives in.
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });

    const instance = new RunManager({
      store,
      slots,
      graceMs: 20,
      isolate: async (runId) => {
        isolatedIds.push(runId);
        await gate;
        return { isolated: true };
      },
    });

    return {
      manager: instance,
      sources,
      isolatedIds,
      resolveIsolation: () => {
        release();
      },
      submit: (runId, isolated = true) =>
        instance.submit({
          runId,
          messageId: `msg_${runId}`,
          sessionId: `session_${runId}`,
          provider: "openai",
          model: "gpt-4o",
          conversationMode: "agent",
          permissionMode: "ask",
          isolated,
          open: () => {
            const source = controllable();
            sources.set(runId, source);
            return source.stream;
          },
        }),
    };
  }

  it("isolates only the Runs that hold a Slot, and the queued one when it is promoted", async () => {
    const harness = isolatingManager(1);
    harness.submit("run_a");
    harness.submit("run_b");
    await settle();

    // `run_b` is queued, so it has no worktree: isolation added no second admission
    // gate, it inherited this one.
    expect(harness.isolatedIds).toEqual(["run_a"]);

    harness.resolveIsolation();
    await settle();
    expect(harness.sources.has("run_a")).toBe(true);

    harness.sources.get("run_a")?.close();
    await harness.manager.driver("run_a")?.settled;
    await settle();

    // The promotion path isolates too. Miss it and a queued isolated Run runs in the
    // shared checkout — the exact collision UR9.2 exists to prevent, on the one path
    // that is easy to forget because it is not the one the submit route takes.
    expect(harness.isolatedIds).toEqual(["run_a", "run_b"]);
    expect(harness.sources.has("run_b")).toBe(true);
  });

  it("opens no stream until the worktree exists", async () => {
    const harness = isolatingManager(2);
    harness.submit("run_a");
    await settle();
    await settle();

    // Isolation was asked for and has not answered; `open` has not been called, so
    // there is no tool call that could have written to the shared checkout yet.
    expect(harness.isolatedIds).toEqual(["run_a"]);
    expect(harness.sources.has("run_a")).toBe(false);

    harness.resolveIsolation();
    await settle();
    expect(harness.sources.has("run_a")).toBe(true);
  });

  it("does not dispatch a Run cancelled while its worktree is being prepared", async () => {
    const harness = isolatingManager(1);
    const { driver } = harness.submit("run_cancelled");
    await settle();
    harness.manager.cancel("run_cancelled");
    // Resolve during the cancellation grace, before the timer could close it.
    harness.resolveIsolation();
    await driver.settled;
    await settle();

    expect(harness.sources.has("run_cancelled")).toBe(false);
    expect(driver.record.phase).toBe("cancelled");
    expect(lifecycleParts(driver).at(-1)?.state).toBe("cancelled");
  });

  it("leaves a Run that asked for nothing exactly as it was", async () => {
    const harness = isolatingManager(2);
    harness.submit("run_plain", false);
    await settle();

    // No isolation call at all, and the stream opened without waiting on the gate:
    // UR9.6's untouched default is that a Run nobody isolated pays nothing for the
    // feature — not one round trip.
    expect(harness.isolatedIds).toEqual([]);
    expect(harness.sources.has("run_plain")).toBe(true);
  });

  it("streams anyway when isolation is refused, and says why (UR9.6)", async () => {
    const store = new RunStore();
    const slots = new SlotManager({ capacity: 1, isLocal: () => false });
    const sources = new Map<string, ReturnType<typeof controllable>>();
    const instance = new RunManager({
      store,
      slots,
      graceMs: 20,
      isolate: async () => ({
        isolated: false,
        reason: "This workspace is not a git repository, so this Run shares the checkout.",
      }),
    });

    const admitted = instance.submit({
      runId: "run_degraded",
      messageId: "msg_1",
      sessionId: "s1",
      provider: "openai",
      model: "gpt-4o",
      conversationMode: "agent",
      permissionMode: "ask",
      isolated: true,
      open: () => {
        const source = controllable();
        sources.set("run_degraded", source);
        return source.stream;
      },
    });
    await settle();

    expect(sources.has("run_degraded")).toBe(true);
    const errors = admitted.driver.record.ring
      .snapshot()
      .filter((entry) => (entry.chunk as { type: string }).type === "data-zoc-error")
      .map((entry) => (entry.chunk as { data: { code: string; message: string } }).data);
    expect(errors).toHaveLength(1);
    expect(errors[0]?.code).toBe("isolation_unavailable");
    expect(errors[0]?.message).toContain("not a git repository");
    // And it is the *first* part on the stream, so the reason is above the answer it
    // explains rather than appended once the user has stopped reading.
    expect(admitted.driver.record.ring.snapshot()[0]?.seq).toBe(1);
  });
});
