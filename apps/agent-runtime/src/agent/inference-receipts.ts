/**
 * Runtime observations at each provider dispatch, separate from the agent's tool loop.
 * Feature: zoc-agent-chat-rebuild, R13.8, R13.10, R15.6, R16.1.
 */
import { randomUUID } from "node:crypto";
import { wrapLanguageModel, type LanguageModel, type LanguageModelMiddleware } from "ai";
import type { InferenceReceipt, NativeInferenceTimings } from "@zoc-studio/shared-types";

import { classifyRunError, isAbortFailure } from "./error-taxonomy.ts";
import { estimateTokens } from "./compaction.ts";
import { withLocalTaskBudget, type InferenceTokenMeter } from "./task-inference-budget.ts";

type ProviderModel = Extract<LanguageModel, { specificationVersion: "v3" }>;
type ProviderParams = Parameters<ProviderModel["doStream"]>[0];
type StreamResult = Awaited<ReturnType<ProviderModel["doStream"]>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;

const PROCESS_CLOCK_ID = randomUUID();

export interface InferenceObservationOptions {
  readonly providerId: string;
  readonly modelId: string;
  readonly onReceipt?: (receipt: InferenceReceipt) => void;
  readonly tokenMeter?: InferenceTokenMeter;
  /** Monotonic nanoseconds; injected only by deterministic stream tests. */
  readonly nowNs?: () => bigint;
}

function count(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function record(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function duration(value: unknown): number | null {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 ? value : null;
}

function outputKind(part: StreamPart): InferenceReceipt["firstOutputKind"] {
  switch (part.type) {
    case "text-delta":
      return part.delta.length > 0 ? "text" : null;
    case "reasoning-delta":
      return part.delta.length > 0 ? "reasoning" : null;
    case "tool-input-delta":
      return part.delta.length > 0 ? "tool-input" : null;
    case "tool-call":
      return "tool-call";
    case "file":
      return part.data.length > 0 ? "file" : null;
    default:
      return null;
  }
}

/** Observe local output before tool-call healing can buffer its presentation. */
function rawOutputKind(value: unknown): InferenceReceipt["firstOutputKind"] {
  const choices = record(value)?.choices;
  if (!Array.isArray(choices)) return null;
  for (const choice of choices) {
    const delta = record(record(choice)?.delta);
    if (delta === null) continue;
    if (typeof delta.content === "string" && delta.content.length > 0) return "text";
    if (typeof delta.reasoning_content === "string" && delta.reasoning_content.length > 0)
      return "reasoning";
    if (typeof delta.reasoning === "string" && delta.reasoning.length > 0) return "reasoning";
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        const fn = record(record(call)?.function);
        if (
          fn !== null &&
          [fn.name, fn.arguments].some((value) => typeof value === "string" && value.length > 0)
        )
          return "tool-input";
      }
    }
  }
  return null;
}

/** Some compatible adapters default a missing completion counter to zero. Inspect raw usage. */
function providerCount(
  part: Extract<StreamPart, { type: "finish" }>,
  local: boolean,
): number | null {
  const total = count(part.usage.outputTokens.total);
  if (!local || part.usage.raw === undefined) return total;
  const rawTotal = count(part.usage.raw.completion_tokens);
  return rawTotal !== null && rawTotal === total ? rawTotal : null;
}

function taskTokenCount(
  value: unknown,
  raw: unknown,
  field: "prompt_tokens" | "completion_tokens",
  local: boolean,
): number | null {
  const total = count(value);
  // Compatible adapters and some cloud SDKs default omitted usage to zero.
  // A reported zero needs backing from the provider's usage object.
  if (!local && total !== 0) return total;
  if (raw === undefined) return total === 0 ? null : total;
  const usage = record(raw);
  const alternate = field === "prompt_tokens" ? "input_tokens" : "output_tokens";
  const reported = count(usage?.[field] ?? (local ? undefined : usage?.[alternate]));
  return total === reported ? total : null;
}

interface FinalTimings {
  readonly responseId: string;
  readonly modelId: string;
  readonly completionTokens: number;
  readonly timings: NativeInferenceTimings;
}

/** Keep only allowed numeric fields from a final llama chunk; never retain raw output. */
function finalTimings(value: unknown): FinalTimings | null {
  const raw = record(value);
  const timings = record(raw?.timings);
  const usage = record(raw?.usage);
  if (raw === null || timings === null || usage === null || !Array.isArray(raw.choices))
    return null;
  const final =
    raw.choices.length === 0 ||
    raw.choices.some((choice: unknown) => {
      const reason = record(choice)?.finish_reason;
      return typeof reason === "string" && reason.length > 0;
    });
  const promptTokens = count(timings.prompt_n);
  const predictedTokens = count(timings.predicted_n);
  const promptMs = duration(timings.prompt_ms);
  const predictedMs = duration(timings.predicted_ms);
  const completionTokens = count(usage.completion_tokens);
  if (
    !final ||
    typeof raw.id !== "string" ||
    raw.id.length === 0 ||
    raw.id.length > 1024 ||
    typeof raw.model !== "string" ||
    raw.model.length === 0 ||
    raw.model.length > 256 ||
    promptTokens === null ||
    predictedTokens === null ||
    predictedTokens <= 0 ||
    promptMs === null ||
    predictedMs === null ||
    predictedMs <= 0 ||
    completionTokens === null ||
    completionTokens !== predictedTokens
  )
    return null;
  return {
    responseId: raw.id,
    modelId: raw.model,
    completionTokens,
    timings: {
      source: "llama-server-timings",
      promptTokens,
      promptMs,
      predictedTokens,
      predictedMs,
    },
  };
}

/**
 * The inner wrapper measures each actual doStream call, including provider retries.
 * Wrap it with budget middleware so preparation and budget checks precede its start.
 * The interval includes provider prefill and transport. It never claims per-token
 * timestamps or a decode-only rate; native llama durations are separately identified.
 */
export function observeInference(
  model: LanguageModel,
  options: InferenceObservationOptions,
): LanguageModel {
  if (typeof model === "string" || model.specificationVersion !== "v3") return model;
  const clock = options.nowNs ?? (() => process.hrtime.bigint());
  const local = options.providerId === "local-llamacpp";
  function dispatchMetered<T>(
    params: ProviderParams,
    reservation: ReturnType<InferenceTokenMeter["beginRequest"]>,
    dispatch: (params: ProviderParams) => T,
    onDispatch?: () => void,
  ): T {
    if (local) return withLocalTaskBudget(reservation, () => dispatch(params), onDispatch);
    const input = estimateTokens(JSON.stringify({ prompt: params.prompt, tools: params.tools }));
    const maxOutputTokens = reservation.reserve(input);
    onDispatch?.();
    return dispatch({ ...params, maxOutputTokens });
  }
  const middleware: LanguageModelMiddleware = {
    specificationVersion: "v3",
    ...(local && options.onReceipt !== undefined
      ? { transformParams: async ({ params }) => ({ ...params, includeRawChunks: true }) }
      : {}),
    async wrapGenerate({ doGenerate, params, model }) {
      if (options.tokenMeter === undefined) return doGenerate();
      params.abortSignal?.throwIfAborted();
      const reservation = options.tokenMeter.beginRequest(params.maxOutputTokens);
      try {
        const result = await dispatchMetered(params, reservation, (bounded) =>
          model.doGenerate(bounded),
        );
        const violation = reservation.settle(
          taskTokenCount(result.usage.inputTokens.total, result.usage.raw, "prompt_tokens", local),
          taskTokenCount(
            result.usage.outputTokens.total,
            result.usage.raw,
            "completion_tokens",
            local,
          ),
          result.finishReason.unified !== "error",
          result.finishReason.unified === "length",
        );
        if (violation !== null) throw violation;
        return result;
      } catch (error) {
        reservation.settle(null, null, false);
        throw error;
      }
    },
    async wrapStream({ doStream, params, model }) {
      params.abortSignal?.throwIfAborted();
      const reservation = options.tokenMeter?.beginRequest(params.maxOutputTokens);
      let start = reservation === undefined ? clock() : null;
      const requestId = randomUUID();
      let first: bigint | null = null;
      let kind: InferenceReceipt["firstOutputKind"] = null;
      let tokens: number | null = null;
      let taskInputTokens: number | null = null;
      let taskOutputTokens: number | null = null;
      let finishReason: string | null = null;
      let finishAt: bigint | null = null;
      let responseId: string | null = null;
      let native: FinalTimings | null = null;
      let nativeInvalid = false;
      let terminal = false;
      let reader: ReadableStreamDefaultReader<StreamPart> | null = null;

      const finish = (status: InferenceReceipt["status"], error: unknown = null) => {
        if (terminal) return null;
        terminal = true;
        params.abortSignal?.removeEventListener("abort", abort);
        const budgetStop =
          reservation?.settle(
            taskInputTokens,
            taskOutputTokens,
            status === "completed",
            finishReason === "length",
          ) ?? null;
        if (budgetStop !== null) {
          status = "failed";
          error = budgetStop;
        }
        if (start === null) return budgetStop;
        const end = status === "completed" ? (finishAt ?? clock()) : clock();
        const usageComplete = status === "completed" && finishReason !== null && tokens !== null;
        const classified = status === "completed" ? null : classifyRunError(error);
        let nativeTimings: NativeInferenceTimings | null = null;
        let nativeTimingsUnavailableReason: string | null = null;
        if (local) {
          if (!usageComplete)
            nativeTimingsUnavailableReason = "The provider request did not supply complete usage.";
          else if (nativeInvalid)
            nativeTimingsUnavailableReason =
              "The final llama-server timings were invalid or contradictory.";
          else if (native === null)
            nativeTimingsUnavailableReason = "The provider omitted final llama-server timings.";
          else if (
            native.modelId !== options.modelId ||
            native.responseId !== responseId ||
            native.completionTokens !== tokens
          )
            nativeTimingsUnavailableReason =
              "The final llama-server timing identity or token count did not match the request.";
          else if (
            native.timings.promptMs + native.timings.predictedMs >
            Number(end - start) / 1_000_000
          )
            nativeTimingsUnavailableReason =
              "The native engine durations exceeded the observed request duration.";
          else nativeTimings = native.timings;
        }
        options.onReceipt?.({
          requestId,
          providerId: options.providerId,
          modelId: options.modelId,
          runtimePid: process.pid,
          clock: process.platform === "linux" ? "linux-clock-monotonic-ns" : "process-monotonic-ns",
          clockId: PROCESS_CLOCK_ID,
          requestStartedNs: start.toString(),
          firstOutputNs: first?.toString() ?? null,
          firstOutputKind: kind ?? null,
          completedNs: end.toString(),
          outputTokens: tokens,
          source: "runtime-provider-usage",
          status,
          usageComplete,
          providerResponseId: responseId,
          finishReason,
          error:
            classified === null
              ? null
              : { code: classified.code, message: classified.message.slice(0, 1024) },
          nativeTimings,
          nativeTimingsUnavailableReason,
        });
        return budgetStop;
      };
      const abort = (): void => {
        finish(
          "cancelled",
          params.abortSignal?.reason ??
            new DOMException("The request was cancelled.", "AbortError"),
        );
        void reader?.cancel(params.abortSignal?.reason).catch(() => {});
      };
      params.abortSignal?.addEventListener("abort", abort, { once: true });

      try {
        const result = await (reservation === undefined
          ? doStream()
          : dispatchMetered(
              params,
              reservation,
              (bounded) => model.doStream(bounded),
              () => {
                start = clock();
              },
            ));
        reader = result.stream.getReader();
        if (params.abortSignal?.aborted) {
          abort();
          void reader.cancel(params.abortSignal.reason).catch(() => {});
          params.abortSignal.throwIfAborted();
        }
        const source = reader;
        const stream = new ReadableStream<StreamPart>({
          async pull(controller) {
            try {
              // Raw chunks are consumed here and never reach transcript/telemetry consumers.
              for (;;) {
                const next = await source.read();
                if (next.done) {
                  if (!terminal) {
                    if (finishReason === null)
                      finish(
                        "failed",
                        new Error("The provider stream ended without a finish receipt."),
                      );
                    else if (finishReason === "error")
                      finish("failed", new Error("The provider reported an unsuccessful finish."));
                    else {
                      const budgetStop = finish("completed");
                      if (budgetStop !== null) {
                        controller.error(budgetStop);
                        return;
                      }
                    }
                  }
                  controller.close();
                  return;
                }
                const part = next.value;
                if (part.type === "raw") {
                  if (local) {
                    const output = rawOutputKind(part.rawValue);
                    if (!terminal && output != null) {
                      if (finishAt !== null)
                        finish(
                          "failed",
                          new Error("The provider emitted raw output after its finish receipt."),
                        );
                      else if (first === null) {
                        first = clock();
                        kind = output;
                      }
                    }
                    const raw = record(part.rawValue);
                    const candidate = finalTimings(part.rawValue);
                    if (candidate !== null) {
                      if (native !== null && JSON.stringify(candidate) !== JSON.stringify(native))
                        nativeInvalid = true;
                      native = candidate;
                    } else if (raw?.timings !== undefined && raw?.usage !== undefined)
                      nativeInvalid = true;
                  }
                  continue;
                }
                if (!terminal) {
                  const output = outputKind(part);
                  if (finishAt !== null && output != null)
                    finish(
                      "failed",
                      new Error("The provider emitted output after its finish receipt."),
                    );
                  else if (first === null && output != null) {
                    first = clock();
                    kind = output;
                  }
                  if (part.type === "response-metadata" && typeof part.id === "string")
                    responseId = part.id.slice(0, 1024);
                  if (part.type === "finish") {
                    if (finishAt !== null)
                      finish("failed", new Error("The provider sent duplicate finish receipts."));
                    else {
                      finishAt = clock();
                      finishReason = part.finishReason.unified;
                      tokens = providerCount(part, local);
                      if (reservation !== undefined) {
                        taskInputTokens = taskTokenCount(
                          part.usage.inputTokens.total,
                          part.usage.raw,
                          "prompt_tokens",
                          local,
                        );
                        taskOutputTokens = taskTokenCount(
                          part.usage.outputTokens.total,
                          part.usage.raw,
                          "completion_tokens",
                          local,
                        );
                      }
                    }
                  }
                  if (part.type === "error")
                    finish(
                      params.abortSignal?.aborted || isAbortFailure(part.error)
                        ? "cancelled"
                        : "failed",
                      part.error,
                    );
                }
                controller.enqueue(part);
                return;
              }
            } catch (error) {
              finish(
                params.abortSignal?.aborted || isAbortFailure(error) ? "cancelled" : "failed",
                error,
              );
              controller.error(error);
            }
          },
          cancel(reason) {
            finish(
              "cancelled",
              reason ?? new DOMException("The request stream was cancelled.", "AbortError"),
            );
            return source.cancel(reason);
          },
        });
        return { ...result, stream };
      } catch (error) {
        finish(
          params.abortSignal?.aborted || isAbortFailure(error) ? "cancelled" : "failed",
          error,
        );
        throw error;
      }
    },
  };
  return wrapLanguageModel({ model, middleware });
}
