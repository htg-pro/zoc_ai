/** Feature: zoc-agent-chat-rebuild, R7.4, R15.2, R27.1, R27.4 — read-only, per-request runtime measurements. */
import type { InferenceReceipt, UsagePart } from "@zoc-studio/shared-types";
import type { ZocUIMessage } from "./wire/ui-message";

const MAX_SAVED_RECEIPTS = 4096;
const NANOSECONDS = /^(0|[1-9][0-9]{0,29})$/u;

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boundedString(value: unknown, maximum: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= maximum;
}

function nanoseconds(value: unknown): bigint | null {
  return typeof value === "string" && NANOSECONDS.test(value) ? BigInt(value) : null;
}

/** Stored messages can be hand-edited; an unreadable measurement must not break its answer. */
function readableReceipt(value: unknown): value is InferenceReceipt {
  if (!record(value)) return false;
  if (
    !boundedString(value.requestId, 256) ||
    !boundedString(value.providerId, 128) ||
    !boundedString(value.modelId, 256) ||
    !boundedString(value.clockId, 256) ||
    !Number.isSafeInteger(value.runtimePid) ||
    (value.runtimePid as number) <= 0 ||
    (value.clock !== "linux-clock-monotonic-ns" && value.clock !== "process-monotonic-ns") ||
    value.source !== "runtime-provider-usage" ||
    (value.status !== "completed" && value.status !== "failed" && value.status !== "cancelled") ||
    typeof value.usageComplete !== "boolean"
  )
    return false;

  const start = nanoseconds(value.requestStartedNs);
  const completed = nanoseconds(value.completedNs);
  const first = value.firstOutputNs == null ? null : nanoseconds(value.firstOutputNs);
  if (start === null || completed === null || completed < start) return false;
  if (value.firstOutputNs != null && (first === null || first < start || first > completed))
    return false;
  if ((value.firstOutputNs == null) !== (value.firstOutputKind == null)) return false;
  if (
    value.firstOutputKind != null &&
    (typeof value.firstOutputKind !== "string" ||
      !["text", "reasoning", "tool-input", "tool-call", "file"].includes(value.firstOutputKind))
  )
    return false;
  if (
    value.providerResponseId != null &&
    (typeof value.providerResponseId !== "string" || value.providerResponseId.length > 1024)
  )
    return false;
  if (
    value.finishReason != null &&
    (typeof value.finishReason !== "string" || value.finishReason.length > 128)
  )
    return false;
  if (
    value.outputTokens != null &&
    (!Number.isSafeInteger(value.outputTokens) || (value.outputTokens as number) < 0)
  )
    return false;
  if (
    value.usageComplete &&
    (value.status !== "completed" ||
      value.outputTokens == null ||
      typeof value.finishReason !== "string")
  )
    return false;
  if (value.status === "completed") return value.error == null;
  return (
    record(value.error) &&
    boundedString(value.error.code, 128) &&
    boundedString(value.error.message, 1024)
  );
}

export interface InferenceReceiptsView {
  /** Newest first; duplicate request identities count once. */
  receipts: readonly InferenceReceipt[];
  unreadable: number;
  omitted: number;
}

/** The newest canonical usage revision owns the array, including an explicitly empty one. */
export function inferenceReceiptsOf(
  message: ZocUIMessage | undefined,
  runId: string,
): InferenceReceiptsView {
  let usage: UsagePart | undefined;
  if (message?.role === "assistant") {
    for (const part of message.parts) {
      if (
        part.type === "data-zoc-usage" &&
        part.data.runId === runId &&
        (!usage || part.data.seq >= usage.seq)
      )
        usage = part.data;
    }
  }
  const raw: unknown =
    usage?.inferenceReceipts != null
      ? usage.inferenceReceipts
      : message?.role === "assistant" && message.metadata?.runId === runId
        ? message.metadata.inferenceReceipts
        : undefined;
  if (raw == null) return { receipts: [], unreadable: 0, omitted: 0 };
  if (!Array.isArray(raw)) return { receipts: [], unreadable: 1, omitted: 0 };
  const omitted = Math.max(0, raw.length - MAX_SAVED_RECEIPTS);
  const receipts: InferenceReceipt[] = [];
  const seen = new Set<string>();
  let unreadable = 0;
  for (let index = raw.length - 1; index >= omitted; index -= 1) {
    const receipt: unknown = raw[index];
    if (!readableReceipt(receipt)) {
      unreadable += 1;
      continue;
    }
    const identity = JSON.stringify([receipt.clockId, receipt.runtimePid, receipt.requestId]);
    if (seen.has(identity)) continue;
    seen.add(identity);
    receipts.push(receipt);
  }
  return { receipts, unreadable, omitted };
}

function duration(ns: bigint): string {
  const milliseconds = Number(ns) / 1_000_000;
  return milliseconds >= 1000
    ? `${(milliseconds / 1000).toFixed(3)} s`
    : `${milliseconds.toFixed(3)} ms`;
}

/** Subtract monotonic timestamps as integers before converting the bounded interval for display. */
export function inferenceFigures(receipt: InferenceReceipt): {
  firstOutput: string;
  requestDuration: string;
  throughput: string;
  outputTokens: string;
} {
  const start = nanoseconds(receipt.requestStartedNs);
  const completed = nanoseconds(receipt.completedNs);
  const first = nanoseconds(receipt.firstOutputNs);
  const elapsed =
    start !== null && completed !== null && completed >= start ? completed - start : null;
  const firstElapsed =
    start !== null &&
    completed !== null &&
    first !== null &&
    elapsed !== null &&
    first >= start &&
    first <= completed
      ? first - start
      : null;
  const hasCount =
    Number.isSafeInteger(receipt.outputTokens) &&
    receipt.outputTokens !== null &&
    receipt.outputTokens !== undefined &&
    receipt.outputTokens >= 0;
  const complete = receipt.status === "completed" && receipt.usageComplete && hasCount;
  let throughput = "Unavailable — provider token counters are incomplete.";
  if (receipt.status !== "completed") throughput = "Unavailable — the request did not complete.";
  else if (complete && elapsed !== null && elapsed > 0n)
    throughput = `${(receipt.outputTokens! / (Number(elapsed) / 1_000_000_000)).toFixed(1)} tok/s`;
  else if (complete) throughput = "Unavailable — the request duration is zero or invalid.";
  return {
    firstOutput: firstElapsed === null ? "No output was observed." : duration(firstElapsed),
    requestDuration: elapsed === null ? "Unavailable" : duration(elapsed),
    throughput,
    outputTokens: hasCount
      ? `${String(receipt.outputTokens)}${complete ? "" : " · incomplete"}`
      : "Unavailable — provider did not supply a token count.",
  };
}

/** Native timing is a separate producer receipt, never derived from streamed text or chunks. */
export function nativeInferenceFigures(receipt: InferenceReceipt): {
  promptDuration: string;
  generationDuration: string;
  generationRate: string;
} | null {
  const timing: unknown = receipt.nativeTimings;
  const start = nanoseconds(receipt.requestStartedNs);
  const completed = nanoseconds(receipt.completedNs);
  if (
    !record(timing) ||
    timing.source !== "llama-server-timings" ||
    receipt.providerId !== "local-llamacpp" ||
    !boundedString(receipt.providerResponseId, 1024) ||
    start === null ||
    completed === null ||
    completed < start ||
    receipt.status !== "completed" ||
    !receipt.usageComplete ||
    receipt.nativeTimingsUnavailableReason != null ||
    !Number.isSafeInteger(timing.promptTokens) ||
    (timing.promptTokens as number) < 0 ||
    typeof timing.promptMs !== "number" ||
    !Number.isFinite(timing.promptMs) ||
    timing.promptMs < 0 ||
    !Number.isSafeInteger(timing.predictedTokens) ||
    (timing.predictedTokens as number) <= 0 ||
    timing.predictedTokens !== receipt.outputTokens ||
    typeof timing.predictedMs !== "number" ||
    !Number.isFinite(timing.predictedMs) ||
    timing.predictedMs <= 0
  )
    return null;
  const requestMs = Number(completed - start) / 1_000_000;
  if (timing.promptMs + timing.predictedMs > requestMs) return null;
  const rate = ((timing.predictedTokens as number) * 1000) / timing.predictedMs;
  if (!Number.isFinite(rate)) return null;
  return {
    promptDuration: `${timing.promptMs.toFixed(3)} ms`,
    generationDuration: `${timing.predictedMs.toFixed(3)} ms`,
    generationRate: `${rate.toFixed(1)} tok/s`,
  };
}
