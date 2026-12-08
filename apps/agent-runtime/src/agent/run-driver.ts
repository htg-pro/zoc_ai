/**
 * The Run driver — zoc-agent-chat-rebuild R7.7, R16.1, R16.3, 9.7.
 *
 * Feature: zoc-agent-chat-rebuild, task 9.7 (R7.7, R16.1, R16.3).
 *
 * One object per Run, sitting between `streamRun`'s chunk stream and the
 * `RunRecord` that buffers and fans it out. It owns three things no other module
 * can own correctly:
 *
 *   - **The `seq` space.** One {@link SeqFraming} per Run, created here, so every
 *     chunk — the model's, the writers', and the cancellation's — draws from one
 *     allocator (R7.7).
 *   - **The cancel grace.** Abort, then 1500 ms for in-flight tools to settle,
 *     then close regardless (R16.1). The timer is the load-bearing part: a tool
 *     that ignores its `AbortSignal` cannot be interrupted, so the only way to
 *     meet a 2-second budget is to stop waiting for it.
 *   - **Which tools were in flight.** The driver sees every chunk, so it is the
 *     only place that knows which `toolCallId`s had started and not finished when
 *     the grace expired — and therefore the only place that can report them as
 *     abandoned instead of leaving them spinning in the transcript forever.
 *
 * **The stream is not cancelled on a forced close, deliberately.** After the
 * grace, framing is shut (`SeqFraming` drops and counts everything behind a
 * terminal lifecycle), but the read loop keeps draining. Cancelling the reader
 * would tear down the SDK stream before `onFinish` ran, and `onFinish` is where
 * R15.6 persists the partial message — the answer the user already read. So the
 * Run settles at 1500 ms while its abandoned stream drains quietly in the
 * background, and `droppedAfterClose` is what makes that observable. Its inference
 * slot stays occupied until that stream ends; visible cancellation cannot permit
 * a second call to overlap an uncooperative provider.
 */

import { createUIMessageStream, readUIMessageStream, UIMessageStreamError } from "ai";
import { randomUUID } from "node:crypto";
import type { ZocUIChunk, ZocUIMessage } from "./build-agent.ts";
import {
  createRunWriter,
  createSeqFraming,
  type OutboundChunk,
  type RunWriter,
  type SeqFraming,
  type TerminalRunState,
} from "./writer.ts";
import type { RuntimeSteeringRequest, RuntimeSteeringResponse } from "@zoc-studio/shared-types";
import { ErrorCode, HttpError } from "../http/errors.ts";
import { RunSteering } from "./steering.ts";
import type { InferenceTokenMeter } from "./task-inference-budget.ts";
import type { RunRecord, RunStore, SlotManager } from "./run-store.ts";
import type { TaskCommandBudget } from "../tools/workspace-client.ts";

/** R16.1's grace, and design.md:1310's figure. */
export const CANCEL_GRACE_MS = 1500;

/** What an abandoned tool's error part says, and what it carries (design.md:1187). */
const ABANDONED_TOOL_MESSAGE =
  "This step was still running when the run was cancelled, so it was abandoned.";

/** What `open` is handed: the ids and the signal cancellation aborts. */
export interface RunStreamBinding {
  readonly runId: string;
  readonly messageId: string;
  readonly sessionId: string;
  /** `RunRecord.abort.signal` — the one `agent.stream()` must receive (R16.1). */
  readonly signal: AbortSignal;
  readonly steering?: RunSteering;
  readonly isolated?: boolean;
  /** Trusted workspace scope for a read-only verification of an earlier isolated run. */
  readonly workspaceRunId?: string;
  /** Every effect in an explicitly continued task requires fresh call consent. */
  readonly freshPermissions?: boolean;
  /** Owns request accounting for one bounded task attempt, including descendants. */
  readonly tokenMeter?: InferenceTokenMeter;
  readonly taskCommandBudget?: TaskCommandBudget;
  /** A staged task has an explicit handoff and does not consume the chat's prior turns. */
  readonly stagedTask?: boolean;
  /** Registers transport EOF tracking, which may outlive the SDK's abort terminal. */
  readonly providerDrain?: (wait: () => Promise<void>) => void;
  /** Receives the framed transcript, including synthetic terminal parts and committed sequence. */
  readonly persistOnSettled?: (
    persist: (
      messages: readonly ZocUIMessage[],
      aborted: boolean,
      lastSeq: number,
    ) => Promise<void>,
  ) => void;
  readonly persistOnCheckpoint?: (
    persist: (
      messages: readonly ZocUIMessage[],
      aborted: boolean,
      lastSeq: number,
    ) => Promise<void>,
  ) => void;
}

export type OpenRunStream = (
  binding: RunStreamBinding,
) => ReadableStream<ZocUIChunk> | Promise<ReadableStream<ZocUIChunk>>;

export interface RunDriverOptions {
  readonly record: RunRecord;
  readonly messageId: string;
  readonly userMessageId?: string;
  /**
   * Opens the Run's chunk stream — normally `streamRun`.
   *
   * A thunk rather than a stream, because a queued Run must not dispatch: the
   * provider call, the history read, and the context assembly all belong after
   * admission, and handing the driver a live stream would have started all three
   * while the Run was still waiting for a Slot.
   */
  readonly open: OpenRunStream;
  readonly graceMs?: number;
  readonly now?: () => Date;
  /**
   * Where a driver-internal failure goes.
   *
   * Reported rather than thrown: `start()` is fire-and-forget from the route, so
   * a throw would surface as an unhandled rejection on a Run that still has to
   * reach a terminal state. Its Slot releases after provider execution drains.
   */
  readonly onInternalError?: (error: unknown) => void;
}

export class RunDriver {
  readonly record: RunRecord;
  readonly messageId: string;
  /** Resolves with the state the Run settled in. Never rejects. */
  readonly settled: Promise<TerminalRunState>;
  /** Provider execution may outlive the visible cancellation terminal. */
  readonly inferenceDrained: Promise<void>;

  private readonly framing: SeqFraming;
  private readonly writer: RunWriter;
  private readonly open: OpenRunStream;
  private readonly graceMs: number;
  private readonly now: () => Date;
  private readonly onInternalError: (error: unknown) => void;
  /** `toolCallId` → whether it has settled. Populated from the chunk stream. */
  private readonly inFlight = new Set<string>();
  private resolveSettled!: (state: TerminalRunState) => void;
  private resolveDrained!: () => void;
  private drained = false;
  private readonly providerDrains: (() => Promise<void>)[] = [];
  private settledState: TerminalRunState | null = null;
  private started = false;
  private cancelRequested = false;
  private graceTimer: ReturnType<typeof setTimeout> | null = null;
  private captureController: ReadableStreamDefaultController<ZocUIChunk> | null = null;
  private captureDone: Promise<void> | null = null;
  private captureClosed = false;
  private captureStarted = false;
  private liveMessage: ZocUIMessage | null = null;
  private checkpointPersist:
    | ((messages: readonly ZocUIMessage[], aborted: boolean, lastSeq: number) => Promise<void>)
    | null = null;
  private persistenceQueue: Promise<void> = Promise.resolve();
  private persistedSeq = -1;
  private persistenceFailure: { readonly error: unknown } | null = null;
  private checkpointTimer: ReturnType<typeof setInterval> | null = null;
  private readonly userMessageId: string | undefined;

  constructor(options: RunDriverOptions) {
    this.record = options.record;
    this.messageId = options.messageId;
    this.userMessageId = options.userMessageId;
    this.open = options.open;
    this.graceMs = options.graceMs ?? CANCEL_GRACE_MS;
    this.now = options.now ?? (() => new Date());
    this.onInternalError = options.onInternalError ?? (() => {});
    this.framing = createSeqFraming({
      deferCompletion: (entry) => {
        if (this.captureDone === null) return false;
        this.captureEntry(entry.chunk as ZocUIChunk, entry.seq);
        return true;
      },
      sink: {
        append: (entry) => {
          this.record.append(entry);
          this.captureEntry(entry.chunk as ZocUIChunk, entry.seq);
        },
        broadcast: (entry, frame) => this.record.broadcast(entry, frame),
      },
    });
    // The forced-close writer. Bound to the same framing as the Run's own parts,
    // so a cancellation lifecycle is numbered in sequence with everything before
    // it rather than being a second, unnumbered channel.
    this.writer = createRunWriter({
      runId: this.record.runId,
      messageId: this.messageId,
      writer: { write: (chunk) => void this.framing.frame(chunk) },
      now: this.now,
    });
    this.steering = new RunSteering((entry) => this.writer.steering(entry));
    this.settled = new Promise<TerminalRunState>((resolve) => {
      this.resolveSettled = resolve;
    });
    this.inferenceDrained = new Promise<void>((resolve) => {
      this.resolveDrained = resolve;
    });
  }

  get lastSeq(): number {
    return this.framing.lastSeq;
  }

  /** A consistent structured resume snapshot. Cursor belongs to this assembled message. */
  snapshot(): { message: ZocUIMessage; lastSeq: number } | null {
    if (
      this.framing.hasPendingCompletion ||
      this.liveMessage == null ||
      typeof this.liveMessage.metadata?.lastSeq !== "number" ||
      this.liveMessage.metadata.lastSeq !== this.framing.lastSeq
    )
      return null;
    return {
      message: structuredClone(this.liveMessage),
      lastSeq: this.liveMessage.metadata.lastSeq,
    };
  }

  /** Flush structured receipts before an effectful tool or a periodic recovery checkpoint. */
  async checkpointNow(): Promise<void> {
    this.assertCheckpointActive();
    const checkpoint = this.checkpointPersist;
    if (checkpoint === null) {
      const error = new Error("Durable run persistence is not registered.");
      this.recordPersistenceFailure(error);
      throw error;
    }
    // Yield so the chunk pump can commit the tool input that triggered this call.
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    this.assertCheckpointActive();
    let snapshot = this.snapshot();
    for (let attempt = 0; snapshot === null && attempt < 20; attempt++) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
      this.assertCheckpointActive();
      snapshot = this.snapshot();
    }
    if (snapshot === null) {
      const error = new Error("The structured run checkpoint is not available yet.");
      this.recordPersistenceFailure(error);
      throw error;
    }
    if (snapshot.lastSeq <= this.persistedSeq) return;
    const saved = snapshot;
    // A rejected save poisons this queue. Later callers must not retry it and
    // mistake a successful retry for permission to continue the interrupted run.
    const queued = this.persistenceQueue.then(async () => {
      this.assertCheckpointActive();
      if (saved.lastSeq <= this.persistedSeq) return;
      try {
        await checkpoint([saved.message], this.cancelRequested, saved.lastSeq);
        this.persistedSeq = saved.lastSeq;
      } catch (error) {
        this.recordPersistenceFailure(error);
        throw error;
      }
    });
    this.persistenceQueue = queued;
    await queued;
    // Approval/checkpoint waits can finish after cancellation or a forced close.
    // A saved receipt does not authorize a tool to run after that boundary.
    this.assertCheckpointActive();
  }

  async persistenceSettled(): Promise<void> {
    await this.captureDone;
    if (this.persistenceFailure !== null) throw this.persistenceFailure.error;
  }

  private assertCheckpointActive(): void {
    if (this.persistenceFailure !== null) throw this.persistenceFailure.error;
    this.record.abort.signal.throwIfAborted();
    if (this.isSettled || this.framing.hasPendingCompletion)
      throw HttpError.conflict(ErrorCode.RUN_CLOSED, "This run has stopped accepting work.");
  }

  private recordPersistenceFailure(error: unknown): void {
    if (this.persistenceFailure !== null) return;
    this.persistenceFailure = { error };
    if (this.framing.hasPendingCompletion) {
      // Its successful terminal frame has not been published. Resolve it to an
      // explicit failure after capture closes instead of dropping the save error.
      this.onInternalError(error);
      return;
    }
    this.writer.error({
      code: "transcript_save_failed",
      message: "The run transcript could not be saved. Execution stopped before more changes.",
      details: null,
      retryable: true,
    });
    this.cancel();
    this.onInternalError(error);
  }

  private captureEntry(chunk: ZocUIChunk, seq: number): void {
    if (this.captureClosed || this.captureController === null) return;
    // The SDK reconciles data parts by mutating their payloads. Capture owns a
    // separate copy: replayed frames must retain their original content and seq.
    const captured = structuredClone(chunk);
    this.captureController.enqueue(
      (captured.type === "finish"
        ? { ...captured, messageMetadata: { ...captured.messageMetadata, lastSeq: seq } }
        : captured) as ZocUIChunk,
    );
    if (chunk.type === "start") this.captureStarted = true;
    if (this.captureStarted && chunk.type !== "finish")
      this.captureController.enqueue({
        type: "message-metadata",
        messageMetadata: { lastSeq: seq },
      } as ZocUIChunk);
  }

  readonly steering: RunSteering;
  private isolated = false;

  markIsolated(): void {
    this.isolated = true;
  }

  steer(request: RuntimeSteeringRequest): RuntimeSteeringResponse {
    const prior = this.steering.existing(request);
    if (prior !== null) return { steeringId: prior.steeringId, status: prior.status };
    if (this.isSettled || this.framing.hasPendingCompletion || this.record.abort.signal.aborted) {
      throw HttpError.conflict(
        ErrorCode.RUN_CLOSED,
        "This run has stopped accepting instructions.",
      );
    }
    const entry = this.steering.queue(request);
    return { steeringId: entry.steeringId, status: entry.status };
  }

  /** Chunks the framing refused because the Run had already closed. */
  get droppedAfterClose(): number {
    return this.framing.droppedAfterClose;
  }

  get isSettled(): boolean {
    return this.settledState !== null;
  }

  /**
   * Report that the Run is waiting for a Slot, with its place in the queue.
   *
   * Emitted as a part rather than returned in the `POST /v1/runs` body alone
   * because the position is the only thing the user can see while nothing is
   * happening, and it has to be able to change — a queue that reports `3` once and
   * then goes silent for a minute is indistinguishable from a runtime that hung.
   */
  announceQueued(position: number): void {
    if (this.started || this.isSettled) return;
    this.writer.lifecycle({
      state: "queued",
      queuePosition: position,
      provider: this.record.provider,
      model: this.record.model,
    });
  }

  /**
   * Say why this Run is sharing the one checkout — ui-rebuild UR9.6.
   *
   * An `error` part rather than a new part type: it is non-terminal (only a terminal
   * `run-lifecycle` closes the stream), it already renders as its own row, and
   * `retryable: false` is the truth — a directory that is not a repository will not be
   * one on a retry. Written before `start`, so the row is above the answer it explains
   * rather than appended after it.
   */
  noteIsolationUnavailable(reason: string | null): void {
    if (this.started || this.isSettled) return;
    this.writer.error({
      code: "isolation_unavailable",
      message:
        reason ?? "This run could not be given its own worktree, so it is sharing the workspace.",
      details: null,
      retryable: false,
    });
  }

  /**
   * Open the stream and pump it. Idempotent, and never rejects.
   *
   * Returns when the underlying stream has drained, which is *not* the same moment
   * the Run settles: a forced close settles the Run at the grace and leaves this
   * draining. Callers that want the settle should await {@link settled}.
   */
  async start(): Promise<void> {
    if (this.started || this.isSettled) return;
    try {
      await this.pump();
    } finally {
      if (this.hasProviderDrain) await this.waitForProviderDrain();
      this.drained = true;
      this.resolveDrained();
    }
  }

  get providerIsDraining(): boolean {
    return this.started && !this.drained;
  }

  get hasProviderDrain(): boolean {
    return this.providerDrains.length > 0;
  }

  async waitForProviderDrain(): Promise<void> {
    await Promise.all(this.providerDrains.map((wait) => wait()));
  }

  private async pump(): Promise<void> {
    if (this.started || this.isSettled) return;
    // Cancellation can arrive while admission prepares an isolated worktree.
    // No provider or tool has started yet, so do not dispatch after that request.
    if (this.cancelRequested) {
      this.cancelBeforeStart();
      return;
    }
    this.started = true;
    this.record.transitionTo("running");

    let reader: ReadableStreamDefaultReader<ZocUIChunk>;
    try {
      reader = (await this.open(this.binding())).getReader();
    } catch (error) {
      // `open` failing is a Run that never produced a chunk. It still needs a
      // terminal row, or the surface has a spinner with nothing behind it.
      if (this.cancelRequested) this.forceClose();
      else {
        this.onInternalError(error);
        if (error instanceof HttpError) {
          this.writer.error(error.envelope);
          this.failWithoutStream(error.envelope.message, error.envelope.code);
        } else this.failWithoutStream();
      }
      return;
    }

    let streamFailed = false;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        // createUIMessageStream can turn an execute/setup failure into a native
        // error chunk. It still represents a failed Run, even without a throw.
        if (value.type === "error") streamFailed = true;
        this.observe(value);
        // An accepted cancellation owns the outcome even if an uncooperative
        // provider emits success before its grace expires. Do not stage that
        // success behind a slow final save or let the grace settle it completed.
        if (
          this.cancelRequested &&
          value.type === "data-zoc-run" &&
          value.data.state === "completed"
        ) {
          this.forceClose();
          continue;
        }
        this.framing.frame(value as OutboundChunk);
      }
    } catch (error) {
      streamFailed = true;
      this.onInternalError(error);
    } finally {
      reader.releaseLock();
    }

    // `streamRun` writes its own terminal lifecycle, so by here the framing
    // normally knows the state. The fallbacks cover the two ways it might not: a
    // stream that ended without one, and a cancel whose grace already fired.
    const terminal = this.framing.terminalState;
    if (terminal !== null) {
      await this.finishCapture();
      this.resolveCompletion();
      this.settle(this.framing.terminalState ?? terminal);
    } else if (this.cancelRequested) this.forceClose();
    else if (streamFailed)
      this.failWithoutStream("This run stopped because its response stream failed.");
    else {
      // The client also needs the terminal part. Updating only the record phase
      // closes SSE with a transcript that still says the Run is running.
      this.writer.lifecycle({
        state: "completed",
        provider: this.record.provider,
        model: this.record.model,
      });
      await this.finishCapture();
      this.resolveCompletion();
      this.settle(this.framing.terminalState ?? "completed");
    }
  }

  /**
   * Begin cancellation (R16.1). Returns immediately; the grace runs on a timer.
   *
   * Returning immediately is the contract `POST /v1/runs/:id/cancel` answers
   * `202 { accepted: true }` against: the caller is told the request was taken,
   * not that the Run has stopped, because the second can take up to the grace and
   * an HTTP request held open for it would be a request that times out on a slow
   * tool.
   */
  cancel(): boolean {
    // Provider execution has already ended once its final commit begins. A late
    // cancel cannot revoke an atomic save which may already have committed.
    if (this.isSettled || this.framing.hasPendingCompletion) return false;
    if (this.cancelRequested) return true;
    this.cancelRequested = true;

    // The abort comes first so a tool that *does* honour its signal gets the whole
    // grace to unwind, rather than the grace minus whatever the timer setup costs.
    this.record.abort.abort();

    this.graceTimer = setTimeout(() => {
      this.graceTimer = null;
      this.forceClose();
    }, this.graceMs);
    // A pending timer must not be the reason the process outlives its work.
    this.graceTimer.unref?.();
    return true;
  }

  /**
   * Cancel a Run that never got a Slot.
   *
   * Separate from {@link cancel} because there is nothing to abort and nothing to
   * wait for: no stream was opened, so the grace would be 1500 ms of doing nothing
   * before writing the part that could be written now. `start()` is blocked
   * afterwards by the settled check, so a late promotion cannot revive it.
   */
  cancelBeforeStart(): boolean {
    if (this.isSettled) return false;
    this.cancelRequested = true;
    this.record.abort.abort();
    this.writer.lifecycle({
      state: "cancelled",
      code: ErrorCode.RUN_CANCELLED,
      message: "Run cancelled before it started.",
      provider: this.record.provider,
      model: this.record.model,
    });
    this.settle("cancelled");
    return true;
  }

  /** The ids and signal `open` is called with. */
  private binding(): RunStreamBinding {
    return {
      runId: this.record.runId,
      messageId: this.messageId,
      sessionId: this.record.sessionId,
      signal: this.record.abort.signal,
      steering: this.steering,
      isolated: this.isolated,
      providerDrain: (wait) => {
        this.providerDrains.push(wait);
      },
      persistOnSettled: (persist) => this.attachPersistence(persist),
      persistOnCheckpoint: (persist) => {
        this.checkpointPersist = persist;
        this.checkpointTimer = setInterval(() => {
          if (this.snapshot() !== null) void this.checkpointNow().catch(() => {});
        }, 1000);
        this.checkpointTimer.unref?.();
      },
    };
  }

  private attachPersistence(
    persist: (
      messages: readonly ZocUIMessage[],
      aborted: boolean,
      lastSeq: number,
    ) => Promise<void>,
  ): void {
    if (this.captureDone !== null)
      throw new Error("Run persistence was registered more than once.");
    const source = new ReadableStream<ZocUIChunk>({
      start: (controller) => {
        this.captureController = controller;
      },
    });
    const capture = createUIMessageStream<ZocUIMessage>({
      generateId: () => this.messageId,
      execute: ({ writer }) => writer.merge(source),
      onError: (error) => {
        // A native provider error is part of a failed response, while a malformed
        // chunk makes the resume snapshot itself incomplete and unsafe to save.
        if (UIMessageStreamError.isInstance(error)) this.recordPersistenceFailure(error);
        return "The transcript could not be assembled.";
      },
      onFinish: async ({ messages, isAborted }) => {
        const lastSeq = this.framing.lastSeq;
        // Final persistence salvages the stopped partial even after a checkpoint
        // failure. The original failure remains observable to the task owner.
        await this.persistenceQueue.catch(() => {});
        try {
          await persist(
            messages.map((message) => ({
              ...message,
              metadata: {
                ...message.metadata,
                lastSeq,
                ...(this.userMessageId === undefined ? {} : { userMessageId: this.userMessageId }),
              } as ZocUIMessage["metadata"],
            })),
            isAborted || this.cancelRequested,
            lastSeq,
          );
        } catch (error) {
          this.recordPersistenceFailure(error);
          throw error;
        }
      },
    });
    this.captureDone = (async () => {
      try {
        for await (const message of readUIMessageStream<ZocUIMessage>({
          stream: capture,
          terminateOnError: false,
          onError: (error) => {
            if (UIMessageStreamError.isInstance(error)) this.recordPersistenceFailure(error);
          },
        })) {
          // Keep the latest SDK snapshot; checkpoint/HTTP callers receive their own copy.
          this.liveMessage = message;
        }
      } catch (error) {
        this.recordPersistenceFailure(error);
      }
    })();
    const prior = this.record.replayFrom(0);
    if (prior.ok)
      for (const entry of prior.chunks) this.captureEntry(entry.chunk as ZocUIChunk, entry.seq);
    if (this.isSettled) void this.finishCapture();
  }

  private async finishCapture(): Promise<void> {
    if (this.captureController !== null && !this.captureClosed) {
      this.captureClosed = true;
      this.captureController.close();
    }
    await this.captureDone;
  }

  private resolveCompletion(): void {
    if (!this.framing.hasPendingCompletion) return;
    if (this.persistenceFailure === null) {
      this.framing.resolvePendingCompletion();
      return;
    }
    const chunks: OutboundChunk[] = [];
    const writer = createRunWriter({
      runId: this.record.runId,
      messageId: this.messageId,
      writer: {
        write: (chunk) => {
          chunks.push(chunk);
        },
      },
      now: this.now,
    });
    const failure = {
      code: "transcript_save_failed",
      message: "The final response could not be saved. Keep this chat open and retry saving.",
      details: null,
      retryable: true,
    };
    writer.error(failure);
    writer.lifecycle({
      state: "failed",
      code: failure.code,
      message: failure.message,
      provider: this.record.provider,
      model: this.record.model,
    });
    this.framing.resolvePendingCompletion(chunks);
  }

  /**
   * Note what a chunk means for the abandonment set.
   *
   * `tool-input-available` is the in-flight marker rather than `tool-input-start`:
   * the input is complete at that point, which is when `execute` runs. A call whose
   * input never completed never started, so reporting it as abandoned would invent
   * a step that never happened.
   */
  private observe(chunk: ZocUIChunk): void {
    const id = (chunk as { toolCallId?: unknown }).toolCallId;
    if (typeof id !== "string") return;
    switch (chunk.type) {
      case "tool-input-available":
        this.inFlight.add(id);
        return;
      case "tool-output-available":
        // A `preliminary` output is a progress report from a tool that is still
        // running (the SDK's streaming-tool path), so it is not a settlement.
        if ((chunk as { preliminary?: unknown }).preliminary !== true) {
          this.inFlight.delete(id);
        }
        return;
      case "tool-output-error":
      case "tool-output-denied":
      case "tool-input-error":
        this.inFlight.delete(id);
        return;
      default:
        return;
    }
  }

  /**
   * The grace expired: abandon what is still running and close the Run.
   *
   * Order is the contract. Every abandoned tool gets its error part *before* the
   * cancelled lifecycle, because `SeqFraming` shuts on the lifecycle and would drop
   * anything written after it — the transcript would then show a Run that ended
   * with a tool still spinning, which is the exact state this method exists to
   * prevent.
   */
  private forceClose(): void {
    if (this.framing.closed || this.isSettled) {
      // `streamRun` reached its own terminal lifecycle inside the grace. Nothing
      // to abandon and nothing to announce; this is the common case.
      this.settle(this.framing.terminalState ?? "cancelled");
      return;
    }

    for (const toolCallId of this.inFlight) {
      this.framing.frame({
        type: "tool-output-error",
        toolCallId,
        errorText: ABANDONED_TOOL_MESSAGE,
        // `code`, `retryable`, and `details` ride here because the native tool part
        // has an `errorText` and nothing else — design.md:1187's convention, so one
        // renderer normaliser covers tool errors alongside the other two sources.
        providerMetadata: {
          zoc: { code: ErrorCode.CANCELLED, retryable: false, details: null },
        },
      });
    }
    this.inFlight.clear();

    this.writer.lifecycle({
      state: "cancelled",
      code: ErrorCode.RUN_CANCELLED,
      message: "Run cancelled.",
      provider: this.record.provider,
      model: this.record.model,
    });
    this.settle("cancelled");
  }

  /**
   * `open` threw, so there is no stream and no chunk but there is still a Run.
   *
   * The error itself has already gone to `onInternalError`; it is deliberately not
   * carried into the part, because R9.8 makes `message` a human sentence with no
   * type name in it and a thrown internal is exactly the kind of string that
   * breaks that.
   */
  refuseStart(message: string, code = "isolation_unavailable"): void {
    if (!this.started && !this.isSettled) this.failWithoutStream(message, code);
  }

  private failWithoutStream(
    message = "This run could not be started.",
    code: string = ErrorCode.INTERNAL,
  ): void {
    this.writer.lifecycle({
      state: "failed",
      code,
      message,
      provider: this.record.provider,
      model: this.record.model,
    });
    this.settle("failed");
  }

  private settle(state: TerminalRunState): void {
    if (this.checkpointTimer !== null) {
      clearInterval(this.checkpointTimer);
      this.checkpointTimer = null;
    }
    if (this.graceTimer !== null) {
      clearTimeout(this.graceTimer);
      this.graceTimer = null;
    }
    if (this.settledState !== null) return;
    this.settledState = state;
    if (!this.started) {
      this.drained = true;
      this.resolveDrained();
    }
    this.record.transitionTo(state);
    this.resolveSettled(state);
    // Forced cancellation keeps its wall-clock grace; the stamped partial is saved in the background.
    void this.finishCapture();
  }
}

// ── The Run table ─────────────────────────────────────────────────────

export interface RunManagerOptions {
  readonly store: RunStore;
  readonly slots: SlotManager;
  readonly graceMs?: number;
  readonly now?: () => Date;
  readonly onInternalError?: (error: unknown) => void;
  readonly providerDrainTimeoutMs?: number;
  /**
   * Give a Run its own workspace before its stream opens — ui-rebuild UR9.1, UR9.5.
   *
   * Structural on purpose: `agent/` does not import `tools/`, and the only thing this
   * layer needs from an isolation is whether it happened and what to say if it did not.
   */
  readonly isolate?: (runId: string) => Promise<IsolationOutcome>;
}

/** What {@link RunManagerOptions.isolate} reports back (UR9.6's "say why"). */
export interface IsolationOutcome {
  readonly isolated: boolean;
  readonly reason?: string | null;
}

export interface RunSubmission {
  readonly runId: string;
  readonly messageId: string;
  readonly userMessageId?: string;
  readonly sessionId: string;
  readonly provider: string;
  readonly model: string;
  readonly conversationMode: string;
  readonly permissionMode: string;
  readonly open: OpenRunStream;
  readonly parentRunId?: string | null;
  /** The user asked for this Run to run in its own worktree (UR9.1). */
  readonly isolated?: boolean;
  /** A writing task must never fall back to the main workspace. */
  readonly requireIsolation?: boolean;
  /** Trusted task preparation; persisted workspace ownership settles before opening any stream. */
  readonly prepareIsolation?: (runId: string) => Promise<IsolationOutcome>;
}

export interface Admitted {
  readonly driver: RunDriver;
  /** null when the Run started immediately; a 1-based place in the queue otherwise. */
  readonly queuePosition: number | null;
}

/**
 * Submission, admission, and the queue drain in one place.
 *
 * It exists so the three run routes are HTTP and nothing else. The drain is the
 * reason it cannot live in the route module: a Slot frees after provider execution
 * drains, which may outlive the visible cancellation terminal. Promotion listens
 * to physical drain rather than an HTTP request or visible settlement.
 */
export class RunManager {
  readonly store: RunStore;
  readonly slots: SlotManager;

  private readonly drivers = new Map<string, RunDriver>();
  private readonly graceMs: number | undefined;
  private readonly now: (() => Date) | undefined;
  private readonly onInternalError: ((error: unknown) => void) | undefined;
  private readonly isolate: ((runId: string) => Promise<IsolationOutcome>) | undefined;
  /**
   * Runs that asked for a worktree and have not been given one yet.
   *
   * A Set rather than a flag on the driver because the flag is consumed exactly once,
   * at admission, and a promoted Run is reached through {@link promote} with nothing but
   * its id.
   */
  private readonly awaitingIsolation = new Set<string>();
  private readonly requiredIsolation = new Set<string>();
  private readonly isolationPreparations = new Map<
    string,
    (runId: string) => Promise<IsolationOutcome>
  >();
  private readonly inferenceLeases = new Map<
    string,
    { start: () => void; fail: (error: unknown) => void }
  >();
  private readonly drainBlocks = new Map<string, string>();
  private readonly providerDrainTimeoutMs: number;
  /** A streaming parent releases inference capacity while its managed children run. */
  private readonly childWaits = new Map<
    string,
    {
      count: number;
      queued: boolean;
      resumed: Promise<void>;
      resolve: () => void;
      reject: (error: unknown) => void;
      onAbort: () => void;
    }
  >();

  constructor(options: RunManagerOptions) {
    this.store = options.store;
    this.slots = options.slots;
    this.graceMs = options.graceMs;
    this.now = options.now;
    this.onInternalError = options.onInternalError;
    this.isolate = options.isolate;
    this.providerDrainTimeoutMs = options.providerDrainTimeoutMs ?? 30_000;
  }

  driver(runId: string): RunDriver | null {
    return this.drivers.get(runId) ?? null;
  }

  record(runId: string): RunRecord | null {
    return this.store.get(runId);
  }

  /** Editor inference uses the same FIFO and local-provider ceiling as chat and tasks. */
  acquireInferenceSlot(providerId: string, signal: AbortSignal): Promise<() => void> {
    signal.throwIfAborted();
    this.assertProviderAvailable(providerId);
    const id = `editor:${randomUUID()}`;
    return new Promise((resolve, reject) => {
      let active = false;
      let released = false;
      let drainTimer: ReturnType<typeof setTimeout> | null = null;
      const release = (): void => {
        if (released) return;
        released = true;
        signal.removeEventListener("abort", abort);
        this.inferenceLeases.delete(id);
        if (drainTimer !== null) clearTimeout(drainTimer);
        if (this.drainBlocks.get(providerId) === id) this.drainBlocks.delete(providerId);
        this.promote(this.slots.release(id));
        this.reannounceQueue();
      };
      const abort = (): void => {
        // A running provider retains capacity until its generator actually
        // settles. Releasing on abort would let an uncooperative fetch race chat.
        if (active) {
          drainTimer = setTimeout(() => {
            if (!released) this.blockProvider(providerId, id);
          }, this.providerDrainTimeoutMs);
          drainTimer.unref?.();
          return;
        }
        release();
        reject(signal.reason ?? new Error("Editor inference cancelled."));
      };
      this.inferenceLeases.set(id, {
        start: () => {
          active = true;
          resolve(release);
        },
        fail: (error) => {
          release();
          reject(error);
        },
      });
      signal.addEventListener("abort", abort, { once: true });
      try {
        const admission = this.slots.submit({ runId: id, providerId });
        if (admission.admitted) this.begin(id);
        else this.reannounceQueue();
      } catch (error) {
        signal.removeEventListener("abort", abort);
        this.inferenceLeases.delete(id);
        reject(error);
      }
    });
  }

  get unavailableProviders(): readonly string[] {
    return [...this.drainBlocks.keys()];
  }

  private assertProviderAvailable(provider: string): void {
    if (this.drainBlocks.has(provider))
      throw HttpError.conflict(
        "provider_drain_unavailable",
        "The previous provider request has not stopped. Restart the runtime before requesting more inference.",
      );
  }

  private retainUntilDrained(driver: RunDriver): void {
    const id = driver.record.runId;
    const provider = driver.record.provider;
    const timer = setTimeout(() => {
      if (!driver.providerIsDraining || !this.slots.activeRunIds.includes(id)) return;
      this.blockProvider(provider, id);
    }, this.providerDrainTimeoutMs);
    timer.unref?.();
    void driver.inferenceDrained.then(() => {
      clearTimeout(timer);
      if (this.drainBlocks.get(provider) === id) this.drainBlocks.delete(provider);
      this.promote(this.slots.release(id));
    });
  }

  private blockProvider(provider: string, id: string): void {
    this.drainBlocks.set(provider, id);
    const failure = HttpError.conflict(
      "provider_drain_unavailable",
      "The previous provider request did not stop. Inference is unavailable until it settles or the runtime is restarted.",
    );
    this.onInternalError?.(failure);
    for (const queued of [...this.slots.queuedRunIds]) {
      if (this.slots.providerFor(queued) !== provider) continue;
      const lease = this.inferenceLeases.get(queued);
      if (lease !== undefined) lease.fail(failure);
      else this.drivers.get(queued)?.refuseStart(failure.envelope.message, failure.envelope.code);
    }
  }

  /** Whether a Run is streaming on this Session — the compact-now 409's question. */
  hasActiveRun(sessionId: string): boolean {
    return this.store.activeForSession(sessionId).length > 0;
  }

  /**
   * Feature: zoc-agent-chat-rebuild, task 29.1 (R25.1, R25.6).
   * A parent cannot hold the only local inference slot while waiting for a child.
   * All concurrent child tools share one suspension, and each waits for the same
   * FIFO readmission before returning to the parent's provider loop.
   */
  async withChildSlot<T>(parentRunId: string, work: () => Promise<T>): Promise<T> {
    const parent = this.drivers.get(parentRunId);
    if (parent === undefined || parent.isSettled)
      throw new Error("Managed children require an active parent run.");
    parent.record.abort.signal.throwIfAborted();
    if (parent.hasProviderDrain) {
      await parent.waitForProviderDrain();
      parent.record.abort.signal.throwIfAborted();
      if (parent.isSettled) throw new Error("Managed children require an active parent run.");
    }
    let wait = this.childWaits.get(parentRunId);
    if (wait === undefined) {
      if (!this.slots.activeRunIds.includes(parentRunId))
        throw new Error("Managed children require an admitted parent run.");
      let resolve!: () => void;
      let reject!: (error: unknown) => void;
      const resumed = new Promise<void>((done, failed) => {
        resolve = done;
        reject = failed;
      });
      // Cancellation can reject before a non-cooperative child finishes.
      void resumed.catch(() => {});
      wait = {
        count: 0,
        queued: false,
        resumed,
        resolve,
        reject,
        onAbort: () => {
          this.slots.cancelQueued(parentRunId);
          reject(parent.record.abort.signal.reason ?? new Error("Parent run cancelled."));
          this.reannounceQueue();
        },
      };
      this.childWaits.set(parentRunId, wait);
      parent.record.abort.signal.addEventListener("abort", wait.onAbort, { once: true });
      this.promote(this.slots.release(parentRunId));
    } else if (wait.queued) {
      // A concurrently dispatched tool may arrive while readmission is pending.
      this.slots.cancelQueued(parentRunId);
      wait.queued = false;
      this.reannounceQueue();
    }
    wait.count++;
    try {
      return await work();
    } finally {
      wait.count--;
      if (wait.count === 0) {
        if (parent.isSettled || parent.record.abort.signal.aborted) {
          this.childWaits.delete(parentRunId);
          parent.record.abort.signal.removeEventListener("abort", wait.onAbort);
          wait.reject(parent.record.abort.signal.reason ?? new Error("Parent run ended."));
        } else {
          try {
            wait.queued = true;
            const admission = this.slots.submit({
              runId: parentRunId,
              providerId: parent.record.provider,
            });
            if (admission.admitted) this.begin(parentRunId);
            else this.reannounceQueue();
          } catch (error) {
            // No unbudgeted provider continuation if the ordinary queue is full.
            this.childWaits.delete(parentRunId);
            parent.record.abort.signal.removeEventListener("abort", wait.onAbort);
            wait.reject(error);
            this.cancel(parentRunId);
          }
        }
      }
      await wait.resumed;
    }
  }

  /**
   * Register a Run and either start it or queue it.
   *
   * Throws `SlotQueueFullError`, which the route maps to `slot_queue_full`. The
   * record is created *before* admission is asked for so a queued Run is
   * addressable straight away: the surface is handed a `streamUrl` in the same
   * response, and a stream route that 404'd until a Slot freed would make queueing
   * indistinguishable from failure.
   */
  submit(submission: RunSubmission): Admitted {
    this.assertProviderAvailable(submission.provider);
    const clock = this.now;
    const record = this.store.create({
      runId: submission.runId,
      sessionId: submission.sessionId,
      provider: submission.provider,
      model: submission.model,
      conversationMode: submission.conversationMode,
      permissionMode: submission.permissionMode,
      parentRunId: submission.parentRunId ?? null,
      ...(clock === undefined ? {} : { now: () => clock().getTime() }),
    });

    // RunStore prunes finished records on creation. Its companion driver holds
    // the same resume ring and Run-scoped closures, so retaining stale drivers
    // would bypass the store's memory cap on every subsequent conversation.
    for (const [runId, retained] of this.drivers) {
      if (retained.isSettled && this.store.get(runId) === null) {
        this.drivers.delete(runId);
        this.awaitingIsolation.delete(runId);
      }
    }

    const driver = new RunDriver({
      record,
      messageId: submission.messageId,
      ...(submission.userMessageId === undefined
        ? {}
        : { userMessageId: submission.userMessageId }),
      open: submission.open,
      ...(this.graceMs === undefined ? {} : { graceMs: this.graceMs }),
      ...(this.now === undefined ? {} : { now: this.now }),
      ...(this.onInternalError === undefined ? {} : { onInternalError: this.onInternalError }),
    });
    this.drivers.set(submission.runId, driver);

    void driver.settled.then(() => {
      const wait = this.childWaits.get(submission.runId);
      if (wait !== undefined) {
        this.childWaits.delete(submission.runId);
        record.abort.signal.removeEventListener("abort", wait.onAbort);
        wait.reject(new Error("Parent run ended before inference readmission."));
      }
      this.requiredIsolation.delete(submission.runId);
      this.awaitingIsolation.delete(submission.runId);
      this.isolationPreparations.delete(submission.runId);
      this.retainUntilDrained(driver);
    });

    if (submission.isolated === true || submission.requireIsolation === true)
      this.awaitingIsolation.add(submission.runId);
    if (submission.requireIsolation === true) this.requiredIsolation.add(submission.runId);
    if (submission.prepareIsolation !== undefined) {
      this.awaitingIsolation.add(submission.runId);
      this.isolationPreparations.set(submission.runId, submission.prepareIsolation);
    }

    let admission;
    try {
      admission = this.slots.submit({
        runId: submission.runId,
        providerId: submission.provider,
      });
    } catch (error) {
      // The Slot was refused, so this Run will never stream. Drop it rather than
      // leaving a `queued` record the stream route would happily attach to.
      this.awaitingIsolation.delete(submission.runId);
      this.isolationPreparations.delete(submission.runId);
      this.drivers.delete(submission.runId);
      this.store.delete(submission.runId);
      throw error;
    }

    if (admission.admitted) {
      this.begin(submission.runId);
      return { driver, queuePosition: null };
    }
    driver.announceQueued(admission.position);
    return { driver, queuePosition: admission.position };
  }

  /**
   * Cancel a Run and every sub-agent beneath it (R16.1, R25.6).
   *
   * `false` means there was nothing to cancel anywhere in the subtree — no such
   * Run, or one whose every member had already settled. The route turns that into
   * `202` all the same: cancel is idempotent by design, and a surface whose stop
   * button 404s because the Run finished a moment earlier is a surface reporting an
   * error for a race it won.
   *
   * **The cascade is synchronous, and the order within it does not matter.** Both
   * halves are worth stating, because the obvious worry here is a doomed promotion:
   * cancelling the parent frees its Slot, the queue drains into it, and a queued
   * *descendant* starts — emitting `running` for a sub-agent that dies a tick later,
   * so the surface shows a sub-agent starting *because* its parent was stopped. That
   * cannot happen, and not for the reason it first appears: a Slot is released from
   * `driver.inferenceDrained` after settlement, which is a microtask at the earliest.
   * Every `cancelQueued` below therefore runs before capacity promotes work. Ordering
   * the walk deepest-first would look like the fix and assert nothing — it was tried,
   * and no test could tell the two orders apart. What the guarantee actually rests on
   * is that this loop is not deferred, which is what Property 60's third case pins.
   * Order becomes load-bearing the moment Slot release turns synchronous.
   */
  cancel(runId: string): boolean {
    let cancelledAny = false;
    for (const record of this.store.descendantsOf(runId)) {
      if (this.cancelOne(record.runId)) cancelledAny = true;
    }
    return this.cancelOne(runId) || cancelledAny;
  }

  /** Cancel exactly one Run, whichever side of admission it is on. */
  private cancelOne(runId: string): boolean {
    const driver = this.drivers.get(runId);
    if (driver === undefined) return false;
    if (driver.isSettled) return false;

    // A Run still in the queue has no stream to abort and no tool to wait for, so
    // it is settled here rather than being given a grace it cannot use.
    if (this.slots.positionOf(runId) !== null) {
      this.slots.cancelQueued(runId);
      if (this.childWaits.has(runId)) driver.cancel();
      else driver.cancelBeforeStart();
      this.reannounceQueue();
      return true;
    }
    return driver.cancel();
  }

  /** Start the Runs a release promoted, and re-report the positions behind them. */
  private promote(startedRunIds: readonly string[]): void {
    for (const runId of startedRunIds) {
      this.begin(runId);
    }
    if (startedRunIds.length > 0) this.reannounceQueue();
  }

  /**
   * Start a Run whose Slot has just been granted, giving it a worktree first if it
   * asked for one.
   *
   * **This is the whole of UR9.5, and it is a position rather than a mechanism.**
   * Isolation happens here — after `SlotManager` admitted the Run, before its stream is
   * opened — so the number of worktrees being written at once is whatever the Slot budget
   * allows and nothing else. Creating them at submit time instead would be a second
   * admission gate with its own concurrency, and a Run sitting fourth in the queue would
   * hold a checkout for as long as it waited.
   *
   * The ordering is also the only thing that makes UR9.1 true rather than likely: the
   * bridge resolves by run id, so a worktree that appears *after* the first tool call has
   * already written to the shared checkout.
   *
   * A refused isolation does not refuse the Run (UR9.6) — the reason is written to the
   * stream and the Run proceeds against the single checkout. A Run cancelled during the
   * round-trip needs nothing here either: `start` is a no-op once the grace has settled it.
   */
  private begin(runId: string): void {
    const inference = this.inferenceLeases.get(runId);
    if (inference !== undefined) {
      inference.start();
      return;
    }
    const driver = this.drivers.get(runId);
    if (driver === undefined) return;

    const wait = this.childWaits.get(runId);
    if (wait !== undefined && wait.queued) {
      this.childWaits.delete(runId);
      driver.record.abort.signal.removeEventListener("abort", wait.onAbort);
      if (driver.isSettled || driver.record.abort.signal.aborted) {
        wait.reject(driver.record.abort.signal.reason ?? new Error("Parent run ended."));
        this.promote(this.slots.release(runId));
      } else {
        // The stream and isolation already exist; only inference capacity resumes.
        wait.resolve();
      }
      return;
    }

    const isolate = this.isolationPreparations.get(runId) ?? this.isolate;
    this.isolationPreparations.delete(runId);
    const required = this.requiredIsolation.delete(runId);
    if (required && isolate === undefined) {
      this.awaitingIsolation.delete(runId);
      driver.refuseStart(
        "This writing task requires a separate worktree. Isolation is unavailable.",
      );
      return;
    }
    if (isolate === undefined || !this.awaitingIsolation.delete(runId)) {
      void driver.start();
      return;
    }

    void isolate(runId).then(
      (outcome) => {
        if (!outcome.isolated && required) {
          driver.refuseStart(
            outcome.reason ?? "This writing task requires a separate worktree. Isolation failed.",
          );
          return;
        }
        if (!outcome.isolated) driver.noteIsolationUnavailable(outcome.reason ?? null);
        else driver.markIsolated();
        void driver.start();
      },
      (error: unknown) => {
        // A scoped refusal (for example, a different selected workspace) applies
        // even when making a worktree would otherwise be optional.
        if (error instanceof HttpError) {
          driver.refuseStart(error.envelope.message, error.envelope.code);
          return;
        }
        this.onInternalError?.(error);
        if (required) {
          driver.refuseStart("This writing task could not create its required worktree.");
          return;
        }
        driver.noteIsolationUnavailable(null);
        void driver.start();
      },
    );
  }

  /**
   * Re-emit each waiting Run's position after the queue shifts.
   *
   * A position that is reported once and never again is worse than no position at
   * all: the number the user is looking at becomes silently wrong the moment
   * anything ahead of them finishes, and they have no way to tell. The lifecycle
   * part reconciles by run id, so each of these updates a row in place rather than
   * adding one.
   */
  private reannounceQueue(): void {
    this.slots.queuedRunIds.forEach((runId, index) => {
      this.drivers.get(runId)?.announceQueued(index + 1);
    });
  }
}
