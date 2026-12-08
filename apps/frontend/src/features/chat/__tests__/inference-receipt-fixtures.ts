/** Feature: zoc-agent-chat-rebuild, R7.4, R27.1, R27.4 — provider-issued counters and monotonic observation fixtures. */
import type { InferenceReceipt, UsagePart } from "@zoc-studio/shared-types";
import type { ZocUIMessage } from "../wire/ui-message";

export function receipt(overrides: Partial<InferenceReceipt> = {}): InferenceReceipt {
  return {
    requestId: "request-1",
    providerId: "openai",
    modelId: "model-1",
    runtimePid: 42,
    clock: "process-monotonic-ns",
    clockId: "runtime-1",
    requestStartedNs: "900719925474099312345678",
    firstOutputNs: "900719925474099313845678",
    completedNs: "900719925474100312345678",
    firstOutputKind: "text",
    outputTokens: 100,
    source: "runtime-provider-usage",
    status: "completed",
    usageComplete: true,
    providerResponseId: null,
    finishReason: "stop",
    error: null,
    nativeTimings: null,
    nativeTimingsUnavailableReason: null,
    ...overrides,
  };
}

export function usage(
  runId: string,
  inferenceReceipts: InferenceReceipt[] | null,
  seq = 5,
): UsagePart {
  return {
    type: "usage",
    seq,
    runId,
    messageId: `assistant-${runId}`,
    ts: "2026-11-23T00:00:00Z",
    inputTokens: 10,
    outputTokens: 100,
    reasoningTokens: 0,
    cachedInputTokens: 0,
    contextLimit: 1000,
    estimatedCostCents: null,
    tokensPerSecond: null,
    inferenceReceipts,
    messagesInContext: 2,
    sessionMessageCount: 2,
    messagesOutOfWindow: 0,
    summaryActive: false,
  };
}

export function message(
  runId: string,
  receipts: InferenceReceipt[] | undefined = [receipt()],
  parts: ZocUIMessage["parts"] = [],
): ZocUIMessage {
  return {
    id: `assistant-${runId}`,
    role: "assistant",
    parts,
    metadata: {
      runId,
      userMessageId: `user-${runId}`,
      provider: "openai",
      model: "model-1",
      conversationMode: "ask",
      startedAt: "2026-11-23T00:00:00Z",
      finishedAt: "2026-11-23T00:00:01Z",
      inputTokens: 10,
      outputTokens: 100,
      estimatedCostCents: null,
      tokensPerSecond: null,
      messagesInContext: 2,
      sessionMessageCount: 2,
      messagesOutOfWindow: 0,
      summaryActive: false,
      rulesSources: [],
      ...(receipts === undefined ? {} : { inferenceReceipts: receipts }),
    },
  };
}

export function terminal(runId: string): ZocUIMessage["parts"][number] {
  return {
    type: "data-zoc-run",
    data: {
      type: "run-lifecycle",
      seq: 6,
      runId,
      messageId: `assistant-${runId}`,
      ts: "2026-11-23T00:00:01Z",
      state: "completed",
    },
  };
}
