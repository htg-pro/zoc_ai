/**
 * The auxiliary generator: one routed, timed, non-streaming model call — ui-rebuild
 * UR10.2, UR10.3, task 11.8.
 *
 * Feature: zoc-agent-chat-rebuild, ui-rebuild task 11.8 (UR10.2, UR10.3).
 *
 * Summarisation and commit-message generation are the two classes UR10.2 names
 * besides the reasoning loop, and they have the same shape: a prompt in, one whole
 * string out, no tools, no streaming, nobody watching it arrive. So they share one
 * generator rather than growing one each.
 *
 * **Routing happens in here, not at the call sites.** A caller passes the model the
 * Session selected and the class of work; {@link routeTask} decides the rest. That
 * is deliberate — a policy a caller can bypass by resolving its own model is a
 * policy that documents an intention rather than enforcing one, and there would be
 * no single place to measure UR10.3's duration.
 *
 * **Why the duration is measured here.** It is the only honest place. Wall time
 * around the provider call is what "how long it took" means to the user, and it
 * includes the queueing and retries the SDK does on their behalf; anything derived
 * later from part timestamps would be measuring the transcript instead.
 *
 * Key resolution follows `editor-generate.ts` exactly: per call, into a local
 * binding, never module scope (5.2).
 */

import { generateText } from "ai";

import { fetchWithProviderKey, resolveKey, type SecretSource } from "../providers/keys.ts";
import { isLocalProvider, resolveModel } from "../providers/registry.ts";
import type { ModelRef } from "../providers/registry.ts";
import {
  routeTask,
  type RoutingReason,
  type TaskClass,
  type TaskRoutingInputs,
} from "../providers/task-routing.ts";
import type { HistoryMessage } from "./compaction.ts";
import { modelFetchThrough, type ModelQualifier } from "./task-model-qualification.ts";

/** Providers that name no real model, so there is nothing to ask. */
const UNCONFIGURED = new Set(["", "mock"]);

/** Bounded so an auxiliary task cannot outspend the answer it is helping with. */
export const COMMIT_MESSAGE_MAX_TOKENS = 256;

export const SUMMARISE_SYSTEM =
  "You are compacting a coding session's history so the conversation can continue " +
  "in a smaller context. Write a dense summary in plain prose: what the user " +
  "asked for, what was decided and why, which files and symbols were changed, and " +
  "what remains unfinished. Keep identifiers, paths and commands verbatim. Do not " +
  "add commentary about summarising.";

export const COMMIT_MESSAGE_SYSTEM =
  "You write git commit messages. Reply with ONLY the message: a subject line in " +
  "the imperative mood, at most 72 characters, then a blank line and a short body " +
  "explaining why the change was made. No markdown fences, no diff, no preamble.";

export function buildSummarisePrompt(input: {
  readonly messages: readonly HistoryMessage[];
  readonly previousSummary: string | null;
}): string {
  const transcript = input.messages
    .map((message) => `<${message.role}>\n${message.text}\n</${message.role}>`)
    .join("\n\n");
  return input.previousSummary === null
    ? transcript
    : `Summary of earlier turns:\n${input.previousSummary}\n\n${transcript}`;
}

export function buildCommitMessagePrompt(input: {
  readonly diff: string;
  readonly branch?: string | null;
}): string {
  const where = input.branch === null || input.branch === undefined ? "" : ` on ${input.branch}`;
  return `Staged changes${where}:\n\n${input.diff}`;
}

export interface AuxTaskRequest {
  readonly taskClass: TaskClass;
  /** The model the Session is configured to use — the routing input, not the target. */
  readonly selected: ModelRef;
  readonly pins?: TaskRoutingInputs["pins"];
  readonly system: string;
  readonly prompt: string;
  readonly maxOutputTokens?: number;
  readonly signal?: AbortSignal;
}

/** What UR10.3's surfaces render: which model ran it, and how long it took. */
export interface AuxTaskResult {
  readonly text: string;
  readonly provider: string;
  readonly modelId: string;
  readonly reason: RoutingReason;
  readonly durationMs: number;
  readonly usage: { readonly inputTokens: number; readonly outputTokens: number } | null;
}

export interface AuxGeneratorDeps {
  readonly secrets: SecretSource;
  /**
   * The policy-checked provider transport (`providerFetchThrough`).
   *
   * Passed rather than omitted because an auxiliary call is still a provider call:
   * without it a summarisation on a cloud model would reach the network with no
   * destination check, which is the one thing UR8.7 guarantees cannot happen.
   */
  readonly fetch?: typeof globalThis.fetch;
  readonly cloudFetch?: typeof globalThis.fetch;
  readonly qualifyModel?: ModelQualifier;
  /** Injected in tests, so the generator is assertable without a provider. */
  readonly generateImpl?: typeof generateText;
  /** Monotonic clock. `performance.now` rather than `Date.now`: this is a duration. */
  readonly now?: () => number;
}

export type AuxGenerate = (request: AuxTaskRequest) => Promise<AuxTaskResult>;

export function createAuxGenerator(deps: AuxGeneratorDeps): AuxGenerate {
  const generate = deps.generateImpl ?? generateText;
  const clock = deps.now ?? (() => performance.now());

  return async function auxGenerate(request: AuxTaskRequest): Promise<AuxTaskResult> {
    const route = routeTask(request.taskClass, {
      selected: request.selected,
      ...(request.pins === undefined ? {} : { pins: request.pins }),
    });
    if (UNCONFIGURED.has(route.model.provider) || route.model.modelId.length === 0) {
      throw new Error(`No model is configured for ${request.taskClass}.`);
    }

    const selected =
      deps.qualifyModel === undefined
        ? route.model
        : await deps.qualifyModel(route.model, request.signal);
    request.signal?.throwIfAborted();
    const apiKey = await resolveKey(selected, deps.secrets);
    const fetchProvider = isLocalProvider(selected.provider)
      ? deps.qualifyModel === undefined
        ? deps.fetch
        : modelFetchThrough(selected, deps.fetch ?? globalThis.fetch, deps.qualifyModel)
      : fetchWithProviderKey(selected, apiKey, deps.secrets, deps.cloudFetch ?? deps.fetch ?? globalThis.fetch);
    const resolved = resolveModel({
      model: selected,
      apiKey,
      ...(fetchProvider === undefined ? {} : { fetch: fetchProvider }),
    });

    const startedAt = clock();
    const result = await generate({
      model: resolved.model,
      system: request.system,
      prompt: request.prompt,
      ...(request.maxOutputTokens === undefined
        ? {}
        : { maxOutputTokens: request.maxOutputTokens }),
      ...(request.signal === undefined ? {} : { abortSignal: request.signal }),
    });
    // Rounded and floored at zero so a fake clock in a test cannot produce a
    // negative duration that then renders as "-0ms" on the surface.
    const durationMs = Math.max(0, Math.round(clock() - startedAt));

    return {
      text: result.text.trim(),
      provider: resolved.spec.id,
      modelId: resolved.modelId,
      reason: route.reason,
      durationMs,
      usage:
        result.usage === undefined
          ? null
          : {
              inputTokens: result.usage.inputTokens ?? 0,
              outputTokens: result.usage.outputTokens ?? 0,
            },
    };
  };
}
