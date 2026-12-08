/**
 * The server-held permission gate — zoc-agent-chat-rebuild R11.2–R11.7, R11.9,
 * R11.11, R32.5, R32.7–R32.9, R32.12.
 *
 * Feature: zoc-agent-chat-rebuild, R11.2, R11.7, R11.9, R11.11, R32.5, R32.7.
 *
 * ## Two gates, composed in one direction only
 *
 * `gated()` consults the **Capability_Policy first** and its refusals are
 * terminal. Table B — the Permission_Mode matrix — is reached only for a
 * `(kind, mode)` pair the Capability_Policy has already permitted.
 *
 * That order is the whole of R11.11, and inverting it is Amendment 1's worst
 * failure mode: evaluating permission first would raise an approval request for
 * something that can never be approved — a dialog whose only correct answer is
 * "you cannot", which is worse than a refusal because it implies the opposite.
 * So a capability-refused call **never becomes an approval prompt**, and a test
 * asserts the absence of the `PermissionRequestPart` rather than trusting it.
 *
 * ## The deferred lives *inside* `execute`
 *
 * Both gates await a promise inside the tool's `execute` rather than ending the
 * agent invocation and resuming it. The agent invocation never ends, so one Run
 * stays one stream with one `seq` space — and Plan_Approval allocates no second
 * Run identifier (R32.9). The AI SDK's native `needsApproval` would have ended
 * the loop and required a new message to resume it, which would have split one
 * user turn across two Runs.
 */

import { createHash } from "node:crypto";
import type { Capability, ToolKind } from "@zoc-studio/shared-types";

import { ErrorCode } from "../http/errors.ts";
import { captureApprovalInput } from "./approval-input.ts";
import { approvalPrompt } from "./approval-prompt.ts";
import type { HookRunner } from "../hooks/runner.ts";
import { capabilityOf, checkCapability, type CapabilityDecision } from "./capability-policy.ts";
import { detectDestructiveIntent } from "./destructive-intent.ts";
import {
  evaluatePermission,
  type ActionRequest,
  type Decision,
  type PermissionConfig,
} from "./engine.ts";

/** How long an approval request stays open before the call is cancelled (R11.9). */
export const APPROVAL_TIMEOUT_MS = 10 * 60 * 1000;

export type PermissionMode = "ask" | "auto" | "deny";

export type GrantScope = "call" | "run" | "workspace";

export type ForcedReason =
  | "out-of-plan-path"
  | "destructive"
  | "main-workspace"
  | "external-access";

export type ApprovalReason = "mode-ask" | ForcedReason;

export interface ApprovalOutcome {
  readonly decision: "approve" | "reject" | "timeout";
  readonly scope: GrantScope;
  /**
   * The subset of the call the user actually accepted (ui-rebuild UR2.5.8).
   *
   * Absent means "all of it", which is what the approval dock's plain Approve sends and what every
   * caller before per-hunk review sent. Present means the review card was used and the write must be
   * narrowed to exactly this — a decision that carries a selection and applies more than it is a
   * silent widening of what the user agreed to.
   */
  readonly selection?: ApprovalSelection;
}

/** What a narrowed approval accepted: hunks by id, and whole files that have no hunks to tick. */
export interface ApprovalSelection {
  readonly proposalId?: string;
  readonly hunkIds: readonly string[];
  /** Paths accepted at the file level — a hunkless rename, and nothing else today. */
  readonly acceptedFiles: readonly string[];
}

/** What the gate needs to emit. Supplied by the stream writer (task 9.1). */
export interface GateWriter {
  /** A Capability_Policy refusal. Does not end the Run (R32.12). */
  modeRefusal(toolName: string, code: string, message: string): void;
  /** A Table B refusal. Does not end the Run (R11.4). */
  toolRefusal(toolName: string, reason: string): void;
  /** A provider-defined tool omitted before dispatch, represented as a tool error. */
  providerToolRefusal?(toolName: string, reason: string): void;
  /** Return a decision writer when this request is stored in the canonical transcript. */
  approvalRequest(request: {
    requestId: string;
    proposalId?: string;
    toolName: string;
    kind: ToolKind;
    /** Bounded display of this exact action; never a permission or grant key. */
    prompt: string;
    reason: ApprovalReason;
    paths: readonly string[];
    offeredScopes: readonly GrantScope[];
    expiresAt: string;
  }): void | ((outcome: ApprovalOutcome) => void);
  approvalTimeout(toolName: string): void;
  /** `run-lifecycle{state:"awaiting-approval"}` for the plan gate (R32.8). */
  awaitingApproval(planId: string): void;
}

/** The pending-approval registry the HTTP approval route resolves against. */
export interface ApprovalBroker {
  /** Open a request and await its decision or the deadline. */
  request(input: {
    requestId: string;
    toolName: string;
    kind: ToolKind;
    reason: ApprovalReason;
    paths: readonly string[];
    offeredScopes: readonly GrantScope[];
    timeoutMs: number;
  }): Promise<ApprovalOutcome>;
}

/** Standing grants recorded from an earlier "this Run" / "this workspace" scope. */
export interface GrantLedger {
  covers(request: ActionRequest): boolean;
  record(request: ActionRequest, scope: GrantScope): void;
}

// Only requests constructed by this gate acquire an identity. Display text,
// policy names and model-supplied fields can never mint a reusable grant.
const grantIdentities = new WeakMap<ActionRequest, string>();

function bindGrantIdentity<A extends ActionRequest & { readonly paths: readonly string[] }>(
  request: A,
  input: {
    readonly boundary: "tool-call" | "provider-registration";
    readonly toolName: string;
    readonly kind: ToolKind;
    readonly workspaceRoot: string | null;
    readonly canonical: string;
    readonly approvalTarget?: string;
  },
): A {
  const identity = JSON.stringify([
    "approval-grant-v1",
    input.boundary,
    input.kind,
    input.toolName,
    input.workspaceRoot,
    input.approvalTarget ?? null,
    input.canonical,
  ]);
  grantIdentities.set(request, createHash("sha256").update(identity).digest("hex"));
  Object.freeze(request.paths);
  return Object.freeze(request);
}

export interface AuditLog {
  record(request: ActionRequest, decision: Decision, runId: string): void;
}

/** Run-scoped facts the gate reads. Never module state. */
export interface GateContext {
  readonly runId: string;
  /** The Conversation_Mode this Run was submitted in. Immutable (R7.11). */
  readonly mode: "ask" | "plan" | "agent";
  readonly permissionMode: PermissionMode;
  readonly policy: PermissionConfig;
  readonly workspaceRoot: string | null;
  /**
   * Plan_Approval for this Run (R32.9). Starts unapproved, transitions at most
   * once, and is scoped to the Run: never persisted, never inherited by a later
   * Run in the same Session.
   */
  planApproval: { approved: boolean; planId: string | null; approvedAt: string | null };
  /** Paths the approved plan declared. An out-of-plan write forces a prompt. */
  readonly planPaths: ReadonlySet<string>;
  readonly writer: GateWriter;
  readonly broker: ApprovalBroker;
  readonly grants: GrantLedger;
  readonly audit: AuditLog;
  /** Desktop_Core's effective policy at Run binding time. */
  readonly offline?: boolean;
  /** Explicit user defaults, bound by composition rather than widened by auto/all. */
  readonly requireMainWorkspaceApproval?: boolean;
  readonly requireExternalApproval?: boolean;
  /**
   * This Run's configured hooks (P2 item 17). Absent means none — a Run with no hooks costs no
   * extra await, and the gate is the only producer of `PreToolUse`/`PostToolUse` because it is the
   * one point every tool call passes through.
   */
  readonly hooks?: HookRunner;
  /** Injected so the timeout is testable without waiting ten minutes. */
  readonly approvalTimeoutMs?: number;
  readonly now?: () => Date;
  readonly newRequestId?: () => string;
}

/** The shape a refused tool call returns to the model. */
export interface Refusal {
  readonly ok: false;
  readonly refused: true;
  readonly tool: string;
  readonly code: string;
  readonly message: string;
  /** Always false: a refusal is a decision, not a transient failure. */
  readonly retryable: false;
}

function refusal(tool: string, code: string, message: string): Refusal {
  return { ok: false, refused: true, tool, code, message, retryable: false };
}

/** Normalise a path for plan-membership comparison. */
export function normalizePath(path: string): string {
  return path.replace(/\\/g, "/").replace(/^\.\//, "").replace(/\/+$/, "");
}

/** Commands that rewrite VCS history. Always force a prompt (R11.6). */
const VCS_HISTORY_REWRITES: readonly RegExp[] = [
  /\bgit\s+push\b[^\n]*(--force|-f)\b/i,
  /\bgit\s+reset\b[^\n]*--hard\b/i,
  /\bgit\s+rebase\b/i,
  /\bgit\s+filter-branch\b/i,
  /\bgit\s+filter-repo\b/i,
  /\bgit\s+commit\b[^\n]*--amend\b/i,
];

export function rewritesVcsHistory(command: string): boolean {
  return VCS_HISTORY_REWRITES.some((pattern) => pattern.test(command));
}

/** Describe a tool call as an `ActionRequest` the engine can evaluate. */
export function describeAction(
  kind: ToolKind,
  toolName: string,
  input: unknown,
): ActionRequest & { readonly paths: readonly string[] } {
  const args = (input ?? {}) as Record<string, unknown>;
  const paths = extractPaths(args);
  const command = typeof args.command === "string" ? args.command : toolName;
  const fullCommand = Array.isArray(args.args)
    ? `${command} ${(args.args as unknown[]).map(String).join(" ")}`
    : command;

  const destructive =
    kind === "write"
      ? paths.length === 0
        ? false
        : declaredDeletion(args)
      : kind === "execute"
        ? detectDestructiveIntent(fullCommand).destructive || rewritesVcsHistory(fullCommand)
        : false;

  return {
    kind: actionKindFor(kind),
    name: kind === "execute" ? fullCommand : toolName,
    ...(paths[0] !== undefined ? { target: paths[0] } : {}),
    destructive,
    readOnly: kind === "read" || kind === "search",
    network: kind === "network",
    // The native runner confines cwd and process lifetime, not filesystem/network access.
    // Only an execution adapter with enforced OS isolation may claim sandboxability.
    sandboxable: false,
    paths,
  };
}

function declaredDeletion(args: Record<string, unknown>): boolean {
  const files = Array.isArray(args.files) ? args.files : [];
  return files.some((file) => (file as { action?: string } | null)?.action === "delete");
}

function actionKindFor(kind: ToolKind): ActionRequest["kind"] {
  switch (kind) {
    case "write":
      return "fs";
    case "execute":
      return "terminal";
    case "mcp":
      return "mcp";
    default:
      return "agent_tool";
  }
}

function extractPaths(args: Record<string, unknown>): string[] {
  const paths: string[] = [];
  if (typeof args.path === "string") paths.push(args.path);
  if (Array.isArray(args.files)) {
    for (const file of args.files) {
      const entry = file as { path?: unknown; sourcePath?: unknown } | null;
      if (typeof entry?.path === "string") paths.push(entry.path);
      if (typeof entry?.sourcePath === "string") paths.push(entry.sourcePath);
    }
  }
  if (typeof args.cwd === "string") paths.push(args.cwd);
  return paths;
}

/**
 * The real forced-approval check, over the whole described request.
 *
 * Separate from `describeAction` because it needs every path the call touches,
 * not just the first one: a batch that writes eight in-plan files and one
 * out-of-plan file must prompt, and checking only `target` would miss it.
 */
export function forcedApprovalReasonFor(
  request: ActionRequest & { paths: readonly string[] },
  kind: ToolKind,
  ctx: Pick<GateContext, "planPaths" | "requireMainWorkspaceApproval" | "requireExternalApproval">,
): ForcedReason | null {
  if (ctx.requireMainWorkspaceApproval && (kind === "write" || kind === "execute"))
    return "main-workspace";
  if (
    ctx.requireExternalApproval &&
    (kind === "network" || kind === "mcp" || request.network === true)
  )
    return "external-access";
  if (kind === "write") {
    const outOfPlan = request.paths.some((path) => !ctx.planPaths.has(normalizePath(path)));
    // R11.5. An empty plan-path set means no plan was declared, so every write
    // is out of plan — which is the correct reading, not an edge case: a write
    // with no reviewed plan behind it is exactly what must prompt.
    if (outOfPlan) return "out-of-plan-path";
  }
  if (request.destructive === true) return "destructive";
  if (kind === "execute" && detectDestructiveIntent(request.name).destructive) {
    return "destructive";
  }
  if (kind === "execute" && rewritesVcsHistory(request.name)) return "destructive";
  return null;
}

export function offeredScopesFor(kind: ToolKind): readonly GrantScope[] {
  if (kind === "network") return ["run"];
  // A workspace-wide grant for a destructive command is a footgun, so the
  // broadest scope is withheld for `execute` rather than offered and regretted.
  return kind === "execute" ? ["call", "run"] : ["call", "run", "workspace"];
}

/**
 * Authorise a provider-executed tool before it is inserted into the registry.
 * Such a tool has no local `execute`, so the ordinary wrapper cannot intercept it.
 */
export async function authorizeProviderExecutedTool(
  ctx: GateContext,
  input: { readonly toolName: string; readonly kind: "network" },
): Promise<boolean> {
  const capability = capabilityOf(input.kind, { providerExecuted: true });
  const request = bindGrantIdentity(
    {
      ...describeAction(input.kind, input.toolName, {}),
      readOnly: capability === "read",
    },
    {
      boundary: "provider-registration",
      toolName: input.toolName,
      kind: input.kind,
      workspaceRoot: ctx.workspaceRoot,
      canonical: "{}",
    },
  );
  if (ctx.offline === true) {
    const reason = "Web search is unavailable while enforced offline mode is on.";
    (ctx.writer.providerToolRefusal ?? ctx.writer.toolRefusal)(input.toolName, reason);
    ctx.audit.record(request, { effect: "deny", reason: ErrorCode.OFFLINE }, ctx.runId);
    return false;
  }
  const verdict = checkCapability(ctx.mode, ctx.planApproval.approved, capability);
  if (!verdict.permitted) {
    const code = verdict.code as string;
    const message = verdict.message as string;
    ctx.writer.modeRefusal(input.toolName, code, message);
    ctx.audit.record(request, { effect: "deny", reason: code }, ctx.runId);
    return false;
  }

  if (ctx.permissionMode === "deny") {
    const reason = "Web search is blocked because permission mode is set to deny.";
    (ctx.writer.providerToolRefusal ?? ctx.writer.toolRefusal)(input.toolName, reason);
    ctx.audit.record(request, { effect: "deny", reason }, ctx.runId);
    return false;
  }

  if (
    (ctx.permissionMode === "auto" && !ctx.requireExternalApproval) ||
    ctx.grants.covers(request)
  ) {
    ctx.audit.record(
      request,
      { effect: "allow", reason: "Provider web search is allowed." },
      ctx.runId,
    );
    return true;
  }

  const timeoutMs = ctx.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS;
  const requestId = ctx.newRequestId?.() ?? `req_${ctx.runId}_web_search`;
  const offeredScopes = offeredScopesFor(input.kind);
  const expiresAt = new Date((ctx.now ?? (() => new Date()))().getTime() + timeoutMs).toISOString();
  const settleApproval = ctx.writer.approvalRequest({
    requestId,
    toolName: input.toolName,
    kind: input.kind,
    prompt: approvalPrompt({
      toolName: input.toolName,
      kind: input.kind,
      args: {},
      request,
      workspaceRoot: ctx.workspaceRoot,
    }),
    reason: "mode-ask",
    paths: [],
    offeredScopes,
    expiresAt,
  });
  const outcome = await ctx.broker.request({
    requestId,
    toolName: input.toolName,
    kind: input.kind,
    reason: "mode-ask",
    paths: [],
    offeredScopes,
    timeoutMs,
  });
  if (typeof settleApproval === "function") settleApproval(outcome);
  if (outcome.decision === "timeout") {
    ctx.writer.approvalTimeout(input.toolName);
    ctx.audit.record(request, { effect: "deny", reason: "approval timed out" }, ctx.runId);
    return false;
  }
  if (outcome.decision === "reject") {
    ctx.audit.record(request, { effect: "deny", reason: "rejected by the user" }, ctx.runId);
    return false;
  }

  const scope = offeredScopes.includes(outcome.scope) ? outcome.scope : "call";
  ctx.grants.record(request, scope);
  ctx.audit.record(request, { effect: "allow", reason: `approved for this ${scope}` }, ctx.runId);
  return true;
}

/**
 * Wrap a tool's `execute` in both gates.
 *
 * Returns a function with the same signature, so the registry stays free of
 * policy and the tool definition does not change shape.
 */
export function createGate(ctx: GateContext) {
  const now = ctx.now ?? (() => new Date());
  const timeoutMs = ctx.approvalTimeoutMs ?? APPROVAL_TIMEOUT_MS;
  let requestCounter = 0;
  const newRequestId = ctx.newRequestId ?? (() => `req_${ctx.runId}_${(requestCounter += 1)}`);

  return function gated<A, R>(
    toolName: string,
    kind: ToolKind,
    execute: (args: A) => Promise<R>,
    declared?: {
      userDeclaredCapability?: Capability;
      providerExecuted?: boolean;
      /**
       * Narrow the call to what the user accepted, before it runs (ui-rebuild UR2.5.8).
       *
       * Opt-in and used by exactly one tool: `workspace_apply_hunks`, whose review surface lets the
       * user tick individual hunks. It lives here rather than in the tool because the selection
       * arrives with the *decision*, and the decision is the gate's to receive — a tool reading it
       * would need the request id the gate mints.
       *
       * Returning `null` refuses the call. That is the important arm: a selection that matches
       * nothing must not fall through to writing everything.
       */
      narrow?: (args: A, selection: ApprovalSelection) => A | null;
      proposalIdentity?: (args: A) => string;
      requireHumanApproval?: boolean;
      approvalTarget?: (args: A) => string;
    },
  ): (args: A) => Promise<R> {
    return async function gatedExecute(argsIn: A): Promise<R> {
      let captured: ReturnType<typeof captureApprovalInput<A>>;
      try {
        captured = captureApprovalInput(argsIn);
      } catch {
        const message = "The tool input is not a complete JSON action and cannot be approved.";
        ctx.writer.toolRefusal(toolName, message);
        return refusal(toolName, "invalid_tool_input", message) as unknown as R;
      }
      let args = captured.args;
      const workspaceRoot = ctx.workspaceRoot;
      // ── Gate 1: Capability_Policy (R11.11, R32.12) ────────────────────
      const capability = capabilityOf(kind, declared);
      // `mcp` is a transport kind, not an effect. A user-declared read-only MCP
      // tool must therefore reach Permission_Mode as read-only; otherwise `deny`
      // and `ask` would treat the declaration as execute even though the
      // Capability_Policy correctly narrowed it (R26.3/R26.5).
      const approvalTarget = declared?.approvalTarget?.(args);
      const request = bindGrantIdentity(
        {
          ...describeAction(kind, toolName, args),
          ...(approvalTarget === undefined
            ? {}
            : {
                paths: [approvalTarget],
                target: approvalTarget,
                network: true,
                host: new URL(approvalTarget).hostname,
              }),
          readOnly: capability === "read",
        },
        {
          boundary: "tool-call",
          kind,
          toolName,
          workspaceRoot,
          canonical: captured.canonical,
          approvalTarget,
        },
      );
      const verdict: CapabilityDecision = checkCapability(
        ctx.mode,
        ctx.planApproval.approved,
        capability,
      );
      if (!verdict.permitted) {
        const code = verdict.code as string;
        const message = verdict.message as string;
        ctx.writer.modeRefusal(toolName, code, message);
        ctx.audit.record(request, { effect: "deny", reason: code }, ctx.runId);
        // Terminal. Table B is never consulted, so no approval prompt is raised
        // for something that cannot be approved.
        return refusal(toolName, code, message) as unknown as R;
      }

      // ── Gate 2: Permission_Mode, over what gate 1 permitted ───────────
      const forced =
        declared?.requireHumanApproval === true
          ? "external-access"
          : forcedApprovalReasonFor(request, kind, ctx);
      const protections = evaluatePermission(
        { ...ctx.policy, runMode: "all" },
        request,
        workspaceRoot,
      );
      const decision: Decision =
        ctx.permissionMode === "deny" && request.readOnly !== true
          ? { effect: "deny", reason: "Permission mode is set to deny." }
          : protections.effect !== "allow"
            ? protections
            : forced !== null
              ? { effect: "prompt", reason: forced }
              : ctx.permissionMode === "auto" && ctx.policy.runMode !== "sandboxed"
                ? { effect: "allow", reason: "Permission mode is set to auto." }
                : evaluatePermission(ctx.policy, request, workspaceRoot);

      if (decision.effect === "deny") {
        // R11.4: names the blocked tool and does not end the Run.
        ctx.writer.toolRefusal(toolName, decision.reason);
        ctx.audit.record(request, decision, ctx.runId);
        return refusal(toolName, "permission_denied", decision.reason) as unknown as R;
      }

      if (
        decision.effect === "prompt" &&
        (declared?.requireHumanApproval === true ||
          forced === "main-workspace" ||
          declared?.proposalIdentity !== undefined ||
          !ctx.grants.covers(request))
      ) {
        const requestId = newRequestId();
        const expiresAt = new Date(now().getTime() + timeoutMs).toISOString();
        const reason: ApprovalReason = forced ?? "mode-ask";
        const offeredScopes =
          declared?.requireHumanApproval === true ? (["call"] as const) : offeredScopesFor(kind);

        const settleApproval = ctx.writer.approvalRequest({
          requestId,
          ...(declared?.proposalIdentity ? { proposalId: declared.proposalIdentity(args) } : {}),
          toolName,
          kind,
          prompt: approvalPrompt({
            toolName,
            kind,
            args,
            request,
            workspaceRoot,
            ...(declared?.proposalIdentity ? { proposalId: declared.proposalIdentity(args) } : {}),
          }),
          reason,
          paths: request.paths,
          offeredScopes,
          expiresAt,
        });

        const outcome = await ctx.broker.request({
          requestId,
          toolName,
          kind,
          reason,
          paths: request.paths,
          offeredScopes,
          timeoutMs,
        });
        if (typeof settleApproval === "function") settleApproval(outcome);

        if (outcome.decision === "timeout") {
          ctx.writer.approvalTimeout(toolName);
          ctx.audit.record(request, { effect: "deny", reason: "approval timed out" }, ctx.runId);
          return refusal(
            toolName,
            "permission_timeout",
            "The approval request timed out, so the action was cancelled.",
          ) as unknown as R;
        }
        if (outcome.decision === "reject") {
          ctx.audit.record(request, { effect: "deny", reason: "rejected by the user" }, ctx.runId);
          return refusal(
            toolName,
            "permission_denied",
            "You declined this action.",
          ) as unknown as R;
        }
        if (
          declared?.proposalIdentity &&
          outcome.selection?.proposalId !== declared.proposalIdentity(args)
        ) {
          const message = "Review and select the exact proposed changes before applying them.";
          ctx.writer.toolRefusal(toolName, message);
          ctx.audit.record(request, { effect: "deny", reason: message }, ctx.runId);
          return refusal(toolName, "proposal_mismatch", message) as unknown as R;
        }
        // A narrowed approval applies to less than was asked for (UR2.5.8), and
        // cannot grant the full original action to any later call.
        if (outcome.selection !== undefined && declared?.narrow !== undefined) {
          const narrowed = declared.narrow(args, outcome.selection);
          if (narrowed === null) {
            const message =
              "Nothing in that selection could be applied — the hunks it named are not in this call.";
            ctx.writer.toolRefusal(toolName, message);
            ctx.audit.record(request, { effect: "deny", reason: message }, ctx.runId);
            return refusal(toolName, "empty_selection", message) as unknown as R;
          }
          args = captureApprovalInput(narrowed).args;
        }
        // R11.7: record only a complete approved action and an offered scope.
        ctx.grants.record(
          request,
          declared?.requireHumanApproval === true ||
            outcome.selection !== undefined ||
            !offeredScopes.includes(outcome.scope)
            ? "call"
            : outcome.scope,
        );
      }

      ctx.audit.record(request, decision, ctx.runId);

      // ── Hooks, over what both gates permitted (P2 item 17) ────────────
      //
      // Last, on purpose. A `PreToolUse` hook runs arbitrary shell, so it must not fire for a call
      // the policy was going to refuse anyway — and it must not fire before the user has approved
      // the call it is inspecting. A hook's veto is therefore narrower than the gate's: it can only
      // refuse what was already allowed.
      if (ctx.hooks !== undefined) {
        const outcome = await ctx.hooks.preToolUse(toolName);
        if (outcome.blocked) {
          const message = outcome.reason ?? "A PreToolUse hook blocked this call.";
          ctx.writer.toolRefusal(toolName, message);
          ctx.audit.record(request, { effect: "deny", reason: message }, ctx.runId);
          return refusal(toolName, "hook_blocked", message) as unknown as R;
        }
        const result = await execute(args);
        // After the result, and not in a `finally`: a call that threw did not complete, and a
        // formatter told it did would run against a tree the tool never wrote.
        await ctx.hooks.postToolUse(toolName);
        return result;
      }
      return execute(args);
    };
  };
}

export type Gated = ReturnType<typeof createGate>;

/**
 * A simple in-memory grant ledger scoped to one Run (R11.7).
 *
 * `call` scope records nothing — it covers exactly the call that was approved,
 * and that call is already proceeding. Recording it would make the *next*
 * identical call skip its prompt, which is the `run` scope the user did not pick.
 */
export function createGrantLedger(): GrantLedger {
  const runGrants = new Set<string>();
  const workspaceGrants = new Set<string>();

  return {
    covers(request) {
      const key = grantIdentities.get(request);
      return key !== undefined && (runGrants.has(key) || workspaceGrants.has(key));
    },
    record(request, scope) {
      if (scope === "call") return;
      const key = grantIdentities.get(request);
      if (key === undefined) return;
      if (scope === "run") runGrants.add(key);
      else workspaceGrants.add(key);
    },
  };
}

/**
 * A bounded audit log, matching the 500-entry ceiling the `lib` original keeps.
 */
export function createAuditLog(limit = 500): AuditLog & {
  entries(): ReadonlyArray<{
    at: string;
    runId: string;
    kind: string;
    name: string;
    effect: string;
    reason: string;
  }>;
} {
  const entries: Array<{
    at: string;
    runId: string;
    kind: string;
    name: string;
    effect: string;
    reason: string;
  }> = [];
  return {
    record(request, decision, runId) {
      entries.push({
        at: new Date().toISOString(),
        runId,
        kind: request.kind,
        name: request.name,
        effect: decision.effect,
        reason: decision.reason,
      });
      if (entries.length > limit) entries.splice(0, entries.length - limit);
    },
    entries: () => entries,
  };
}
