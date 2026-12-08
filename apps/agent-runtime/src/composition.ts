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
import { resolve } from "node:path";

import type { LanguageModel } from "ai";

import {
  streamRun,
  type RunBinding,
  type RunContext,
  type RunModelCandidate,
  type ZocUIMessage,
} from "./agent/build-agent.ts";
import { createEditorGenerator } from "./agent/editor-generate.ts";
import { ProviderDrainTracker } from "./agent/provider-drain.ts";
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
import { providerOptionsFor } from "./agent/runtime-controls.ts";
import {
  isWorkspaceSnapshot,
  resolveRunContext,
  validateSnapshotScope,
} from "./agent/run-context.ts";
import {
  modelFetchThrough,
  qualifyCurrentLocalModel,
  type ModelQualifier,
} from "./agent/task-model-qualification.ts";
import { TaskCoordinator } from "./agent/task-coordinator.ts";
import { meterLocalTaskFetch } from "./agent/task-inference-budget.ts";
import { resolveKnowledgeContext } from "./agent/knowledge-context.ts";
import { assembleInstructions, discoverRulesVia } from "./agent/system-instructions.ts";
import { discoverSkills, skillIndex, SKILLS_DIR, type Skill } from "./agent/skills.ts";
import type { AssembledRequest, HistoryMessage } from "./agent/compaction.ts";
import { pinFrom } from "./agent/compaction.ts";
import { compactionPartsFrom, historyFrom } from "./agent/transcript-history.ts";
import { openCommandRun } from "./agent/command-run.ts";
import { createDurableTranscriptHistory } from "./agent/durable-transcript.ts";
import { registerApiRoutes, type ApiDeps } from "./http/api.ts";
import { ErrorCode, HttpError } from "./http/errors.ts";
import { createHookRunner, hookUngatedTools } from "./hooks/runner.ts";
import { buildRoutes } from "./http/routes.ts";
import type { RunRequest } from "./http/run-routes.ts";
import { McpControl } from "./mcp/control.ts";
import { createApprovalRegistry, type ApprovalRegistry } from "./permissions/approvals.ts";
import {
  authorizeProviderExecutedTool,
  createAuditLog,
  createGate,
  createGrantLedger,
  type GateWriter,
} from "./permissions/gate.ts";
import { writePermissionRequest } from "./permissions/approval-prompt.ts";
import { createPlanGate } from "./permissions/plan-gate.ts";
import { DEFAULT_PERMISSION_CONFIG } from "./permissions/engine.ts";
import { fetchWithProviderKey, resolveKey, secretSourceFromEnv, type SecretSource } from "./providers/keys.ts";
import { contextWindowFor } from "./providers/models.ts";
import {
  modelRefKey,
  cloudProviderEndpoint,
  providerSpecFor,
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
import { createSkillTool } from "./tools/skill.ts";
import { createManagedSubagentExecutor } from "./tools/managed-subagent.ts";
import { createSubagentTool } from "./tools/subagent.ts";
import {
  taskCommandRunner,
  workspaceClientFromEnv,
  type TaskCommandBudget,
  type WorkspaceClient,
} from "./tools/workspace-client.ts";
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
  readonly secretSource?: SecretSource;
  /** Native identity qualification, injected by socket-free model/queue tests. */
  readonly qualifyLocalModel?: ModelQualifier;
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
 * A qualified loopback model can proceed while the bridge starts. External
 * inference requires actual native policy evidence; bridge failure cannot grant it.
 */
export function providerFetchThrough(
  workspace: WorkspaceClient,
  fetchImpl: typeof fetch = fetch,
  cloudInference = false,
): typeof fetch {
  return async (input, init) => {
    const url = requestUrl(input);
    const local = !cloudInference && loopbackUrl(url);
    if (!local && envForcesOffline(process.env.ZOC_OFFLINE)) {
      throw offlineRefusal(ErrorCode.OFFLINE, "Offline mode is enforced by ZOC_OFFLINE.");
    }
    const verdict = await workspace.checkNetwork(url, cloudInference);
    if (!verdict.ok) {
      if (verdict.code === ErrorCode.OFFLINE) throw offlineRefusal(verdict.code, verdict.message);
      if (!local)
        throw HttpError.badGateway(
          ErrorCode.WORKSPACE_UNAVAILABLE,
          "The native network policy could not authorize this provider request.",
        );
    } else if (verdict.value.allowed !== true)
      throw HttpError.conflict(
        ErrorCode.OFFLINE,
        "The native network policy did not authorize this request.",
      );
    (init?.signal ?? (input instanceof Request ? input.signal : undefined))?.throwIfAborted();
    return fetchImpl(input, { ...init, redirect: "error" });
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
    readonly abortSignal?: AbortSignal;
    readonly modelId: string;
    readonly promptHash: string;
    readonly submittedAt: string;
    readonly sessionId: string;
    readonly mode: RunRequest["mode"];
    readonly permissionMode: RunRequest["permissionMode"];
    /**
     * The workspace's own policy, as Settings → Permissions holds it. Absent means
     * `DEFAULT_PERMISSION_CONFIG` — the behaviour every run had before the page could reach this far.
     */
    readonly policy?: RunRequest["policy"];
    /** Settings → Hooks for this Run. Empty means the gate awaits nothing extra. */
    readonly hooks?: RunRequest["hooks"];
    readonly workspace: WorkspaceClient;
    readonly workspaceRoot: string;
    readonly researchGrantKey?: string;
    readonly audit: ReturnType<typeof createAuditLog>;
    readonly mcpTools: Parameters<typeof buildToolDescriptors>[0]["mcpTools"];
    readonly offline: boolean;
    readonly isolated?: boolean;
    readonly workspaceRunId?: string;
    readonly beforeEffects?: () => Promise<void>;
    readonly freshPermissions?: boolean;
    readonly taskCommandBudget?: TaskCommandBudget;
    /**
     * This workspace's skills (P4 item 22). Empty means `use_skill` is listed and not callable, which
     * is what a workspace with no `.zoc/skills` should offer.
     */
    readonly skills?: readonly Skill[];
    /**
     * What a subagent needs, which is everything about the Run that is decided *after* the model is
     * resolved (P2 item 15). Absent means the delegation tool is listed and not callable.
     */
    readonly subagent?: {
      readonly model: LanguageModel;
      readonly instructions: string;
      readonly signal?: AbortSignal;
      readonly executeChild?: import("./tools/subagent.ts").SubagentDeps["executeChild"];
    };
  },
): RunScope {
  const approvals = createApprovalRegistry({ runId: options.runId });
  const planApproval = {
    approved: false,
    planId: null as string | null,
    approvedAt: null as string | null,
  };
  const planPaths = new Set<string>();
  const runCommand: WorkspaceClient["runCommand"] = options.taskCommandBudget
    ? taskCommandRunner(
        options.workspace,
        options.taskCommandBudget,
        options.workspaceRoot,
        options.abortSignal,
      )
    : (request) => options.workspace.runCommand(request);

  /**
   * This Run's hooks, or `null` for a Run that configured none — in which case nothing below awaits
   * anything extra and the gate keeps the fast path it had.
   *
   * The command goes through `workspace.runCommand`: the same jailed, audited path a tool call takes,
   * and the reason an isolated Run's hooks fire inside its own worktree.
   */
  const hookRunner =
    options.hooks === undefined || options.hooks.length === 0
      ? null
      : createHookRunner({
          hooks: options.hooks,
          runCommand: async (request) => {
            options.abortSignal?.throwIfAborted();
            await options.beforeEffects?.();
            options.abortSignal?.throwIfAborted();
            return runCommand({
              ...request,
              ...(options.isolated === true
                ? { requireIsolation: true, expectedWorkspaceRoot: options.workspaceRoot }
                : {}),
              ...(options.abortSignal === undefined ? {} : { signal: options.abortSignal }),
            });
          },
          runId: options.runId,
          signal: options.abortSignal,
          onProgress: (activityId, progress) => {
            writer.activity({ activityId, progress });
          },
        });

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
    approvalRequest: (request: Parameters<GateWriter["approvalRequest"]>[0]) => {
      return writePermissionRequest(writer, request);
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
    // The user's own policy when the request carried one. Until this was threaded through, the
    // Permissions page governed only the surfaces that call `checkAction` in-process — extensions,
    // contributed terminal commands, the store's gated actions — and *not* the agent's tool gate, which
    // is the one that matters most: a workspace the user marked trusted, with `npm test` allowlisted,
    // still had every tool call gated as though nothing had been configured.
    policy: options.policy ?? DEFAULT_PERMISSION_CONFIG,
    workspaceRoot: options.workspaceRoot,
    planApproval,
    planPaths,
    writer: gateWriter,
    broker: approvals,
    grants: createGrantLedger(),
    audit: options.audit,
    offline: options.offline,
    requireMainWorkspaceApproval: options.isolated !== true,
    requireExternalApproval: true,
    // The gate runs them for every call it decides; `hookUngatedTools` covers the reads it never sees.
    ...(hookRunner === null ? {} : { hooks: hookRunner }),
  };

  const planGated = createPlanGate({ ...gateContext, planBroker: approvals });

  const descriptorContext = {
    workspace: options.workspace,
    runCommand,
    sessionId: options.sessionId,
    runId: options.workspaceRunId ?? options.runId,
    ...(options.abortSignal === undefined ? {} : { abortSignal: options.abortSignal }),
    modelId: options.modelId,
    promptHash: options.promptHash,
    submittedAt: options.submittedAt,
    mode: options.mode,
    gated: (name, kind, execute, declared) =>
      createGate(gateContext)(
        name,
        kind,
        async (args) => {
          options.abortSignal?.throwIfAborted();
          await options.beforeEffects?.();
          options.abortSignal?.throwIfAborted();
          return execute(args);
        },
        options.freshPermissions && kind !== "read"
          ? { ...declared, requireHumanApproval: true }
          : declared,
      ),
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
    // Built from the Run's own snapshot, so a skill cannot change under the loop mid-Run. Listed and
    // uncallable when the workspace has none, like `propose_plan` on a Run that supplied no plan tool.
    skill:
      options.skills === undefined || options.skills.length === 0
        ? null
        : createSkillTool(options.skills, (name) => {
            process.stderr.write(`agent-runtime skill loaded: ${name}\n`);
          }),
    mcpTools: options.mcpTools,
    ...(options.researchGrantKey === undefined
      ? {}
      : { researchGrantKey: options.researchGrantKey }),
  } satisfies Parameters<typeof buildToolDescriptors>[0];

  /**
   * The subagent tool, and the two-step construction P2 item 15 needs (`tools/subagent.ts`).
   *
   * A child's registry is built from the *same* context minus this tool and minus the plan, which is
   * why the base context above carries neither: `descriptorContext` is what the parent gets, and the
   * thunk below is what a child gets. Building them from one object would either give the child a
   * subagent tool of its own or force the parent's context to be mutated after the fact.
   *
   * Absent when the Run has no model bound — the catalogue route's case — so the descriptor is listed
   * and not callable rather than fabricating a model reference nothing resolved.
   */
  const subagent =
    options.subagent === undefined
      ? null
      : createSubagentTool({
          model: options.subagent.model,
          ...(options.subagent.executeChild === undefined
            ? {}
            : { executeChild: options.subagent.executeChild }),
          instructions: options.subagent.instructions,
          ...(options.subagent.signal === undefined ? {} : { signal: options.subagent.signal }),
          // Ask mode's registry whoever the parent is: read, list, grep, search-context and the
          // read-capability MCP tools, with no plan and no subagent of its own.
          descriptors: () =>
            withHooks(
              buildToolDescriptors({ ...descriptorContext, mode: "ask", proposePlan: null }),
            ),
          onEvent: (message) => {
            process.stderr.write(`agent-runtime ${message}\n`);
          },
        });

  /** A hook whose matcher names a read tool has to fire; the gate never sees one. */
  const withHooks = (built: readonly ToolDescriptor[]) =>
    hookRunner === null ? built : hookUngatedTools(built, hookRunner);

  const descriptorsFor = (providerTools: readonly ToolDescriptor[]) =>
    withHooks(buildToolDescriptors({ ...descriptorContext, subagent, providerTools }));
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
  const cloudFetch = providerFetchThrough(workspace, deps.providerFetchImpl, true);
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
  const transcripts = createDurableTranscriptHistory(workspace);
  const loadTranscript = deps.loadTranscript ?? transcripts.loadRecords;
  // **The token is spread back in on purpose, and getting this wrong is silent.**
  // `main.ts` deletes `process.env.ZOC_RUNTIME_TOKEN` before the route table is built —
  // that is R3.4's scrub — and `secretSourceFromEnv` reads exactly that variable to
  // authenticate against Desktop_Core's key endpoint. Handed the scrubbed environment it
  // returns an `EmptySecretSource`, and every cloud Run then fails `no_key_configured`
  // with a correctly-configured vault sitting behind it. `env.token` is the surviving
  // copy, so the source is built from the scrubbed environment plus that one field.
  const secrets =
    deps.secretSource ?? secretSourceFromEnv({ ...process.env, ZOC_RUNTIME_TOKEN: env.token });
  const qualifyChatModel: ModelQualifier =
    deps.qualifyLocalModel ??
    ((model, signal) => qualifyCurrentLocalModel(model, workspace, "chat", signal));
  const qualifyTaskModel: ModelQualifier =
    deps.qualifyLocalModel ??
    ((model, signal) => qualifyCurrentLocalModel(model, workspace, "task", signal));
  // One generator for every auxiliary task class (UR10.2). Built here, next to the
  // secret source, because it is the only other thing in the runtime that resolves a
  // credential per call, and it goes through the same guarded transport a Run does.
  const auxGenerate =
    deps.auxGenerate ??
    createAuxGenerator({
      secrets,
      fetch: providerFetch,
      cloudFetch,
      qualifyModel: qualifyChatModel,
    });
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
      const outcome = await workspace.isolateRun(runId, env.workspaceRoot);
      if (!outcome.ok && (outcome.code === "workspace_changed" || outcome.code === "no_workspace"))
        throw HttpError.conflict(outcome.code, outcome.message);
      return outcome.ok ? outcome.value : { isolated: false, reason: outcome.message };
    },
  });
  const audit = createAuditLog();
  const completions = new CompletionCache();
  const discoverRules = discoverRulesVia(workspace);

  /** The registries of Runs that are still live, for the approval route. */
  const approvalsByRun = new Map<string, ApprovalRegistry>();

  const apiDeps: ApiDeps = {
    commands: {
      manager,
      status: async (workspaceRoot) => {
        const outcome = await workspace.commandStatus(workspaceRoot);
        return outcome.ok ? outcome.value : { supported: false, reason: outcome.message };
      },
      open: (request) =>
        openCommandRun(request, { workspace, transcripts, manager, approvalsByRun, audit }),
    },
    runs: {
      manager,
      supportedActions: [
        "chat.submit",
        "extensions.command",
        "chat.cancel",
        "chat.steer",
        "approval.respond",
        "context.attach",
        "skills.discover",
        "skills.use",
        "hooks.configure",
        "mcp.discover",
        "mcp.tools",
        "subagent.spawn",
        "tasks.list",
        "tasks.create",
        "tasks.run",
        "tasks.pause",
        "tasks.resume",
        "tasks.continue",
        "tasks.cancel",
        "tasks.complete",
      ],
      plan: async (request, options) => {
        if (
          request.workspaceRoot !== undefined &&
          resolve(request.workspaceRoot) !== resolve(env.workspaceRoot)
        ) {
          throw HttpError.conflict(
            ErrorCode.WORKSPACE_UNAVAILABLE,
            "The submitted workspace is no longer the runtime's open workspace. Reconnect it before sending.",
          );
        }
        // Resolution happens here, before admission, because a missing key or an unknown
        // provider is something the caller must be told *now* — whereas reading history
        // and dispatching belong inside `open`, which a queued Run does not reach.
        //
        // Routed rather than taken verbatim so all three of UR10.2's classes come from
        // one policy. `reasoning` returns the selection unchanged — the picker *is* the
        // user's reasoning choice (UR10.4), so the request carries no pin for this class
        // and there is nothing here for one to override. The policy still honours one if
        // a caller ever supplies it; this route cannot produce one, by schema.
        const qualifyModel = options?.savedTask ? qualifyTaskModel : qualifyChatModel;
        const modelRef = await qualifyModel(
          routeTask("reasoning", { selected: request.modelRef }).model,
        );
        const selectedProvider = providerSpecFor(modelRef);
        const cloudEndpoint = selectedProvider.local ? null : cloudProviderEndpoint(modelRef);
        const providerDrain = new ProviderDrainTracker(providerFetch);
        const offlineEnabled = await effectiveOffline(workspace);
        if (offlineEnabled && !isLocalProvider(modelRef.provider)) {
          throw HttpError.conflict(
            ErrorCode.OFFLINE,
            "Offline mode is on, so cloud model requests are unavailable.",
          );
        }

        const reviewedSnapshots = request.contextManifest?.entries.some(isWorkspaceSnapshot);
        validateSnapshotScope(request, env.workspaceRoot, modelRef.provider, modelRef.modelId);
        const policy = options?.savedTask || reviewedSnapshots ? null : deps.routingPolicy;
        const chain: ModelRef[] = [];
        for (const configured of routingChainFor(modelRef, policy)) {
          const key = modelRefKey(configured);
          if (policy?.available?.[key] === false) continue;
          try {
            let candidate = configured;
            if (!isLocalProvider(candidate.provider)) {
              if (offlineEnabled || cloudEndpoint === null || candidate.provider !== modelRef.provider)
                continue;
              candidate = { ...candidate, baseUrl: candidate.baseUrl ?? cloudEndpoint };
              if (cloudProviderEndpoint(candidate) !== cloudEndpoint) continue;
            }
            chain.push(key === modelRefKey(modelRef) ? modelRef : await qualifyModel(candidate));
          } catch {
            // An unavailable fallback cannot qualify a model or reject the selected candidate.
          }
        }
        if (chain.length === 0) chain.push(modelRef);
        const routingPolicy = policy === undefined || policy === null ? null : { ...policy, chain };
        const apiKey = chain.some((candidate) => candidate.provider === modelRef.provider)
          ? await resolveKey(modelRef, secrets)
          : null;
        const trackedCloudFetch = providerDrain.track(cloudFetch);
        const fetchForModel = (model: ModelRef) => {
          if (!isLocalProvider(model.provider))
            return fetchWithProviderKey(model, apiKey, secrets, trackedCloudFetch);
          const qualified = modelFetchThrough(model, providerDrain.fetch, qualifyModel);
          return options?.savedTask ? meterLocalTaskFetch(qualified) : qualified;
        };
        const resolved = resolveModel({
          model: modelRef,
          apiKey,
          policy: routingPolicy,
          fetchForModel,
        });
        providerOptionsFor(request, resolved.spec.id);
        const selectedKey = modelRefKey({ provider: resolved.spec.id, modelId: resolved.modelId });
        const selectedIndex = chain.findIndex(
          (candidate) => modelRefKey(candidate) === selectedKey,
        );
        const fallbackModels: RunModelCandidate[] = [];
        for (const candidate of chain.slice(Math.max(0, selectedIndex + 1))) {
          try {
            const fallback = resolveModel({
              model: candidate,
              apiKey: isLocalProvider(candidate.provider) ? null : apiKey,
              fetchForModel,
            });
            providerOptionsFor(request, fallback.spec.id);
            fallbackModels.push({
              ...candidateFor(fallback),
              providerOptions: providerOptionsFor(request, fallback.spec.id),
            });
          } catch {
            // A missing key or invalid fallback configuration removes that candidate;
            // it must not reject a Run whose selected model is ready.
          }
        }

        return {
          provider: resolved.spec.id,
          model: resolved.modelId,
          open: openRunStream(
            request,
            resolved,
            fallbackModels,
            (signal) =>
              qualifyModel(
                chain.find((candidate) => modelRefKey(candidate) === selectedKey) ?? modelRef,
                signal,
              ),
            providerDrain,
          ),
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
      // Read per request, for the reason the dep's own comment gives: this answers the page a user opens
      // right after creating `.zoc/skills`. Bodies are dropped here rather than in the route, so the
      // wire shape is decided next to the discovery that produced it.
      skills: async () => {
        const catalogue = await discoverSkills(workspace);
        return {
          skills: catalogue.skills.map((skill) => ({
            name: skill.name,
            description: skill.description,
            path: skill.path,
            source: skill.source,
          })),
          problems: catalogue.problems,
        };
      },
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
      qualifyModel: qualifyChatModel,
      generate: createEditorGenerator({
        secrets,
        fetch: providerFetch,
        cloudFetch,
        qualifyModel: qualifyChatModel,
        acquireSlot: (provider, signal) => manager.acquireInferenceSlot(provider, signal),
      }),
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
          selected: { provider: request.provider, modelId: request.modelId, baseUrl: request.baseUrl },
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

  const tasks = new TaskCoordinator({
    manager,
    persistence: workspace,
    workspace,
    workspaceRoot: env.workspaceRoot,
    plan: (request) => apiDeps.runs.plan(request, { savedTask: true }),
    qualifyModel: qualifyTaskModel,
    now: () => now().getTime(),
    onError: (error) =>
      process.stderr.write(
        `agent-runtime task checkpoint: ${error instanceof Error ? error.message : "failed"}\n`,
      ),
  });
  return buildRoutes(env, (router) => registerApiRoutes(router, { ...apiDeps, tasks }));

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
    qualifyModel: (signal: AbortSignal) => ReturnType<ModelQualifier>,
    providerDrain: ProviderDrainTracker,
  ): OpenRunStream {
    return async (binding) => {
      binding.providerDrain?.(() => providerDrain.drained());
      const runAuxGenerate =
        deps.auxGenerate ??
        createAuxGenerator({
          secrets,
          fetch: providerDrain.fetch,
          cloudFetch: providerDrain.track(cloudFetch),
          qualifyModel: qualifyChatModel,
        });
      const qualified = await qualifyModel(binding.signal);
      binding.signal.throwIfAborted();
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

      // This workspace's skills (P4 item 22), discovered once per Run and before the loop starts.
      //
      // Once, because `use_skill` answers from this snapshot: re-reading per call would let a skill's
      // body change mid-Run, so the model could follow instructions the user never saw. Failures land in
      // `problems` and nowhere else — a workspace with no `.zoc/skills` is the ordinary case, and it
      // must not cost the Run.
      const catalogue = await discoverSkills(workspace, { runId: binding.runId });
      const skillIndexBlock = skillIndex(catalogue.skills);
      for (const problem of catalogue.problems) {
        if (problem.path !== SKILLS_DIR) {
          process.stderr.write(`agent-runtime skill ${problem.path}: ${problem.reason}\n`);
        }
      }
      const instructionsWithSkills =
        skillIndexBlock.length === 0
          ? instructions.instructions
          : `${instructions.instructions}\n\n${skillIndexBlock}`;

      // One read, two derivations: the prior turns and the compaction pin come
      // from the same snapshot, so a Run cannot assemble its messages from one
      // state of the transcript and its pin from another.
      const stored = binding.stagedTask ? [] : await loadTranscript(request.sessionId);
      const contextEntries: import("@zoc-studio/shared-types").RuntimeContextEntry[] = [];
      const mentions = await resolveRunContext(
        request,
        workspace,
        binding.workspaceRunId ?? binding.runId,
        env.workspaceRoot,
        resolved.modelId,
        contextEntries,
      );
      const knowledge = await resolveKnowledgeContext(
        request,
        workspace,
        env.workspaceRoot,
        resolved.modelId,
        binding.signal,
      );
      mentions.push(...knowledge.blocks);
      contextEntries.push(...knowledge.entries);
      await transcripts.admitRun(
        request,
        binding.runId,
        isLocalProvider(qualified.provider) ? qualified : undefined,
      );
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
        ...historyFrom(stored).filter((message) => message.id !== persistedUserMessage.id),
        { id: persistedUserMessage.id, role: "user", text: request.prompt },
      ];

      const assembled: AssembledRequest = {
        // The skill index travels with the instructions, so a compaction that re-sends the system text
        // re-sends the catalogue with it — a folded Session must not lose the list of what it can load.
        instructions: instructionsWithSkills,
        // Derived from the newest `CompactionPart` in the stored transcript
        // (R34.6). Null for a Session that has never compacted, and null when the
        // store could not answer — a missing pin re-sends folded turns, which is
        // wasteful, where a fabricated one would drop turns the model needs.
        pin: pinFrom(compactionPartsFrom(stored)),
        mentions,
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
      const sessionModel = resolved.ref;
      const checkpoint = async () => {
        const driver = manager.driver(binding.runId);
        if (driver === null) throw new Error("The run lost its durable runtime owner.");
        await driver.checkpointNow();
      };
      const context: RunContext = {
        contextManifest: { entries: contextEntries },
        knowledgeCitations: knowledge.citations,
        runId: binding.runId,
        sessionId: binding.sessionId,
        messageId: binding.messageId,
        userMessageId: persistedUserMessage.id,
        provider: resolved.spec.id,
        model: resolved.modelId,
        languageModel: resolved.model,
        providerSearch: resolved.providerSearch,
        fallbackModels: effectiveFallbackModels,
        conversationMode: request.mode,
        permissionMode: request.permissionMode,
        checkpoint,
        instructions,
        request: assembled,
        bind: (writer, signal) => {
          const childUsage = { inputTokens: 0, outputTokens: 0, steps: 0 };
          const drainSubagentUsage = () => {
            const result = { ...childUsage };
            childUsage.inputTokens = 0;
            childUsage.outputTokens = 0;
            childUsage.steps = 0;
            return result;
          };
          scope = bindRun(writer, {
            runId: binding.runId,
            beforeEffects: checkpoint,
            freshPermissions: binding.freshPermissions,
            ...(binding.workspaceRunId === undefined
              ? {}
              : { workspaceRunId: binding.workspaceRunId }),
            ...(signal === undefined ? {} : { abortSignal: signal }),
            modelId: resolved.modelId,
            promptHash,
            submittedAt,
            sessionId: binding.sessionId,
            mode: request.mode,
            permissionMode: request.permissionMode,
            ...(request.policy === undefined ? {} : { policy: request.policy }),
            ...(request.hooks.length === 0 ? {} : { hooks: request.hooks }),
            workspace,
            workspaceRoot: env.workspaceRoot,
            ...(env.researchGrantKey === undefined
              ? {}
              : { researchGrantKey: env.researchGrantKey }),
            audit,
            mcpTools: offlineEnabled ? [] : mcpSnapshot.tools,
            offline: offlineEnabled,
            isolated: binding.isolated,
            ...(binding.taskCommandBudget === undefined
              ? {}
              : { taskCommandBudget: binding.taskCommandBudget }),
            // The child runs on the Run's own model and its own instructions, so a subagent is a
            // narrower agent rather than a differently-configured one. `binding.signal` is what makes
            // cancelling the Run cancel the children it is waiting on.
            ...(catalogue.skills.length === 0 ? {} : { skills: catalogue.skills }),
            ...(!binding.stagedTask
              ? {
                  subagent: {
                    executeChild: createManagedSubagentExecutor({
                      manager,
                      transcripts,
                      parentRunId: binding.runId,
                      sessionId: binding.sessionId,
                      provider: resolved.spec.id,
                      modelId: resolved.modelId,
                      model: resolved.model,
                      ...(signal === undefined ? {} : { signal }),
                      maxDurationMs: request.budgets?.maxDurationMs,
                      maxOutputTokens: Math.max(
                        1,
                        Math.floor((request.budgets?.maxOutputTokens ?? 12000) / 6),
                      ),
                      maxContextTokens: request.budgets?.maxContextTokens,
                      tokenMeter: binding.tokenMeter,
                      onProgress: (progress) => {
                        writer.activity({ activityId: progress.childRunId, progress });
                      },
                      onUsage: (usage) => {
                        childUsage.inputTokens += usage.inputTokens;
                        childUsage.outputTokens += usage.outputTokens;
                        childUsage.steps += usage.steps;
                      },
                    }),
                    model: resolved.model,
                    // The index too: a child that is told about a skill it cannot load, or can load one it was
                    // never told about, is a child working from a different prompt than its parent.
                    instructions: instructionsWithSkills,
                    ...(signal === undefined ? {} : { signal }),
                  },
                }
              : {}),
          });
          approvalsByRun.set(binding.runId, scope.approvals);
          return {
            descriptors: scope.descriptors,
            providerTools: scope.providerTools,
            drainSubagentUsage,
          };
        },
        // R34.1's automatic fold, finally supplied. Every piece of it existed —
        // `compactIfNeeded`, the threshold, the writer, the pin the next Run reads —
        // and the one missing part was this key, so a Session grew until the provider
        // refused it. The summariser is the routed auxiliary generator, so the fold
        // runs on the cheapest model on the *same* provider (UR10.2) and reports
        // which one it was (UR10.3) — unless this Session pinned a summariser, which
        // the request carries and the policy prefers over its own arithmetic (UR10.4).
        compaction: request.contextManifest?.entries.some(isWorkspaceSnapshot)
          ? undefined
          : {
              summarise: async (input) => {
                const outcome = await runAuxGenerate({
                  taskClass: "summarisation",
                  selected: sessionModel,
                  ...(request.pins === undefined ? {} : { pins: request.pins }),
                  system: SUMMARISE_SYSTEM,
                  prompt: buildSummarisePrompt(input),
                  maxOutputTokens: Math.min(
                    input.maxTokens,
                    request.budgets?.maxOutputTokens ?? input.maxTokens,
                  ),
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
        // Bound to this Run's provider, so R13.7's card can name it.
        classifyError: createRunErrorClassifier({
          provider: resolved.spec.label,
          model: resolved.modelId,
        }),
        estimateCostCents: estimateCostCentsFor(resolved.spec.id, resolved.modelId),
        signal: binding.signal,
        steering: binding.steering,
        budgets: request.budgets,
        tokenMeter: binding.tokenMeter,
        temperature: request.sampling?.temperature,
        topP: request.sampling?.topP,
        maxOutputTokens: request.sampling?.maxTokens,
        providerOptions: providerOptionsFor(request, resolved.spec.id),
        now,
      };

      // Released on settlement rather than on the last chunk: an approval can still be
      // decided while the cancel grace runs, and dropping the registry early would turn a
      // late approval into a 404 on a Run that is still open.
      void manager.driver(binding.runId)?.settled.then(() => {
        approvalsByRun.get(binding.runId)?.releaseRun(binding.runId);
        approvalsByRun.delete(binding.runId);
      });

      const checkpointMessages = (messages: readonly ZocUIMessage[]) => [
        persistedUserMessage,
        ...messages.map((message) => ({
          ...message,
          metadata: {
            ...message.metadata,
            contextManifest: { entries: contextEntries },
            knowledgeCitations: knowledge.citations,
          } as ZocUIMessage["metadata"],
        })),
      ];
      if (request.userMessageId !== undefined)
        await transcripts.checkpoint({
          sessionId: binding.sessionId,
          runId: binding.runId,
          messages: [persistedUserMessage],
          aborted: false,
        });
      binding.persistOnCheckpoint?.(async (messages, aborted) =>
        transcripts.checkpoint({
          sessionId: binding.sessionId,
          runId: binding.runId,
          messages: checkpointMessages(messages),
          aborted,
        }),
      );
      binding.persistOnSettled?.(async (messages, aborted) => {
        await transcripts.persist({
          sessionId: binding.sessionId,
          runId: binding.runId,
          messages: [
            persistedUserMessage,
            ...messages.map((message) => ({
              ...message,
              metadata: {
                ...message.metadata,
                contextManifest: { entries: contextEntries },
                knowledgeCitations: knowledge.citations,
              } as ZocUIMessage["metadata"],
            })),
          ],
          aborted,
        });
      });
      return streamRun(context);
    };
  }

  function candidateFor(resolved: ReturnType<typeof resolveModel>): RunModelCandidate {
    return {
      provider: resolved.spec.id,
      model: resolved.modelId,
      languageModel: resolved.model,
      providerSearch: resolved.providerSearch,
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
