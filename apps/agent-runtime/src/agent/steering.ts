/** Feature: zoc-agent-chat-rebuild, R15.6, R16.1, R16.3, task 21. */
import type { RuntimeSteeringRequest, RuntimeSteeringResponse } from "@zoc-studio/shared-types";

import { ErrorCode, HttpError } from "../http/errors.ts";

export interface SteeringEntry extends RuntimeSteeringResponse {
  readonly text: string;
}

/** Bounded, idempotent instructions owned by one run, consumed between model calls. */
export class RunSteering {
  private readonly entries = new Map<string, SteeringEntry>();
  private emit: ((entry: SteeringEntry) => void) | null = null;
  private readonly emitBeforeStream: (entry: SteeringEntry) => void;

  constructor(emitBeforeStream: (entry: SteeringEntry) => void) {
    this.emitBeforeStream = emitBeforeStream;
  }

  existing(request: RuntimeSteeringRequest): SteeringEntry | null {
    const prior = this.entries.get(request.steeringId);
    if (prior === undefined) return null;
    if (prior.text !== request.text) {
      throw HttpError.conflict(
        ErrorCode.IDEMPOTENCY_CONFLICT,
        "That instruction was already submitted with different text.",
      );
    }
    return prior;
  }

  queue(request: RuntimeSteeringRequest): SteeringEntry {
    const prior = this.existing(request);
    if (prior !== null) return prior;
    if (this.entries.size >= 100) {
      throw HttpError.conflict(
        ErrorCode.STEERING_QUEUE_FULL,
        "This run has reached its instruction limit. Start another turn after it finishes.",
      );
    }
    const entry: SteeringEntry = {
      steeringId: request.steeringId,
      text: request.text,
      status: "queued",
    };
    this.entries.set(entry.steeringId, entry);
    (this.emit ?? this.emitBeforeStream)(entry);
    return entry;
  }

  /** Replay early acknowledgements into the SDK assembler so persistence retains them. */
  attach(emit: (entry: SteeringEntry) => void): () => void {
    this.emit = emit;
    for (const entry of this.entries.values()) emit(entry);
    return () => {
      if (this.emit === emit) this.emit = null;
    };
  }

  takePending(): SteeringEntry[] {
    const applied: SteeringEntry[] = [];
    for (const [id, entry] of this.entries) {
      if (entry.status !== "queued") continue;
      const update: SteeringEntry = { ...entry, status: "applied" };
      this.entries.set(id, update);
      applied.push(update);
      (this.emit ?? this.emitBeforeStream)(update);
    }
    return applied;
  }
}
