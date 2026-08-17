/**
 * The composition root — zoc-agent-chat-rebuild §10's checkpoint.
 *
 * Feature: zoc-agent-chat-rebuild, task 10.
 *
 * Everything §5 through §9 built, wired into one route table. Nothing here decides
 * policy or holds behaviour: it constructs the objects, hands each route module its
 * deps, and answers `buildRoutes`. That is deliberate and it is why this file is late
 * — the modules were written against ports precisely so that this could be the only
 * place that knows they all exist.
 *
 * **Why it exists as a separate module rather than inside `main.ts`.** `main.ts` owns
 * the process: the port line, the token scrub, the throw-to-envelope conversion. It
 * takes `route` as an option so the handshake test can drive admission without a
 * provider, and folding thirty constructions into it would make that seam a lie. So
 * `main.ts` calls `defaultRoute` and this file builds the rest.
 *
 * **One Run's objects are per-Run, and that is most of the work below.** A Run needs
 * its own approval registry, grant ledger, audit log, plan approval state, permission
 * gate, tool registry, and writer — because each of those is scoped to the Run by a
 * requirement: grants expire with it (R11.7), plan approval is never inherited
 * (R32.9), and the gate closes over the writer that numbers parts in this Run's `seq`
 * space (R7.7). The only things that outlive a Run are the store, the Slot manager,
 * the audit log, and the completion cache.
 *
 * ## The history gap, closed
 *
 * This header used to record a gap: the design has the runtime **rehydrate history
 * from Workspace_Services** so a 500-message Session does not re-upload every turn
 * (design.md:1337), and that endpoint did not exist. `SessionRegistry` held
 * `Session` metadata in a dict with no transcript, `listMessages` would have 404'd,
 * and the consequences were exact — every Run single-turn, compaction never
 * triggering, `messagesOutOfWindow` reading 0.
 *
 * The endpoint exists now: `GET`/`PUT /v1/sessions/{id}/messages` over a durable
 * per-Session store (`zocai_gateway/transcripts.py`). {@link RuntimeDeps.loadTranscript}
 * defaults to it, `transcript-history.ts` converts in both directions, and
 * `RunContext.persistence` is supplied, so a completed Run is written down instead
 * of being read once and lost. A test still injects its own port and gets its own
 * history with no sidecar in sight.
 *
 * What a read failure costs is stated where it is handled rather than here: the
 * Run starts single-turn and says so in the log. A *write* failure costs the
 * transcript and not the answer — the alternative, failing a Run because a
 * restarting sidecar refused a write, would lose something the user already read.
 */

import { createHash } from "node:crypto";

import {
  streamRun,
  type RunBinding,
  type RunContext,
  type RunModelCandidate,
  type ZocUIMessage,
} from "./agent/build-agent.ts";
import { createEditorGenerator } from "./agent/editor-generate.ts";
import {
  buildCommitMessagePrompt,
  buildSummarisePrompt,
  COMMIT_MESSAGE_MAX_TOKENS,
  COMMIT_MESSAGE_SYSTEM,
  createAuxGenerator,
  SUMMARISE_SYSTEM,
  type AuxGenerate,
} from "./agent/aux-generate.ts";
import { CompletionCache } from "./agent/editor-inference.ts";
import { createRunErrorClassifier } from "./agent/error-taxonomy.ts";
import { createTokenRateMeter } from "./agent/token-rate.ts";
import { RunManager, type OpenRunStream } from "./agent/run-driver.ts";
import { RunStore, SlotManager } from "./agent/run-store.ts";
import { assembleInstructions, discoverRulesVia } from "./agent/system-instructions.ts";
import type { AssembledRequest, HistoryMessage } from "./agent/compaction.ts";
import { pinFrom } from "./agent/compaction.ts";
import {
  compactionPartsFrom,
  createTranscriptHistory,
  historyFrom,
} from "./agent/transcript-history.ts";
import { registerApiRoutes, type ApiDeps } from "./http/api.ts";
import { ErrorCode, HttpError } from "./http/errors.ts";
import { buildRoutes } from "./http/routes.ts";
import type { RunRequest } from "./http/run-routes.ts";
import { McpControl } from "./mcp/control.ts";
import { createApprovalRegistry, type ApprovalRegistry } from "./permissions/approvals.ts";
import {
  authorizeProviderExecutedTool,
  createAuditLog,
  createGate,
  createGrantLedger,
} from "./permissions/gate.ts";
import { createPlanGate } from "./permissions/plan-gate.ts";
import { DEFAULT_PERMISSION_CONFIG } from "./permissions/engine.ts";
import { resolveKey, secretSourceFromEnv } from "./providers/keys.ts";
import { contextWindowFor } from "./providers/models.ts";
import {
  modelRefKey,
  isLocalProvider,
  resolveModel,
  routingChainFor,
  type ModelRef,
  type ModelRoutingPolicy,
} from "./providers/registry.ts";
import { estimateCostCentsFor } from "./providers/pricing.ts";
import { routeTask } from "./providers/task-routing.ts";
import { buildToolDescriptors, type ToolDescriptor } from "./tools/registry.ts";
import { WEB_SEARCH_PERMISSION_TOOL } from "./tools/web-search.ts";
import { createProposePlanTool } from "./tools/plan.ts";
import { workspaceClientFromEnv, type WorkspaceClient } from "./tools/workspace-client.ts";
import type { RuntimeEnv } from "./main.ts";
import type { RunWriter } from "./agent/writer.ts";

/**
 * A Session's stored transcript, oldest first, excluding the turn being submitted.
 *
 * The port the missing endpoint would fill, now filled. It answers the *stored
 * records* rather than flattened history because one read has to serve two
 * derivations — the prior turns (`historyFrom`) and the compaction pin
 * (`pinFrom` over `compactionPartsFrom`) — and reading twice would let a Run
 * assemble its messages from one snapshot and its pin from another.
 *
 * Records are `unknown` on purpose: they are AI SDK `UIMessage` documents, whose
 * part union belongs to the Chat_Surface. `transcript-history.ts` is the one
 * module that interprets them.
 */
export type LoadTranscript = (sessionId: string) => Promise<readonly unknown[]>;

export interface RuntimeDeps {
  readonly env: RuntimeEnv;
  /** Injectable policy/workspace transport for integration tests. */
  readonly workspace?: WorkspaceClient;
  /**
   * Prior turns. Defaults to the Workspace_Services transcript store; a test
   * supplies its own so a Run can be driven with history and without a sidecar.
   */
  readonly loadTranscript?: LoadTranscript;
  /** Injectable for tests. */
  readonly fetchImpl?: typeof fetch;
  /** Provider transport below Desktop_Core's destination check; injectable for enforcement tests. */
  readonly providerFetchImpl?: typeof fetch;
  readonly slots?: SlotManager;
  readonly now?: () => Date;
  /** Process-level routing order; absent means the user's selected model only. */
  readonly routingPolicy?: ModelRoutingPolicy | null;
  /**
   * The routed auxiliary generator (UR10.2). Defaults to a real one over the
   * vault; a test supplies its own so the summarisation route can be asserted
   * without a provider.
   */
  readonly auxGenerate?: AuxGenerate;
}

/** Everything one Run needs that is scoped to that Run alone. */
interface RunScope {
  readonly approvals: ApprovalRegistry;
  readonly descriptors: readonly ToolDescriptor[];
  readonly providerTools: NonNullable<RunBinding["providerTools"]>;
}

function envForcesOffline(value: string | undefined): boolean {
  return (
    value !== undefined &&
    ["1", "true", "yes", "on", "offline"].includes(value.trim().toLowerCase())
  );
}

/**
 * The live offline decision for one egress-sensitive moment.
 *
 * Exported for the UR8 gate test (task 10.4), which drives the real function against a stand-in
 * Desktop_Core rather than a boolean: the fallback below is the half that a stub cannot check, and
 * it is the half that fails open if it is wrong.
 *
 * A bridge that cannot answer falls back to `ZOC_OFFLINE`, not to "online". The renderer's toggle
 * lives in Desktop_Core and an unreachable bridge means the supervisor is restarting, which is
 * exactly when a fail-open would perform the egress the user switched off.
 */
export async function effectiveOffline(workspace: WorkspaceClient): Promise<boolean> {
  const status = await workspace.offlineStatus();
  return status.ok ? status.value.enabled : envForcesOffline(process.env.ZOC_OFFLINE);
}

function requestUrl(input: Parameters<typeof fetch>[0]): string {
  if (typeof input === "string") return input;
  if (input instanceof URL) return input.toString();
  return input.url;
}

/**
 * `net_guard.rs`'s allow-list, for the one moment that gate cannot be consulted.
 *
 * Not a second policy: the Rust side is still the only thing that decides while it is reachable.
 * This is the fallback below, and a fallback has to be local by construction.
 */
function loopbackUrl(raw: string): boolean {
  try {
    // Bracketed IPv6 and a fully-qualified trailing dot, both normalised the way
    // `loopback_host` does — `localhost.evil.example` is not loopback either way.
    const host = new URL(raw).hostname
      .replace(/^\[|]$/g, "")
      .replace(/\.$/, "")
      .toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

function offlineRefusal(code: string, message: string): Error & { code: string } {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  return error;
}

/**
 * Every provider request asks Desktop_Core about its exact destination immediately before fetch.
 *
 * ## An unreachable bridge is not a refusal
 *
 * `checkNetwork` returns one shape for two different facts. `offline` is the gate having decided,
 * and that is final. Anything else — `workspace_unavailable` — means the bridge could not answer,
 * which happens at boot before the handshake and for the moment a supervisor takes to restart.
 * Treating that as a refusal took every **local** model down with the bridge: a loopback
 * completion that needs no network at all failed because the policy service was still starting.
 * That is what `composition.integration.test.ts`'s Slot admission case caught — four Runs against
 * `127.0.0.1:8080` all died on their first token, so no Slot was ever held long enough to queue
 * the fourth.
 *
 * So the fallback is the same one {@link effectiveOffline} uses, applied here: the environment,
 * and loopback regardless. That keeps UR8.7's guarantee — a process launched with `ZOC_OFFLINE`
 * cannot reach a cloud provider even with the bridge down — without inventing a second policy for
 * the case the gate is merely late.
 */
export function providerFetchThrough(
  workspace: WorkspaceClient,
  fetchImpl: typeof fetch = fetch,
): typeof fetch {
  return async (input, init) => {
    const url = requestUrl(input);
    const verdict = await workspace.checkNetwork(url);
    if (!verdict.ok) {
      if (verdict.code === ErrorCode.OFFLINE) throw offlineRefusal(verdict.code, verdict.message);
      if (envForcesOffline(process.env.ZOC_OFFLINE) && !loopbackUrl(url)) {
        throw offlineRefusal(
          ErrorCode.OFFLINE,
          `Offline mode is enforced by ZOC_OFFLINE for this process, so ${url} is unavailable.`,
        );
      }
    }
    return fetchImpl(input, init);
  };
}

/**
 * Build one Run's gate, tool registry, and approval registry over its writer.
 *
 * Called from inside `streamRun`'s `bind`, which is the only moment the writer exists —
 * and the gate has to close over it, because a refusal and an approval request are both
 * Message_Parts in this Run's `seq` space.
 *
 * The plan gate and the tool gate share one `planApproval` object by reference. That is
 * the mechanism, not an accident: the plan gate flips `approved` when the user accepts,
 * and Table A reads the same field on the next tool call, so approving a plan widens
 * what the Run may do without anything being re-registered (R32.9).
 */
function bindRun(
  writer: RunWriter,
  options: {
    readonly runId: string;
    readonly modelId: string;
    readonly promptHash: string;
    readonly submittedAt: string;
    readonly sessionId: string;
    readonly mode: RunRequest["mode"];
    readonly permissionMode: RunRequest["permissionMode"];
    readonly workspace: WorkspaceClient;
    readonly workspaceRoot: string;
    readonly audit: ReturnType<typeof createAuditLog>;
    readonly mcpTools: Parameters<typeof buildToolDescriptors>[0]["mcpTools"];
    readonly offline: boolean;
  },
): RunScope {
  const approvals = createApprovalRegistry({ runId: options.runId });
  const planApproval = {
    approved: false,
    planId: null as string | null,
    approvedAt: null as string | null,
  };
  const planPaths = new Set<string>();

  const gateWriter = {
    modeRefusal: (toolName: string, code: string, message: string) => {
      writer.error({ code, message, details: `tool: ${toolName}`, retryable: false });
    },
    toolRefusal: (toolName: string, reason: string) => {
      writer.error({
        code: "permission_denied",
        message: reason,
        details: `tool: ${toolName}`,
        retryable: false,
      });
    },
    providerToolRefusal: (toolName: string, reason: string) => {
      writer.providerToolError({
        toolName,
        kind: "network",
        code: "permission_denied",
        message: reason,
        retryable: false,
      });
    },
    approvalRequest: (request: {
      requestId: string;
      toolName: string;
      kind: ToolDescriptor["kind"];
      reason: "mode-ask" | "out-of-plan-path" | "destructive";
      paths: readonly string[];
      offeredScopes: readonly ("call" | "run" | "workspace")[];
      expiresAt: string;
    }) => {
      writer.permission({
        requestId: request.requestId,
        // The gate does not see the model's `toolCallId`, and the surface reconciles the
        // dock row by `requestId`, so the two ids are the same string rather than one
        // being invented.
        toolCallId: request.requestId,
        toolName: request.toolName,
        kind: request.kind,
        prompt: `Allow ${request.toolName}?`,
        paths: [...request.paths],
        reason: request.reason,
        offeredScopes: [...request.offeredScopes],
        expiresAt: request.expiresAt,
        decision: null,
        decidedScope: null,
      });
    },
    approvalTimeout: (toolName: string) => {
      writer.error({
        code: "permission_timeout",
        message: "The approval request expired, so the step was cancelled.",
        details: `tool: ${toolName}`,
        retryable: true,
      });
    },
    awaitingApproval: () => {
      writer.lifecycle({ state: "awaiting-approval" });
    },
  };

  const gateContext = {
    runId: options.runId,
    mode: options.mode,
    permissionMode: options.permissionMode,
    policy: DEFAULT_PERMISSION_CONFIG,
    workspaceRoot: options.workspaceRoot,
    planApproval,
    planPaths,
    writer: gateWriter,
    broker: approvals,
    grants: createGrantLedger(),
    audit: options.audit,
    offline: options.offline,
  };

  const planGated = createPlanGate({ ...gateContext, planBroker: approvals });

  const descriptorContext = {
    workspace: options.workspace,
    sessionId: options.sessionId,
    runId: options.runId,
    modelId: options.modelId,
    promptHash: options.promptHash,
    submittedAt: options.submittedAt,
    mode: options.mode,
    gated: createGate(gateContext),
    proposePlan: createProposePlanTool({
      writePlan: (plan) => writer.plan(plan),
      planGated,
      // The tool has already expanded a rename into both of its paths, so these are
      // recorded as given rather than re-derived.
      declarePaths: (paths) => {
        for (const path of paths) planPaths.add(path);
      },
    }),
    // UR2.5: the review path's missing producer. `writer.diff` had no callers, so every review
    // rendered "0 of 0" and Apply was permanently disabled. The mutation tool emits through this
    // before its gate, which is the only moment the diff text exists and the last moment it can
    // still inform the decision.
    writeDiff: (part) => {
      writer.diff(part);
    },
    mcpTools: options.mcpTools,
  } satisfies Parameters<typeof buildToolDescriptors>[0];

  const descriptorsFor = (providerTools: readonly ToolDescriptor[]) =>
    buildToolDescriptors({ ...descriptorContext, providerTools });
  const descriptors = descriptorsFor([]);
  let webSearchAuthorization: Promise<boolean> | null = null;
  const providerTools: NonNullable<RunBinding["providerTools"]> = {
    descriptorsFor,
    authorizeWebSearch: () => {
      webSearchAuthorization ??= authorizeProviderExecutedTool(gateContext, {
        toolName: WEB_SEARCH_PERMISSION_TOOL,
        kind: "network",
      });
      return webSearchAuthorization;
    },
  };

  return { approvals, descriptors, providerTools };
}

/**
 * Build the runtime's whole route table.
 *
 * The order below is the dependency order and nothing else: process-scoped objects
 * first, then the per-Run factory, then the deps for each route group.
 */
export function buildRuntimeRoutes(
  deps: RuntimeDeps,
): (
  req: Parameters<ReturnType<typeof buildRoutes>>[0],
  res: Parameters<ReturnType<typeof buildRoutes>>[1],
) => Promise<void> {
  const { env } = deps;
  const now = deps.now ?? (() => new Date());

  // ── Process-scoped ──────────────────────────────────────────────────
  // The client reads two *environment* variables, not `RuntimeEnv`'s three fields: the
  // Desktop_Core bridge URL is optional and never validated at startup, because a runtime
  // launched without it still serves catalogues and still fails workspace tools cleanly.
  const workspace =
    deps.workspace ?? workspaceClientFromEnv(process.env, env.token, deps.fetchImpl);
  const providerFetch = providerFetchThrough(workspace, deps.providerFetchImpl);
  const mcp = new McpControl(workspace);
  // ── Transcript history (R15.6, R34.6) ───────────────────────────────
  //
  // The port this file's header used to describe as unfillable: the endpoint it
  // needed did not exist, so `loadHistory` answered `[]` and every Run was
  // single-turn. It exists now (`GET`/`PUT /v1/sessions/{id}/messages`), and the
  // header's promise — "whoever adds the endpoint supplies this port and nothing
  // else changes" — is what these three lines are.
  //
  // `deps.loadHistory` still wins when supplied, because a test drives history
  // without a sidecar and the handshake test has no Python process at all.
  const transcripts = createTranscriptHistory(workspace, (message, detail) => {
    // `stderr` rather than `console`, matching `bin.ts` and the redacting logger in
    // `providers/keys.ts`: the supervisor captures this stream, and nothing here can
    // carry a credential — the detail is a taxonomy code and a sentence.
    //
    // Logged, never thrown: a Session whose transcript cannot be read starts
    // single-turn and a Run whose transcript cannot be written still streams.
    process.stderr.write(`agent-runtime ${message}: ${detail}\n`);
  });
  const loadTranscript = deps.loadTranscript ?? transcripts.loadRecords;
  // **The token is spread back in on purpose, and getting this wrong is silent.**
  // `main.ts` deletes `process.env.ZOC_RUNTIME_TOKEN` before the route table is built —
  // that is R3.4's scrub — and `secretSourceFromEnv` reads exactly that variable to
  // authenticate against Desktop_Core's key endpoint. Handed the scrubbed environment it
  // returns an `EmptySecretSource`, and every cloud Run then fails `no_key_configured`
  // with a correctly-configured vault sitting behind it. `env.token` is the surviving
  // copy, so the source is built from the scrubbed environment plus that one field.
  const secrets = secretSourceFromEnv({ ...process.env, ZOC_RUNTIME_TOKEN: env.token });
  // One generator for every auxiliary task class (UR10.2). Built here, next to the
  // secret source, because it is the only other thing in the runtime that resolves a
  // credential per call, and it goes through the same guarded transport a Run does.
  const auxGenerate = deps.auxGenerate ?? createAuxGenerator({ secrets, fetch: providerFetch });
  const store = new RunStore();
  const slots = deps.slots ?? new SlotManager();
  const manager = new RunManager({
    store,
    slots,
    now,
    // ui-rebuild UR9.1: the port is the bridge, and the *call site* is `RunManager.begin`
    // — see the comment there for why the moment matters. An unreachable Desktop_Core
    // reports a degradation rather than throwing, so the Run still streams.
    isolate: async (runId) => {
      const outcome = await workspace.isolateRun(runId);
      return outcome.ok ? outcome.value : { isolated: false, reason: outcome.message };
    },
  });
  const audit = createAuditLog();
  const completions = new CompletionCache();
  const discoverRules = discoverRulesVia(workspace);

  /** The registries of Runs that are still live, for the approval route. */
  const approvalsByRun = new Map<string, ApprovalRegistry>();

  const apiDeps: ApiDeps = {
    runs: {
      manager,
      plan: async (request) => {
        // Resolution happens here, before admission, because a missing key or an unknown
        // provider is something the caller must be told *now* — whereas reading history
        // and dispatching belong inside `open`, which a queued Run does not reach.
        //
        // Routed rather than taken verbatim so all three of UR10.2's classes come from
        // one policy. `reasoning` returns the selection unchanged — the picker *is* the
        // user's reasoning choice (UR10.4), so the request carries no pin for this class
        // and there is nothing here for one to override. The policy still honours one if
        // a caller ever supplies it; this route cannot produce one, by schema.
        const modelRef = routeTask("reasoning", { selected: request.modelRef }).model;
        const offlineEnabled = await effectiveOffline(workspace);
        if (offlineEnabled && !isLocalProvider(modelRef.provider)) {
          throw HttpError.conflict(
            ErrorCode.OFFLINE,
            "Offline mode is on, so cloud model requests are unavailable.",
          );
        }

        const configuredChain = routingChainFor(modelRef, deps.routingPolicy).filter(
          (candidate) => deps.routingPolicy?.available?.[modelRefKey(candidate)] !== false,
        );
        const localChain = configuredChain.filter((candidate) =>
          isLocalProvider(candidate.provider),
        );
        const chain = offlineEnabled
          ? localChain.length > 0
            ? localChain
            : [modelRef]
          : configuredChain;
        const routingPolicy =
          deps.routingPolicy === undefined || deps.routingPolicy === null
            ? null
            : { ...deps.routingPolicy, chain };
        const providers = [...new Set(chain.map((candidate) => candidate.provider))];
        const apiKeys = Object.fromEntries(
          await Promise.all(
            providers.map(
              async (provider) => [provider, await resolveKey(provider, secrets)] as const,
            ),
          ),
        );
        const resolved = resolveModel({
          model: modelRef,
          apiKey: apiKeys[modelRef.provider] ?? null,
          policy: routingPolicy,
          apiKeys,
          fetch: providerFetch,
        });
        const selectedKey = modelRefKey({ provider: resolved.spec.id, modelId: resolved.modelId });
        const selectedIndex = chain.findIndex(
          (candidate) => modelRefKey(candidate) === selectedKey,
        );
        const fallbackModels: RunModelCandidate[] = [];
        for (const candidate of chain.slice(Math.max(0, selectedIndex + 1))) {
          try {
            const fallback = resolveModel({
              model: candidate,
              apiKey: apiKeys[candidate.provider] ?? null,
              fetch: providerFetch,
            });
            fallbackModels.push(candidateFor(fallback));
          } catch {
            // A missing key or invalid fallback configuration removes that candidate;
            // it must not reject a Run whose selected model is ready.
          }
        }

        return {
          provider: resolved.spec.id,
          model: resolved.modelId,
          open: openRunStream(request, resolved, fallbackModels),
        };
      },
    },
    catalogue: {
      // Built with a no-op gate and no plan tool: `GET /v1/tools` reports what exists,
      // and constructing a live gate to answer a catalogue request would mean standing
      // up half a Run for a `GET`.
      toolDescriptors: () =>
        buildToolDescriptors({
          workspace,
          sessionId: "(catalogue)",
          mode: "agent",
          gated: (_name, _kind, execute) => execute,
          proposePlan: null,
          mcpTools: mcp.current.tools,
        }),
    },
    benchmark: {
      benchmarkHistory: (modelId) => workspace.benchmarkHistory(modelId),
    },
    sessions: {
      // The title route needs the Session's messages and its own model, and there is no
      // transcript store to read either from. Answering `null` is a 404 — honest, and
      // distinguishable from `title_not_needed`, which claims a Session exists and is
      // empty. R15.3's auto-title is the same route, so both wait on the same endpoint.
      generateTitle: async () => null,
    },
    editor: {
      cache: completions,
      // R6.2's inference path, live. The request names the model and the runtime resolves the key,
      // which is the whole of R7.8 for the editor — see `agent/editor-generate.ts` for why the
      // "no selected model" premise the old stub carried was wrong.
      //
      // `providerFetch` for the same reason the auxiliary generator takes it (UR8.1, task 12.6):
      // ghost text and ⌘K are provider calls on whatever model the editor names, and this one is
      // made on every keystroke. Omitting it left offline mode enforced everywhere but here.
      generate: createEditorGenerator({ secrets, fetch: providerFetch }),
    },
    compaction: {
      hasActiveRun: (sessionId) => manager.hasActiveRun(sessionId),
      // A manual fold needs the Session's stored history to fold. Same gap, same shape of
      // answer: 404 rather than a fold over nothing.
      prepare: async () => null,
    },
    commitMessage: {
      // UR10.2's third class. The route holds the diff and this holds the policy, so
      // the panel's Generate button cannot pick its own model — it names the Session's
      // selection and gets back whichever model the policy sent the work to. A pin on
      // the request overrides that choice (UR10.4) and is still refused if it would
      // widen egress, which is why it goes through `routeTask` rather than around it.
      generate: async (request) => {
        const outcome = await auxGenerate({
          taskClass: "commit-message",
          selected: { provider: request.provider, modelId: request.modelId },
          ...(request.pin === undefined ? {} : { pins: { "commit-message": request.pin } }),
          system: COMMIT_MESSAGE_SYSTEM,
          prompt: buildCommitMessagePrompt({ diff: request.diff, branch: request.branch }),
          maxOutputTokens: COMMIT_MESSAGE_MAX_TOKENS,
          signal: request.signal,
        });
        return {
          message: outcome.text,
          model: outcome.modelId,
          durationMs: outcome.durationMs,
        };
      },
    },
    permissions: {
      approvalsFor: (runId) => approvalsByRun.get(runId) ?? null,
      // Newest last from the log, newest-last slice out: the route's `limit` is "the most
      // recent n", and the log is append-ordered.
      auditEntries: (limit) => audit.entries().slice(-limit),
    },
    mcp: { control: mcp, offline: () => effectiveOffline(workspace) },
  };

  return buildRoutes(env, (router) => registerApiRoutes(router, apiDeps));

  /**
   * The deferred dispatch for one admitted Run.
   *
   * A closure rather than a method because it captures everything the Run needs and is
   * called at most once, after a Slot is held — which is the whole reason `plan` returns
   * a thunk instead of a stream.
   */
  function openRunStream(
    request: RunRequest,
    resolved: ReturnType<typeof resolveModel>,
    fallbackModels: readonly RunModelCandidate[],
  ): OpenRunStream {
    return async (binding) => {
      const submittedAt = now().toISOString();
      const promptHash = `sha256:${createHash("sha256").update(request.prompt, "utf8").digest("hex")}`;
      const offlineEnabled = await effectiveOffline(workspace);
      if (offlineEnabled && !isLocalProvider(resolved.spec.id)) {
        throw HttpError.conflict(
          ErrorCode.OFFLINE,
          "Offline mode is on, so this Run must use a local model.",
        );
      }
      const effectiveFallbackModels = offlineEnabled
        ? fallbackModels.filter((candidate) => isLocalProvider(candidate.provider))
        : fallbackModels;
      // Discovery belongs inside the Slot-held thunk: queued Runs do not touch MCP
      // processes, and every admitted Run receives one consistent enabled-tool snapshot.
      // Workspace_Services isolates failed servers, so a broken peer contributes an
      // error status and no tools while healthy peers remain available (R26.6).
      const mcpSnapshot = offlineEnabled ? { servers: [], tools: [] } : await mcp.refresh();
      const instructions = await assembleInstructions({
        sessionId: request.sessionId,
        discoverRules,
        workspaceRoot: env.workspaceRoot,
        permissionMode: request.permissionMode,
        conversationMode: request.mode,
        ...(request.rulesSelection === undefined ? {} : { enabledSources: request.rulesSelection }),
      });

      // One read, two derivations: the prior turns and the compaction pin come
      // from the same snapshot, so a Run cannot assemble its messages from one
      // state of the transcript and its pin from another.
      const stored = await loadTranscript(request.sessionId);
      const persistedUserMessage: ZocUIMessage = {
        id: request.userMessageId ?? `user-${binding.runId}`,
        role: "user",
        parts: [
          { type: "text", text: request.prompt },
          ...request.attachments.map((attachment) => ({
            type: "file" as const,
            mediaType: attachment.mediaType,
            filename: attachment.name,
            url:
              attachment.dataUrl ??
              `data:text/plain;charset=utf-8,${encodeURIComponent(attachment.text ?? "")}`,
            providerMetadata: {
              zoc: {
                attachmentId: `${binding.runId}:${attachment.name}`,
                attachmentKind: attachment.kind,
                attachmentSize: attachment.size,
                estimatedTokens: attachment.estimatedTokens,
                ...(attachment.text === undefined ? {} : { extractedText: attachment.text }),
              },
            },
          })),
        ],
      };
      const messages: HistoryMessage[] = [
        ...historyFrom(stored),
        { id: binding.messageId, role: "user", text: request.prompt },
      ];

      const assembled: AssembledRequest = {
        instructions: instructions.instructions,
        // Derived from the newest `CompactionPart` in the stored transcript
        // (R34.6). Null for a Session that has never compacted, and null when the
        // store could not answer — a missing pin re-sends folded turns, which is
        // wasteful, where a fabricated one would drop turns the model needs.
        pin: pinFrom(compactionPartsFrom(stored)),
        mentions: request.mentions.map((mention) => mention.content ?? mention.ref),
        attachments: request.attachments,
        toolSchemas: [],
        messages,
        contextLimit: contextWindowFor({
          provider: resolved.spec.id,
          modelId: resolved.modelId,
        }),
        sessionMessageCount: messages.length,
      };

      let scope: RunScope | null = null;
      // The Session's effective model, as the routing policy's input. Built from the
      // *resolved* model rather than the request so a fallback substitution carries
      // through to the fold as well; `baseUrl` only travels when the provider did not
      // change, because a port is a fact about one provider's endpoint (UR10.1).
      const sessionModel: ModelRef = {
        provider: resolved.spec.id,
        modelId: resolved.modelId,
        ...(request.modelRef.baseUrl === undefined ||
        request.modelRef.baseUrl === null ||
        resolved.spec.id !== request.modelRef.provider
          ? {}
          : { baseUrl: request.modelRef.baseUrl }),
      };
      const context: RunContext = {
        runId: binding.runId,
        sessionId: binding.sessionId,
        messageId: binding.messageId,
        provider: resolved.spec.id,
        model: resolved.modelId,
        languageModel: resolved.model,
        fallbackModels: effectiveFallbackModels,
        conversationMode: request.mode,
        permissionMode: request.permissionMode,
        instructions,
        request: assembled,
        bind: (writer) => {
          scope = bindRun(writer, {
            runId: binding.runId,
            modelId: resolved.modelId,
            promptHash,
            submittedAt,
            sessionId: binding.sessionId,
            mode: request.mode,
            permissionMode: request.permissionMode,
            workspace,
            workspaceRoot: env.workspaceRoot,
            audit,
            mcpTools: offlineEnabled ? [] : mcpSnapshot.tools,
            offline: offlineEnabled,
          });
          approvalsByRun.set(binding.runId, scope.approvals);
          return { descriptors: scope.descriptors, providerTools: scope.providerTools };
        },
        // R34.1's automatic fold, finally supplied. Every piece of it existed —
        // `compactIfNeeded`, the threshold, the writer, the pin the next Run reads —
        // and the one missing part was this key, so a Session grew until the provider
        // refused it. The summariser is the routed auxiliary generator, so the fold
        // runs on the cheapest model on the *same* provider (UR10.2) and reports
        // which one it was (UR10.3) — unless this Session pinned a summariser, which
        // the request carries and the policy prefers over its own arithmetic (UR10.4).
        compaction: {
          summarise: async (input) => {
            const outcome = await auxGenerate({
              taskClass: "summarisation",
              selected: sessionModel,
              ...(request.pins === undefined ? {} : { pins: request.pins }),
              system: SUMMARISE_SYSTEM,
              prompt: buildSummarisePrompt(input),
              maxOutputTokens: input.maxTokens,
              ...(input.signal === undefined ? {} : { signal: input.signal }),
            });
            return {
              text: outcome.text,
              usage: outcome.usage,
              model: outcome.modelId,
              durationMs: outcome.durationMs,
            };
          },
          // Cancelling the Run cancels its fold: the summariser is a provider call
          // made inside the Run's own stream, so a Run the user stopped must not
          // leave one in flight.
          ...(binding.signal === undefined ? {} : { signal: binding.signal }),
        },
        // A real meter, not the null one: this is the answer stream, which is the one
        // thing Token_Rate is allowed to describe (R13.8).
        rate: createTokenRateMeter(),
        // R15.6. Supplied here rather than left undefined, which is what made the
        // `onFinish` hook a no-op: the Run streamed, the user read the answer, and
        // nothing wrote it down. An aborted Run persists too, flagged.
        persistence: {
          persist: async (input) => {
            const byId = new Map<string, ZocUIMessage>();
            for (const raw of stored) {
              if (typeof raw !== "object" || raw === null) continue;
              const message = raw as Partial<ZocUIMessage>;
              if (
                typeof message.id !== "string" ||
                !Array.isArray(message.parts) ||
                (message.role !== "user" &&
                  message.role !== "assistant" &&
                  message.role !== "system" &&
                  message.role !== "tool")
              )
                continue;
              byId.set(message.id, message as ZocUIMessage);
            }
            byId.set(persistedUserMessage.id, persistedUserMessage);
            for (const message of input.messages) byId.set(message.id, message);
            await transcripts.persist({ ...input, messages: [...byId.values()] });
          },
        },
        // Bound to this Run's provider, so R13.7's card can name it.
        classifyError: createRunErrorClassifier({
          provider: resolved.spec.label,
          model: resolved.modelId,
        }),
        estimateCostCents: estimateCostCentsFor(resolved.spec.id, resolved.modelId),
        signal: binding.signal,
        now,
      };

      // Released on settlement rather than on the last chunk: an approval can still be
      // decided while the cancel grace runs, and dropping the registry early would turn a
      // late approval into a 404 on a Run that is still open.
      void manager.driver(binding.runId)?.settled.then(() => {
        approvalsByRun.get(binding.runId)?.releaseRun(binding.runId);
        approvalsByRun.delete(binding.runId);
      });

      return streamRun(context);
    };
  }

  function candidateFor(resolved: ReturnType<typeof resolveModel>): RunModelCandidate {
    return {
      provider: resolved.spec.id,
      model: resolved.modelId,
      languageModel: resolved.model,
      contextLimit: contextWindowFor({ provider: resolved.spec.id, modelId: resolved.modelId }),
      classifyError: createRunErrorClassifier({
        provider: resolved.spec.label,
        model: resolved.modelId,
      }),
      estimateCostCents: estimateCostCentsFor(resolved.spec.id, resolved.modelId),
    };
  }
}

/** The route table `main.ts` uses when it is not given one. */
export function defaultRoute(env: RuntimeEnv): ReturnType<typeof buildRuntimeRoutes> {
  return buildRuntimeRoutes({ env });
}
