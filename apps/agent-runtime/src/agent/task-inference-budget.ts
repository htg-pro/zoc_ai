/** Feature: zoc-agent-chat-rebuild, R16.1, R25.1, task 21. */
import { AsyncLocalStorage } from "node:async_hooks";
import type { TaskUsage } from "@zoc-studio/shared-types";

import { ErrorCode, HttpError } from "../http/errors.ts";
import { RuntimeBudgetExceeded } from "./runtime-controls.ts";

export interface InferenceReservation {
  reserve(inputTokens: number): number;
  settle(
    inputTokens: number | null,
    outputTokens: number | null,
    complete: boolean,
    lengthLimited?: boolean,
  ): RuntimeBudgetExceeded | null;
}

export interface InferenceTokenMeter {
  beginRequest(maxOutputTokens?: number): InferenceReservation;
  readonly violation?: RuntimeBudgetExceeded | null;
}

/** One budget shared by the parent, SDK retries, and managed children of an attempt. */
export class TaskTokenMeter implements InferenceTokenMeter {
  private pending = 0;
  private requests = 0;
  private reservedTokens = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private incomplete = false;
  private closed = false;
  violation: RuntimeBudgetExceeded | null = null;
  private readonly limit: number;
  private readonly maxSteps: number;
  private readonly maxContextTokens: number;

  constructor(limit: number, maxSteps: number, maxContextTokens: number) {
    this.limit = limit;
    this.maxSteps = maxSteps;
    this.maxContextTokens = maxContextTokens;
  }

  private checkBudget(): void {
    if (this.violation !== null) throw this.violation;
    if (
      this.closed ||
      this.incomplete ||
      this.inputTokens + this.outputTokens + this.reservedTokens >= this.limit
    )
      throw new RuntimeBudgetExceeded("tokens");
    if (this.requests >= this.maxSteps) throw new RuntimeBudgetExceeded("steps");
  }

  beginRequest(maxOutputTokens = this.limit): InferenceReservation {
    this.checkBudget();
    this.pending += 1;
    let reserved = 0;
    let outputLimit = 0;
    let settled = false;
    return {
      reserve: (inputTokens) => {
        if (settled || reserved > 0) throw new Error("The provider reservation was already used.");
        this.checkBudget();
        if (inputTokens > this.maxContextTokens) throw new RuntimeBudgetExceeded("context");
        const remaining = this.limit - this.inputTokens - this.outputTokens - this.reservedTokens;
        outputLimit = Math.min(maxOutputTokens, remaining - inputTokens);
        if (outputLimit < 1) throw new RuntimeBudgetExceeded("tokens");
        reserved = inputTokens + outputLimit;
        this.reservedTokens += reserved;
        this.requests += 1;
        return outputLimit;
      },
      settle: (inputTokens, outputTokens, complete, lengthLimited) => {
        if (settled) return this.violation;
        settled = true;
        this.pending -= 1;
        // Tokenizer failures and refusals before dispatch consume no inference budget.
        if (reserved === 0) return this.violation;
        this.reservedTokens -= reserved;
        this.inputTokens += inputTokens ?? 0;
        this.outputTokens += outputTokens ?? 0;
        this.incomplete ||= !complete || inputTokens === null || outputTokens === null;
        if (
          (outputTokens ?? 0) > outputLimit ||
          (inputTokens ?? 0) + (outputTokens ?? 0) > reserved
        )
          this.violation ??= new RuntimeBudgetExceeded("tokens");
        return (
          this.violation ??
          (lengthLimited && outputLimit < maxOutputTokens
            ? new RuntimeBudgetExceeded("tokens")
            : null)
        );
      },
    };
  }

  settle(usage: TaskUsage, reservation: TaskUsage): void {
    this.closed = true;
    const unmeteredUsage =
      usage.steps > this.requests ||
      usage.inputTokens > this.inputTokens ||
      usage.outputTokens > this.outputTokens;
    usage.steps = Math.max(usage.steps, this.requests);
    usage.tokensKnown = this.pending === 0 && !this.incomplete && !unmeteredUsage;
    usage.inputTokens = Math.max(usage.inputTokens, this.inputTokens);
    usage.outputTokens = Math.max(usage.outputTokens, this.outputTokens);
    if (!usage.tokensKnown) {
      const unaccounted = Math.max(0, this.limit - usage.inputTokens - usage.outputTokens);
      const input = Math.min(unaccounted, Math.max(0, reservation.inputTokens - usage.inputTokens));
      usage.inputTokens += input;
      usage.outputTokens += unaccounted - input;
    }
  }
}

const localReservation = new AsyncLocalStorage<{
  reservation: InferenceReservation;
  onDispatch?: () => void;
}>();

export function withLocalTaskBudget<T>(
  reservation: InferenceReservation,
  dispatch: () => T,
  onDispatch?: () => void,
): T {
  return localReservation.run({ reservation, onDispatch }, dispatch);
}

function tokenizerUnavailable(): HttpError {
  return HttpError.badGateway(
    ErrorCode.TASK_TOKENIZER_UNAVAILABLE,
    "The local engine could not count tokens for this task. Load a compatible bundled engine, then retry.",
  );
}

async function readInputCount(response: Response): Promise<number> {
  if (!response.ok || response.body === null) {
    await response.body?.cancel();
    throw tokenizerUnavailable();
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder("utf-8", { fatal: true });
  try {
    let bytes = 0;
    let json = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > 4096) throw tokenizerUnavailable();
      json += decoder.decode(value, { stream: true });
    }
    const count: unknown = JSON.parse(json + decoder.decode())?.input_tokens;
    if (typeof count !== "number" || !Number.isSafeInteger(count) || count < 1)
      throw tokenizerUnavailable();
    return count;
  } catch {
    await reader.cancel().catch(() => {});
    throw tokenizerUnavailable();
  } finally {
    reader.releaseLock();
  }
}

/** Tokenize the SDK's exact chat body through the same qualified local transport. */
export function meterLocalTaskFetch(qualifiedFetch: typeof fetch): typeof fetch {
  return async (input, init) => {
    const budget = localReservation.getStore();
    const url = new URL(input instanceof Request ? input.url : String(input));
    if (
      budget === undefined ||
      !url.pathname.endsWith("/chat/completions") ||
      init?.method !== "POST" ||
      typeof init.body !== "string"
    )
      throw tokenizerUnavailable();
    const tokenizer = new URL(url);
    tokenizer.pathname += "/input_tokens";
    let inputTokens: number;
    try {
      inputTokens = await readInputCount(await qualifiedFetch(tokenizer, init));
    } catch (error) {
      init.signal?.throwIfAborted();
      if (error instanceof HttpError) throw error;
      throw tokenizerUnavailable();
    }
    init.signal?.throwIfAborted();
    const body = JSON.parse(init.body) as Record<string, unknown>;
    // llama.cpp accepts n_predict as an override for the compatible max_tokens field.
    delete body.n_predict;
    delete body.max_completion_tokens;
    body.max_tokens = budget.reservation.reserve(inputTokens);
    budget.onDispatch?.();
    return qualifiedFetch(input, { ...init, body: JSON.stringify(body) });
  };
}
