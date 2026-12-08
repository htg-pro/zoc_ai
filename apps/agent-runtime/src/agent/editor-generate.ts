/**
 * The editor routes' generator — zoc-agent-chat-rebuild R6.2, R7.8, R13.5, task 22.11's prerequisite.
 *
 * Feature: zoc-agent-chat-rebuild, task 22.11 (R6.2, R7.8, R13.5).
 *
 * `/v1/completions` and `/v1/inline-edit` were ported at 9.7 with their generator left as a throwing
 * stub, and the stub's stated reason was that "a real generator needs a selected model for the editor,
 * which is app state the runtime is not given". That reason does not hold: both body schemas carry
 * `provider` and `model` (`editor-routes.ts`'s `modelSelection`), so the request names the model and only
 * the *credential* is withheld — which is exactly the split R7.8 asks for. The runtime resolves the key
 * itself, from the same vault and through the same module a Run uses.
 *
 * So this closes the gap rather than working around it. Without it, 22.11 and 22.12 would repoint two
 * working Gateway clients at a runtime that answers every request with one empty `done`, and editor
 * autocomplete and ⌘K would silently stop working — a regression dressed as a migration, and an
 * especially quiet one because both routes fail quiet by contract.
 *
 * ## What a missing selection does, and why that is still a throw
 *
 * A request with no provider, or with `mock`, has no model to ask. Throwing hands the route its
 * fail-quiet path: one `done`, no completion, no toast. That is the correct behaviour for an editor with
 * nothing configured, and it is what the previous stub did for *every* request.
 *
 * ## Why the key is resolved per request rather than held
 *
 * `keys.ts`'s discipline is that a resolved key lives in a local binding for the length of one operation
 * and is never assigned to module scope (5.2). An editor generator that cached one would be the one place
 * in the runtime holding a credential across requests, and it would do so for the component called on
 * every keystroke.
 */

import { streamText } from "ai";

import { fetchWithProviderKey, resolveKey, type SecretSource } from "../providers/keys.ts";
import { isLocalProvider, resolveModel, type ModelRef } from "../providers/registry.ts";
import type { EditorGenerateRequest } from "../http/editor-routes.ts";
import {
  modelFetchThrough,
  qualifyLocalModelStatus,
  type ModelQualifier,
} from "./task-model-qualification.ts";
import { ProviderDrainTracker } from "./provider-drain.ts";

/** Providers that name no real model, so there is nothing to ask. */
const UNCONFIGURED = new Set(["", "mock"]);

export interface EditorGeneratorDeps {
  readonly secrets: SecretSource;
  /**
   * The policy-checked provider transport (`providerFetchThrough`) — ui-rebuild UR8.1,
   * task 12.6.
   *
   * Optional in the type and supplied by `composition.ts`, matching `aux-generate.ts`. It
   * was missing here until 12.6's release audit, and the consequence was specific: with
   * offline mode on, a Run refused a cloud model and ghost text on the same model did not.
   * Autocomplete is the highest-frequency provider call in the app, so it was also the
   * loudest way to leave the machine.
   */
  readonly fetch?: typeof globalThis.fetch;
  /** Injected in tests, so the generator is assertable without a provider. */
  readonly streamImpl?: typeof streamText;
  readonly qualifyModel?: ModelQualifier;
  readonly cloudFetch?: typeof globalThis.fetch;
  readonly acquireSlot?: (providerId: string, signal: AbortSignal) => Promise<() => void>;
}

function editorModelSelection(
  selection: Pick<EditorGenerateRequest, "provider" | "modelId" | "baseUrl">,
): ModelRef {
  const provider = (selection.provider ?? "").trim();
  const modelId = (selection.modelId ?? "").trim();
  if (UNCONFIGURED.has(provider) || modelId.length === 0)
    throw new Error("No editor model is selected.");
  if (selection.baseUrl != null && !isLocalProvider(provider))
    throw new Error("Custom cloud editor endpoints are unsupported.");
  return {
    provider,
    modelId,
    ...(selection.baseUrl == null ? {} : { baseUrl: selection.baseUrl }),
  };
}

export async function qualifyEditorSelection(
  selection: Pick<EditorGenerateRequest, "provider" | "modelId" | "baseUrl">,
  qualify: ModelQualifier,
): Promise<ModelRef> {
  return qualify(editorModelSelection(selection));
}
/**
 * Build the `generate` port `registerEditorRoutes` takes.
 *
 * Returns an async iterable rather than a stream for the reason the port documents: the routes are
 * testable with a generator function and no provider.
 */
export function createEditorGenerator(
  deps: EditorGeneratorDeps,
): (request: EditorGenerateRequest) => AsyncIterable<string> {
  const stream = deps.streamImpl ?? streamText;
  const qualify = deps.qualifyModel ?? ((model) => qualifyLocalModelStatus(model, null));

  return function generate(request: EditorGenerateRequest): AsyncIterable<string> {
    return (async function* run() {
      request.signal.throwIfAborted();
      const submitted = editorModelSelection(request);
      const release = await deps.acquireSlot?.(submitted.provider, request.signal);
      const providerDrain = new ProviderDrainTracker(deps.fetch ?? globalThis.fetch);
      try {
        request.signal.throwIfAborted();
        // A queued request cannot use a port that was reused while it waited.
        const selected = await qualify(submitted, request.signal);
        const apiKey = await resolveKey(selected, deps.secrets);
        request.signal.throwIfAborted();
        const resolved = resolveModel({
          model: selected,
          apiKey,
          fetch: isLocalProvider(selected.provider)
            ? modelFetchThrough(selected, providerDrain.fetch, qualify)
            : fetchWithProviderKey(
                selected, apiKey, deps.secrets,
                deps.cloudFetch === undefined ? providerDrain.fetch : providerDrain.track(deps.cloudFetch),
              ),
        });

        const result = stream({
          model: resolved.model,
          prompt: request.prompt,
          temperature: request.temperature,
          maxOutputTokens: request.maxOutputTokens,
          ...(request.stopSequences.length === 0
            ? {}
            : { stopSequences: [...request.stopSequences] }),
          abortSignal: request.signal,
        });

        for await (const delta of result.textStream) {
          // Abort suppresses editor output while the provider stream drains. The
          // shared inference lease remains held until the stream actually ends.
          if (request.signal.aborted) continue;
          yield delta;
        }
      } finally {
        await providerDrain.drained();
        release?.();
      }
    })();
  };
}
