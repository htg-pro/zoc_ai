/** Feature: zoc-agent-chat-rebuild, task 21, R16.1, R25.1, R25.6. */
import { randomUUID } from "node:crypto";
import type { LanguageModel } from "ai";
import type { SubagentProgress } from "@zoc-studio/shared-types";
import { buildAgent, type ZocUIChunk, type ZocUIMessage } from "../agent/build-agent.ts";
import type { RunManager } from "../agent/run-driver.ts";
import type { DurableTranscriptHistory } from "../agent/durable-transcript.ts";
import { assertReadOnlyRegistry, COMPLETION_TOOL } from "./registry.ts";
import { createRunWriter } from "../agent/writer.ts";
import { TaskRunEvidence } from "../agent/task-coordinator.ts";
import { assertProviderCompletion, classifyRunError } from "../agent/error-taxonomy.ts";
import { observeInference } from "../agent/inference-receipts.ts";
import { limitModelOutput } from "../agent/runtime-controls.ts";
import type { InferenceTokenMeter } from "../agent/task-inference-budget.ts";
import { ErrorCode } from "../http/errors.ts";
import type { ManagedSubagentResult, SubagentExecution } from "./subagent.ts";

export interface ManagedSubagentOptions {
  readonly manager: RunManager;
  readonly transcripts: DurableTranscriptHistory;
  readonly parentRunId: string;
  readonly sessionId: string;
  readonly provider: string;
  readonly modelId: string;
  readonly model: LanguageModel;
  readonly signal?: AbortSignal;
  readonly maxDurationMs?: number;
  readonly maxOutputTokens: number;
  readonly maxContextTokens?: number;
  readonly tokenMeter?: InferenceTokenMeter;
  readonly onProgress?: (progress: SubagentProgress) => void;
  readonly onUsage: (usage: { inputTokens: number; outputTokens: number; steps: number }) => void;
}

/** A read-only child has a live run identity, shares admission, and yields the parent's inference slot. */
export function createManagedSubagentExecutor(
  options: ManagedSubagentOptions,
): (input: SubagentExecution) => Promise<ManagedSubagentResult> {
  return (input) =>
    options.manager.withChildSlot(options.parentRunId, async () => {
      assertReadOnlyRegistry(input.descriptors);
      options.signal?.throwIfAborted();
      const parent = options.manager.driver(options.parentRunId);
      if (parent === null) throw new Error("The subagent lost its durable parent run.");
      await parent.checkpointNow();
      parent.record.abort.signal.throwIfAborted();
      options.signal?.throwIfAborted();
      if (
        options.tokenMeter === undefined &&
        options.maxContextTokens !== undefined &&
        Math.ceil((input.instructions.length + input.task.length) / 4) > options.maxContextTokens
      )
        throw new Error("The subagent task exceeds its context budget.");
      const runId = `run_${randomUUID()}`;
      const progress = (state: SubagentProgress["state"]) =>
        options.onProgress?.({
          kind: "subagent",
          childRunId: runId,
          label: input.label.trim() || "subagent",
          state,
        });
      const evidence = new TaskRunEvidence();
      const model =
        options.tokenMeter === undefined
          ? options.model
          : observeInference(options.model, {
              providerId: options.provider,
              modelId: options.modelId,
              tokenMeter: options.tokenMeter,
            });
      let result: ManagedSubagentResult | null = null;
      const admitted = options.manager.submit({
        runId,
        messageId: `msg_${runId}`,
        sessionId: options.sessionId,
        parentRunId: options.parentRunId,
        provider: options.provider,
        model: options.modelId,
        conversationMode: "ask",
        permissionMode: "ask",
        open: (binding) => {
          progress("running");
          const stamped = (messages: readonly ZocUIMessage[]) =>
            messages.map((message) => ({
              ...message,
              metadata: {
                ...message.metadata,
                parentRunId: options.parentRunId,
              } as ZocUIMessage["metadata"],
            }));
          binding.persistOnCheckpoint?.(async (messages, aborted) =>
            options.transcripts.checkpoint({
              sessionId: options.sessionId,
              runId,
              messages: stamped(messages),
              aborted,
            }),
          );
          binding.persistOnSettled?.(async (messages, aborted) =>
            options.transcripts.persist({
              sessionId: options.sessionId,
              runId,
              messages: stamped(messages),
              aborted,
            }),
          );
          return new ReadableStream<ZocUIChunk>({
            start: (controller) => {
              const emit = (chunk: ZocUIChunk) => {
                evidence.observe(chunk);
                controller.enqueue(chunk);
              };
              const writer = createRunWriter({
                runId,
                messageId: binding.messageId,
                writer: {
                  write: (chunk) => emit(chunk as ZocUIChunk),
                },
              });
              const metadata = {
                runId,
                parentRunId: options.parentRunId,
                provider: options.provider,
                model: options.modelId,
                conversationMode: "ask",
                startedAt: new Date().toISOString(),
                finishedAt: null,
                inputTokens: 0,
                outputTokens: 0,
                rulesSources: [],
              } as unknown as NonNullable<ZocUIMessage["metadata"]>;
              controller.enqueue({
                type: "start",
                messageId: binding.messageId,
                messageMetadata: metadata,
              });
              writer.lifecycle({
                state: "running",
                provider: options.provider,
                model: options.modelId,
              });
              void (async () => {
                try {
                  if (options.onProgress !== undefined) await parent.checkpointNow();
                  let lastStepText = "";
                  let stepFailure: { error: unknown } | null = null;
                  const child = buildAgent({
                    model: limitModelOutput(
                      model,
                      () => options.maxOutputTokens - evidence.usage.outputTokens,
                    ),
                    instructions: input.instructions,
                    descriptors: input.descriptors,
                    experimentalContext: input.experimentalContext,
                    maxSteps: input.maxSteps,
                    maxOutputTokens: options.maxOutputTokens,
                    prepareStep: async ({ messages }) => {
                      binding.signal.throwIfAborted();
                      if (evidence.usage.outputTokens >= options.maxOutputTokens)
                        throw new Error("The subagent output budget was exhausted.");
                      if (
                        options.tokenMeter === undefined &&
                        options.maxContextTokens !== undefined &&
                        Math.ceil(
                          (input.instructions.length + JSON.stringify(messages).length) / 4,
                        ) > options.maxContextTokens
                      )
                        throw new Error("The subagent context budget was exhausted.");
                      const driver = options.manager.driver(runId);
                      if (driver === null)
                        throw new Error("The subagent lost its durable runtime owner.");
                      await driver.checkpointNow();
                      binding.signal.throwIfAborted();
                      return {};
                    },
                    onStepFinish: async ({ usage, content }) => {
                      // generate() exposes its aggregate only after every step.
                      // Commit each completed step now so a later provider failure
                      // cannot erase an earlier read receipt or partial reply.
                      const completedCalls = new Set(
                        content.flatMap((part) =>
                          part.type === "tool-result" || part.type === "tool-error"
                            ? [part.toolCallId]
                            : [],
                        ),
                      );
                      emit({ type: "start-step" });
                      lastStepText = "";
                      for (const [index, part] of content.entries()) {
                        if (part.type === "text" || part.type === "reasoning") {
                          if (part.type === "text") lastStepText += part.text;
                          if (part.text.length === 0) continue;
                          const id = `step:${evidence.usage.steps}:${index}`;
                          emit({ type: `${part.type}-start`, id } as ZocUIChunk);
                          emit({ type: `${part.type}-delta`, id, delta: part.text } as ZocUIChunk);
                          emit({ type: `${part.type}-end`, id } as ZocUIChunk);
                        } else if (part.type === "tool-call") {
                          emit({
                            type: "tool-input-available",
                            toolCallId: part.toolCallId,
                            toolName: part.toolName,
                            input: part.input,
                            ...(part.providerMetadata === undefined
                              ? {}
                              : { providerMetadata: part.providerMetadata }),
                            ...(part.dynamic === true ? { dynamic: true } : {}),
                          } as ZocUIChunk);
                          if (
                            part.toolName === COMPLETION_TOOL &&
                            !completedCalls.has(part.toolCallId)
                          )
                            emit({
                              type: "tool-output-available",
                              toolCallId: part.toolCallId,
                              output: { ok: true },
                            } as ZocUIChunk);
                        } else if (part.type === "tool-result") {
                          emit({
                            type: "tool-output-available",
                            toolCallId: part.toolCallId,
                            output: part.output,
                            ...(part.providerMetadata === undefined
                              ? {}
                              : { providerMetadata: part.providerMetadata }),
                            ...(part.preliminary === true ? { preliminary: true } : {}),
                          } as ZocUIChunk);
                        } else if (part.type === "tool-error") {
                          emit({
                            type: "tool-output-error",
                            toolCallId: part.toolCallId,
                            errorText:
                              part.error instanceof Error
                                ? part.error.message.slice(0, 2000)
                                : "The child tool failed.",
                            ...(part.providerMetadata === undefined
                              ? {}
                              : { providerMetadata: part.providerMetadata }),
                          } as ZocUIChunk);
                        }
                      }
                      evidence.usage.steps += 1;
                      evidence.usage.inputTokens += usage.inputTokens ?? 0;
                      evidence.usage.outputTokens += usage.outputTokens ?? 0;
                      writer.usage({
                        stepsUsed: evidence.usage.steps,
                        inputTokens: evidence.usage.inputTokens,
                        outputTokens: evidence.usage.outputTokens,
                        reasoningTokens: 0,
                        cachedInputTokens: 0,
                        contextLimit: options.maxContextTokens ?? 32000,
                        estimatedCostCents: null,
                        tokensPerSecond: null,
                        messagesInContext: 1,
                        sessionMessageCount: 1,
                        messagesOutOfWindow: 0,
                        summaryActive: false,
                      });
                      emit({ type: "finish-step" });
                      const driver = options.manager.driver(runId);
                      if (driver === null)
                        throw new Error("The subagent lost its durable runtime owner.");
                      await driver.checkpointNow();
                      binding.signal.throwIfAborted();
                    },
                    onStepFailure: (error) => {
                      stepFailure ??= { error };
                    },
                  });
                  const generated = await child.generate({
                    messages: [{ role: "user", content: input.task }],
                    abortSignal: binding.signal,
                  });
                  if (stepFailure !== null) throw (stepFailure as { error: unknown }).error;
                  assertProviderCompletion(generated.finishReason);
                  if (!evidence.declared) evidence.summary = generated.text.slice(0, 8000);
                  result = {
                    childRunId: runId,
                    summary: evidence.summary || "The subagent produced no summary.",
                    declared: evidence.declared,
                    steps: generated.steps.length,
                    inputTokens: generated.totalUsage.inputTokens ?? evidence.usage.inputTokens,
                    outputTokens: generated.totalUsage.outputTokens ?? evidence.usage.outputTokens,
                  };
                  if (lastStepText !== result.summary) {
                    emit({ type: "text-start", id: "summary" });
                    emit({ type: "text-delta", id: "summary", delta: result.summary });
                    emit({ type: "text-end", id: "summary" });
                  }
                  writer.usage({
                    stepsUsed: result.steps,
                    inputTokens: result.inputTokens,
                    outputTokens: result.outputTokens,
                    reasoningTokens: 0,
                    cachedInputTokens: 0,
                    contextLimit: options.maxContextTokens ?? 32000,
                    estimatedCostCents: null,
                    tokensPerSecond: null,
                    messagesInContext: 1,
                    sessionMessageCount: 1,
                    messagesOutOfWindow: 0,
                    summaryActive: false,
                  });
                  controller.enqueue({
                    type: "finish",
                    messageMetadata: {
                      ...metadata,
                      finishedAt: new Date().toISOString(),
                      inputTokens: result.inputTokens,
                      outputTokens: result.outputTokens,
                    },
                  });
                  writer.lifecycle({
                    state: "completed",
                    provider: options.provider,
                    model: options.modelId,
                  });
                } catch (error) {
                  const failure = classifyRunError(error);
                  writer.error(
                    failure.code === ErrorCode.BUDGET_EXCEEDED ||
                      failure.code === ErrorCode.TASK_TOKENIZER_UNAVAILABLE
                      ? { ...failure, retryable: false }
                      : {
                          code: "subagent_failed",
                          message: error instanceof Error ? error.message : "The subagent failed.",
                          details: null,
                          retryable: false,
                        },
                  );
                  writer.lifecycle({
                    state: binding.signal.aborted ? "cancelled" : "failed",
                    provider: options.provider,
                    model: options.modelId,
                  });
                } finally {
                  controller.close();
                }
              })();
            },
          });
        },
      });
      if (admitted.queuePosition !== null) progress("queued");
      const abortChild = () => options.manager.cancel(runId);
      options.signal?.addEventListener("abort", abortChild, { once: true });
      if (options.signal?.aborted) abortChild();
      const deadline = setTimeout(abortChild, Math.min(options.maxDurationMs ?? 120000, 120000));
      deadline.unref?.();
      const state = await admitted.driver.settled;
      clearTimeout(deadline);
      options.signal?.removeEventListener("abort", abortChild);
      try {
        await admitted.driver.persistenceSettled();
      } catch (error) {
        progress("failed");
        options.manager.cancel(options.parentRunId);
        throw error;
      }
      progress(state);
      if (result === null || state !== "completed")
        throw new Error(
          state === "cancelled"
            ? "The subagent was cancelled."
            : "The subagent failed before producing a result.",
        );
      const completed = result as ManagedSubagentResult;
      options.onUsage(completed);
      return completed;
    });
}
