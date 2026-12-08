/**
 * Provider registry and the single model resolver — zoc-agent-chat-rebuild
 * R6.2, R13.1, R13.4, R13.5, R13.6.
 *
 * Feature: zoc-agent-chat-rebuild, R6.2, R13.1, R13.4, R13.5, R13.6.
 *
 * Six adapters, matching what the retained Python `model_runtime.py` already
 * talks to: an OpenAI-compatible `/chat/completions` path for most providers,
 * Anthropic's native Messages API, and a local llama.cpp endpoint.
 *
 * **Every model choice goes through `resolveModel`.** That is the point of this
 * module rather than a convenience: M1 reads the user's selection, and M2's
 * routing policy and fallback chain become a policy object consulted *inside*
 * that one function. Without the single entry point, model selection would be
 * scattered across the run handler and the registry, and R27.5's "name the
 * original model, the fallback model, and the reason" would have no one place to
 * be emitted from.
 */

import { createAnthropic } from "@ai-sdk/anthropic";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createGroq } from "@ai-sdk/groq";
import { createOpenAI } from "@ai-sdk/openai";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { createXai } from "@ai-sdk/xai";
import { wrapLanguageModel, type LanguageModel } from "ai";
import { readFileSync } from "node:fs";
import {
  builtinProviderEndpoint,
  normalizeProviderEndpoint,
} from "@zoc-studio/shared-types/provider-endpoints";

import { ErrorCode, HttpError, envelope } from "../http/errors.ts";
import { healLocalToolCalls } from "../tools/heal-local-tool-calls.ts";

/** Hosts a local provider may be configured against (R13.5). */
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set([
  "127.0.0.1",
  "localhost",
  "::1",
  "[::1]",
  "0:0:0:0:0:0:0:1",
]);

/**
 * Where a llama.cpp server lives when nobody has said otherwise.
 *
 * A *default*, not a fact about the running server: ui-rebuild UR10.1 has
 * Desktop_Core ask the OS for a port per resident model, so 8080 now only
 * describes a server the user started by hand, or a browser preview with no
 * Desktop_Core behind it. `residentLocalBaseUrl` is consulted first.
 */
export const DEFAULT_LOCAL_BASE_URL = "http://127.0.0.1:8080/v1";

/** Desktop_Core's published llama.cpp runtime state, as much of it as matters here. */
interface PublishedLlamaState {
  readonly base_url?: unknown;
}

/**
 * The endpoint of the resident local model, as published by Desktop_Core.
 *
 * ui-rebuild UR10.1: the port is allocated by the OS per resident model, so a
 * request that carries no `baseUrl` cannot be answered from a constant. The
 * editor routes are the case that makes this necessary rather than merely
 * tidy — their bodies are `z.strictObject`s with no `baseUrl` field by
 * deliberate design (`editor-routes.ts`), so completion and inline-edit have no
 * way to name a port and would be pinned to 8080 for good.
 *
 * Read per call, never cached: the file is rewritten on every load, unload and
 * unexpected exit, and this process outlives all of them. `base_url` is absent
 * until a server reaches `Ready`, so "no endpoint" and "not ready yet" are the
 * same answer here, and both fall through to the default — which then fails as
 * unreachable, the honest outcome for a server that cannot answer.
 */
export function residentLocalBaseUrl(): string | null {
  const statePath = process.env.ZOC_STUDIO_LLAMACPP_STATE_PATH;
  if (statePath === undefined || statePath.length === 0) return null;
  let published: PublishedLlamaState;
  try {
    published = JSON.parse(readFileSync(statePath, "utf8")) as PublishedLlamaState;
  } catch {
    // No file yet, or one caught half-written: a Run is not the place to fail
    // over a missing status file.
    return null;
  }
  const base = published.base_url;
  if (typeof base !== "string" || base.length === 0) return null;
  // Desktop_Core reports the server's origin; the OpenAI-compatible paths hang
  // off `/v1`, matching `DEFAULT_LOCAL_BASE_URL`.
  return `${base.replace(/\/+$/, "")}/v1`;
}

/**
 * Refuse any non-loopback base URL, at configuration time.
 *
 * Configuration time, not request time: a local provider whose base URL points
 * off-box is a misconfiguration to reject before a single token of workspace
 * content is assembled into a prompt, not one to discover from a connect log
 * afterwards.
 */
export function assertLoopback(baseUrl: string): string {
  let parsed: URL;
  try {
    parsed = new URL(baseUrl);
  } catch {
    throw new HttpError(
      422,
      envelope(ErrorCode.INVALID_REQUEST, "The local model endpoint is not a valid URL."),
    );
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new HttpError(
      422,
      envelope(ErrorCode.INVALID_REQUEST, "The local model endpoint must use http or https."),
    );
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) {
    throw new HttpError(
      422,
      envelope(
        ErrorCode.INVALID_REQUEST,
        "A local model endpoint must be on this machine. Zoc AI refuses to send " +
          "workspace content to a remote host under a local provider.",
      ),
    );
  }
  return baseUrl;
}

/** What a provider needs in order to hand back a model. */
export interface ResolveOpts {
  readonly apiKey: string | null;
  readonly modelId: string;
  readonly baseUrl?: string | null;
  /** Request transport wrapped by Desktop_Core's central outbound policy. */
  readonly fetch?: typeof globalThis.fetch;
}

/**
 * Capability metadata the model picker and the gate both read.
 *
 * `search` is declared here in M1 with no M1 consumer, for the same reason the
 * wire union declares `SourcePart`: M2's provider-native search registers per
 * provider, and a flag added later would mean touching every entry again.
 */
export interface ProviderCapabilities {
  readonly tools: boolean;
  readonly vision: boolean;
  readonly reasoning: boolean;
  /** Provider-executed web search (R33). */
  readonly search: boolean;
}

export interface ProviderSpec {
  readonly id: string;
  readonly label: string;
  readonly requiresKey: boolean;
  readonly local: boolean;
  readonly capabilities: ProviderCapabilities;
  readonly resolve: (opts: ResolveOpts) => LanguageModel;
}

const CLOUD_DEFAULTS: ProviderCapabilities = {
  tools: true,
  vision: true,
  reasoning: false,
  search: false,
};

export const PROVIDERS: readonly ProviderSpec[] = Object.freeze([
  {
    id: "openai",
    label: "OpenAI",
    requiresKey: true,
    local: false,
    capabilities: { ...CLOUD_DEFAULTS, reasoning: true, search: true },
    resolve: ({ apiKey, modelId, baseUrl, fetch }) => {
      const provider = createOpenAI({
        apiKey: apiKey ?? undefined,
        baseURL: baseUrl ?? undefined,
        ...(fetch === undefined ? {} : { fetch }),
      });
      return baseUrl == null || baseUrl === builtinProviderEndpoint("openai")
        ? provider(modelId)
        : provider.chat(modelId);
    },
  },
  {
    id: "anthropic",
    label: "Anthropic",
    requiresKey: true,
    local: false,
    capabilities: { ...CLOUD_DEFAULTS, reasoning: true, search: true },
    // Native Messages API, not the compatibility shim — the same reason
    // `model_runtime.py` keeps `_anthropic_tools_messages` separate from
    // `_openai_tools_chat`. The shim loses tool-use blocks and extended
    // thinking, which are two of the three things this runtime is for.
    resolve: ({ apiKey, modelId, baseUrl, fetch }) =>
      createAnthropic({
        apiKey: apiKey ?? undefined,
        baseURL: baseUrl ?? undefined,
        ...(fetch === undefined ? {} : { fetch }),
      })(modelId),
  },
  {
    id: "google-ai-studio",
    label: "Google AI Studio",
    requiresKey: true,
    local: false,
    capabilities: { ...CLOUD_DEFAULTS, search: true },
    resolve: ({ apiKey, modelId, baseUrl, fetch }) =>
      createGoogleGenerativeAI({
        apiKey: apiKey ?? undefined,
        baseURL: baseUrl ?? undefined,
        ...(fetch === undefined ? {} : { fetch }),
      })(modelId),
  },
  {
    id: "groq",
    label: "Groq",
    requiresKey: true,
    local: false,
    // No server-side search facility (R33.2).
    capabilities: { ...CLOUD_DEFAULTS, vision: false },
    resolve: ({ apiKey, modelId, baseUrl, fetch }) =>
      createGroq({
        apiKey: apiKey ?? undefined,
        baseURL: baseUrl ?? undefined,
        ...(fetch === undefined ? {} : { fetch }),
      })(modelId),
  },
  {
    id: "xai",
    label: "xAI (Grok)",
    requiresKey: true,
    local: false,
    capabilities: { ...CLOUD_DEFAULTS },
    resolve: ({ apiKey, modelId, baseUrl, fetch }) =>
      createXai({
        apiKey: apiKey ?? undefined,
        baseURL: baseUrl ?? undefined,
        ...(fetch === undefined ? {} : { fetch }),
      })(modelId),
  },
  {
    id: "local-llamacpp",
    label: "Local (llama.cpp)",
    requiresKey: false,
    local: true,
    capabilities: { tools: true, vision: false, reasoning: false, search: false },
    // R13.4/R13.5: no key, and the baseURL is loopback-only, so no request can
    // leave the machine. The port comes from the request, else from what
    // Desktop_Core has published, else the well-known default (UR10.1).
    resolve: ({ baseUrl, modelId, fetch }) =>
      // Wrapped, and only here. A 30B quant that writes `<tool_call>{…}` into the text stream instead of
      // returning a `tool_calls` array produces no tool call at all through `@ai-sdk/openai-compatible`
      // — the loop sees prose and stops stepping while the model narrates an action it never took.
      // `healLocalToolCalls` reads those dialects back into real `tool-call` parts. It defers entirely to
      // a provider that got it right, so a template whose grammar llama-server recognises is untouched.
      //
      // Not applied to the hosted providers: they return well-formed calls, and a middleware that could
      // synthesise one from prose is a liability on a path that never needs it.
      wrapLanguageModel({
        model: createOpenAICompatible({
          name: "local-llamacpp",
          includeUsage: true,
          baseURL: assertLoopback(baseUrl ?? residentLocalBaseUrl() ?? DEFAULT_LOCAL_BASE_URL),
          ...(fetch === undefined ? {} : { fetch }),
        })(modelId),
        middleware: healLocalToolCalls(),
      }),
  },
]);

const BY_ID: ReadonlyMap<string, ProviderSpec> = new Map(PROVIDERS.map((spec) => [spec.id, spec]));

export function providerSpec(providerId: string): ProviderSpec {
  const spec = BY_ID.get(providerId);
  if (spec === undefined) {
    throw HttpError.notFound(
      ErrorCode.MODEL_NOT_FOUND,
      "That provider is not one Zoc AI knows about.",
    );
  }
  return spec;
}

export function isLocalProvider(providerId: string): boolean {
  return BY_ID.get(providerId)?.local ?? false;
}

/** The model reference a run request carries. */
export interface ModelRef {
  readonly provider: string;
  readonly modelId: string;
  readonly baseUrl?: string | null;
}

function openAICompatibleSpec(id: string, label: string): ProviderSpec {
  return {
    id,
    label,
    requiresKey: true,
    local: false,
    capabilities: { tools: true, vision: false, reasoning: false, search: false },
    resolve: ({ apiKey, modelId, baseUrl, fetch }) =>
      createOpenAICompatible({
        name: id,
        baseURL: baseUrl!,
        apiKey: apiKey ?? undefined,
        ...(fetch === undefined ? {} : { fetch }),
      })(modelId),
  };
}

/** The configured URL is also the credential scope. Google uses its native API at the shipped URL. */
export function cloudProviderEndpoint(ref: ModelRef): string {
  const endpoint = normalizeProviderEndpoint(
    ref.baseUrl ?? builtinProviderEndpoint(ref.provider) ?? "",
  );
  if (endpoint === null) {
    throw HttpError.unprocessable(
      "Configure a valid HTTPS provider base URL in Settings. HTTP is available for loopback endpoints.",
    );
  }
  return endpoint;
}

export function providerSpecFor(ref: ModelRef): ProviderSpec {
  if (!BY_ID.has(ref.provider) && /^custom-[a-z0-9-]{1,121}$/u.test(ref.provider)) {
    return openAICompatibleSpec(ref.provider, "This custom provider");
  }
  return providerSpec(ref.provider);
}

function fetchWithinEndpoint(endpoint: string, transport: typeof fetch): typeof fetch {
  const base = new URL(endpoint);
  const prefix = base.pathname.replace(/\/$/u, "") + "/";
  return async (input, init) => {
    const destination = new URL(input instanceof Request ? input.url : String(input));
    if (
      destination.origin !== base.origin ||
      !destination.pathname.startsWith(prefix) ||
      destination.username ||
      destination.password
    ) {
      throw HttpError.conflict(
        ErrorCode.INVALID_REQUEST,
        "The provider request left its configured endpoint.",
      );
    }
    return transport(input, { ...init, redirect: "error" });
  };
}

/** Runtime-owned model order. An empty chain means "use the requested model". */
export interface ModelRoutingPolicy {
  readonly chain: readonly ModelRef[];
  /** Optional health snapshot used for pre-dispatch routing. Missing entries are available. */
  readonly available?: Readonly<Record<string, boolean>>;
}

export function modelRefKey(ref: Pick<ModelRef, "provider" | "modelId">): string {
  return `${ref.provider}\0${ref.modelId}`;
}

/** Policy order with duplicates removed; the request is the no-policy fallback. */
export function routingChainFor(model: ModelRef, policy?: ModelRoutingPolicy | null): ModelRef[] {
  const source =
    policy === undefined || policy === null || policy.chain.length === 0 ? [model] : policy.chain;
  const seen = new Set<string>();
  const chain: ModelRef[] = [];
  for (const candidate of source) {
    const key = modelRefKey(candidate);
    if (seen.has(key)) continue;
    seen.add(key);
    chain.push(candidate);
  }
  return chain.length > 0 ? chain : [model];
}

export interface ResolvedModel {
  readonly model: LanguageModel;
  readonly spec: ProviderSpec;
  readonly modelId: string;
  readonly ref: ModelRef;
  readonly providerSearch: boolean;
  /**
   * Set when a routing policy chose a different model than the request asked
   * for, so R27.5's "name the original, the fallback, and the reason" has
   * somewhere to read from. Always null in M1, where the resolver honours the
   * user's selection exactly.
   */
  readonly substitutedFor: { readonly modelId: string; readonly reason: string } | null;
}

/**
 * The single place a model is chosen.
 *
 * `apiKey` is passed in rather than resolved here on purpose: key resolution has
 * its own module with its own redaction discipline (`keys.ts`), and a resolver
 * that fetched credentials would make every model-selection test need a secret
 * source.
 */
export function resolveModel(request: {
  readonly model: ModelRef;
  readonly apiKey: string | null;
  readonly policy?: ModelRoutingPolicy | null;
  /** Keys for policy candidates on providers other than the requested one. */
  readonly apiKeys?: Readonly<Record<string, string | null | undefined>>;
  /** Shared policy-wrapped transport for every candidate provider. */
  readonly fetch?: typeof globalThis.fetch;
  /** Candidate-specific transport keeps local model identity pinned through routing. */
  readonly fetchForModel?: (model: ModelRef) => typeof globalThis.fetch;
}): ResolvedModel {
  const candidates = routingChainFor(request.model, request.policy);
  let lastUnavailable: HttpError | null = null;

  for (const candidate of candidates) {
    if (request.policy?.available?.[modelRefKey(candidate)] === false) continue;
    const spec = providerSpecFor(candidate);
    const endpoint = spec.local ? null : cloudProviderEndpoint(candidate);
    const apiKey =
      candidate.provider === request.model.provider
        ? request.apiKey
        : (request.apiKeys?.[candidate.provider] ?? null);

    if (spec.requiresKey && (apiKey === null || apiKey.length === 0)) {
      lastUnavailable = new HttpError(
        400,
        envelope(
          ErrorCode.NO_KEY_CONFIGURED,
          `${spec.label} needs an API key for this endpoint. Add one in Settings.`,
        ),
      );
      // The explicitly requested model keeps the original immediate refusal.
      if (request.policy === undefined || request.policy === null) throw lastUnavailable;
      continue;
    }

    try {
      const transport = request.fetchForModel?.(candidate) ?? request.fetch;
      const shipped = endpoint === builtinProviderEndpoint(spec.id);
      const google = spec.id === "google-ai-studio";
      const adapter = google && !shipped ? openAICompatibleSpec(spec.id, spec.label) : spec;
      const baseUrl = google && shipped ? endpoint?.replace(/\/openai$/u, "") : endpoint;
      const fetch = baseUrl == null
        ? transport
        : fetchWithinEndpoint(baseUrl, transport ?? globalThis.fetch);
      const model = adapter.resolve({
        apiKey,
        modelId: candidate.modelId,
        baseUrl: baseUrl ?? candidate.baseUrl ?? null,
        ...(fetch === undefined ? {} : { fetch }),
      });

      return {
        model,
        spec,
        modelId: candidate.modelId,
        ref: endpoint === null ? candidate : { ...candidate, baseUrl: endpoint },
        providerSearch: shipped && spec.capabilities.search,
        substitutedFor:
          modelRefKey(candidate) === modelRefKey(request.model)
            ? null
            : {
                modelId: request.model.modelId,
                reason: "The configured routing policy selected the first available model.",
              },
      };
    } catch (cause) {
      if (cause instanceof HttpError) lastUnavailable = cause;
      else throw cause;
    }
  }

  if (lastUnavailable !== null && candidates.length === 1) throw lastUnavailable;
  throw new HttpError(
    503,
    envelope(
      ErrorCode.MODEL_UNAVAILABLE,
      "No model in the configured routing chain is available.",
      {
        retryable: true,
      },
    ),
  );
}

export interface ModelFallbackNotice {
  readonly original: ModelRef;
  readonly fallback: ModelRef;
  readonly reason: string;
}

export class ModelRoutingExhaustedError extends Error {
  readonly code = ErrorCode.MODEL_UNAVAILABLE;
  readonly causeFailure: unknown;

  constructor(causeFailure: unknown) {
    super("No model in the configured routing chain is available.");
    this.causeFailure = causeFailure;
    this.name = "ModelRoutingExhaustedError";
  }
}

export function isFallbackFailureCode(code: string): boolean {
  return new Set<string>([
    ErrorCode.PROVIDER_RATE_LIMITED,
    ErrorCode.MODEL_UNAVAILABLE,
    ErrorCode.MODEL_NOT_READY,
    ErrorCode.LOCAL_ENDPOINT_UNREACHABLE,
  ]).has(code);
}

/** Execute in policy order, notifying before each retry and normalising exhaustion. */
export async function executeModelChain<T>(options: {
  readonly chain: readonly ModelRef[];
  attempt(model: ModelRef): Promise<T>;
  classify(error: unknown, model: ModelRef): { readonly code: string; readonly message: string };
  onFallback?(notice: ModelFallbackNotice): void;
}): Promise<{ readonly value: T; readonly selected: ModelRef }> {
  let lastFailure: unknown = null;
  for (let index = 0; index < options.chain.length; index += 1) {
    const model = options.chain[index] as ModelRef;
    try {
      return { value: await options.attempt(model), selected: model };
    } catch (failure) {
      lastFailure = failure;
      const classified = options.classify(failure, model);
      const fallback = options.chain[index + 1];
      if (!isFallbackFailureCode(classified.code) || fallback === undefined) {
        if (isFallbackFailureCode(classified.code)) throw new ModelRoutingExhaustedError(failure);
        throw failure;
      }
      options.onFallback?.({ original: model, fallback, reason: classified.message });
    }
  }
  throw new ModelRoutingExhaustedError(lastFailure);
}

/** Public catalogue shape for `GET /v1/providers`. Carries no credential. */
export function providerCatalogue(): ReadonlyArray<{
  id: string;
  label: string;
  requiresKey: boolean;
  local: boolean;
  capabilities: ProviderCapabilities;
}> {
  return PROVIDERS.map(({ id, label, requiresKey, local, capabilities }) => ({
    id,
    label,
    requiresKey,
    local,
    capabilities,
  }));
}
