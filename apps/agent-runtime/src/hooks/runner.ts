/**
 * The hooks runner — P2 item 17, and the answer to `MissingSubsystems.tsx`'s "No hook runner in this
 * build".
 *
 * Feature: zoc-agent-chat-rebuild, production-plan P2 task 17 (hooks runner).
 *
 * ## What that page said was missing, and what it actually needed
 *
 * > "A hook needs an event bus with named lifecycle points and a runner that can block a tool call.
 * > Neither exists in this build."
 *
 * The second half was true; the first half was not needed. An *event bus* is what you build when many
 * unrelated producers must reach many unrelated consumers. `PreToolUse` and `PostToolUse` have exactly
 * one producer — `permissions/gate.ts`, the single point every tool call passes through — so a bus
 * between them would be indirection with one publisher and one subscriber at each end.
 *
 * So this is a runner, called directly from the gate, and the "event bus" is the gate's own control
 * flow. `UserPromptSubmit`, `SessionStart` and `Stop` fire from elsewhere in the run driver and are not
 * in this increment; adding them is adding call sites, not architecture.
 *
 * ## Where a hook's command comes from
 *
 * The run request, and nowhere else — the same boundary `policy` crosses (P2 item 16). A hook is
 * arbitrary shell by design, so the one thing that must be structurally impossible is a *model*
 * supplying one. Nothing in this module reads a tool's arguments for a command, and the runner is
 * constructed from the request before any model output exists.
 *
 * ## Why it shells out through `workspace.runCommand`
 *
 * Not `child_process`. `runCommand` goes over the bridge to Desktop_Core, which confines the working
 * directory to the run's own root (`confine_for_run`) and records the execution. A hook therefore
 * inherits the same jail and the same audit trail as a command the agent runs itself — and an isolated
 * Run's hooks fire inside its worktree, which is the only correct place for a formatter to run.
 */

import { randomUUID } from "node:crypto";
import type { HookProgress } from "@zoc-studio/shared-types";
import type { RunCommandResult, WorkspaceOutcome } from "../tools/workspace-client.ts";
import type { ToolDescriptor } from "../tools/registry.ts";

/** The two lifecycle points a tool call passes through. */
export type HookEvent = "PreToolUse" | "PostToolUse";

/** One configured hook, as the run request carries it. */
export interface HookSpec {
  readonly event: HookEvent;
  /**
   * Which tools this fires for: an exact tool name, or `"*"` for all of them.
   *
   * A literal, not a pattern. Tool names are a closed set the surface can offer as a list, and a
   * user-supplied regex evaluated against every tool call is a foot-gun with no upside here — the same
   * reasoning that keeps `workspace_grep` literal.
   */
  readonly matcher?: string;
  readonly command: string;
  readonly args?: readonly string[];
  /**
   * Refuse the tool call when this hook exits non-zero. **`PreToolUse` only** — see
   * {@link createHookRunner}.
   */
  readonly blocking?: boolean;
  readonly timeoutMs?: number;
}

/** What the gate needs to know after the pre-hooks have run. */
export interface HookOutcome {
  readonly blocked: boolean;
  /** Present only on a block. Safe to show the user and to hand back to the model. */
  readonly reason?: string;
}

const ALLOWED: HookOutcome = Object.freeze({ blocked: false });

/** Longest a hook may hold a tool call, whatever it asks for. */
export const MAX_HOOK_TIMEOUT_MS = 60_000;
/** Applied when a hook names no timeout. Short, because the default should not be the slow one. */
export const DEFAULT_HOOK_TIMEOUT_MS = 10_000;
/** How much of a blocking hook's output reaches the refusal. Enough to act on, not a whole build log. */
const REASON_BUDGET = 2_000;

/** Does `spec` fire for `toolName`? */
function matches(spec: HookSpec, toolName: string): boolean {
  const matcher = spec.matcher?.trim();
  return matcher === undefined || matcher === "" || matcher === "*" || matcher === toolName;
}

/** The bounded timeout for one hook. */
function timeoutFor(spec: HookSpec): number {
  const asked = spec.timeoutMs ?? DEFAULT_HOOK_TIMEOUT_MS;
  return Math.min(Math.max(asked, 1), MAX_HOOK_TIMEOUT_MS);
}

/** The sentence a blocked tool call carries, from whichever stream the hook wrote to. */
function reasonFrom(spec: HookSpec, result: RunCommandResult): string {
  const output = (result.stderr.trim() || result.stdout.trim()).slice(0, REASON_BUDGET);
  const what = result.timedOut
    ? `timed out after ${String(timeoutFor(spec))} ms`
    : `exited ${String(result.exitCode ?? -1)}`;
  return output.length === 0
    ? `A PreToolUse hook (${spec.command}) ${what} and blocked this call.`
    : `A PreToolUse hook (${spec.command}) ${what} and blocked this call: ${output}`;
}

/** The runner as its one caller — `permissions/gate.ts` — holds it. */
export interface HookRunner {
  preToolUse: (toolName: string) => Promise<HookOutcome>;
  postToolUse: (toolName: string) => Promise<void>;
}

export interface HookRunnerDeps {
  readonly hooks: readonly HookSpec[];
  /** The audited, jailed command path — see the module note on why this and not `child_process`. */
  readonly runCommand: (request: {
    command: string;
    args?: readonly string[];
    timeoutMs?: number;
    runId?: string;
  }) => Promise<WorkspaceOutcome<RunCommandResult>>;
  readonly runId: string;
  readonly signal?: AbortSignal;
  readonly onProgress?: (activityId: string, progress: HookProgress) => void;
  /** Told when a hook fires, blocks, or fails, so the user can see it happened. */
  readonly onEvent?: (message: string) => void;
}

/**
 * A runner over one Run's configured hooks.
 *
 * Three rules, each enforced here rather than trusted to configuration:
 *
 * * **`PostToolUse` can never block.** The call has already happened; a veto after the fact would be a
 *   lie. `blocking: true` on a post-hook is ignored, not honoured.
 * * **A hook that cannot run does not fail the tool call**, unless it is a blocking pre-hook. A missing
 *   binary or an unreachable bridge is the *hook's* problem; letting it brick the agent would make
 *   configuring one a risk nobody should take.
 * * **A blocking hook's non-zero exit refuses the call and says why**, with the hook's own output. A
 *   refusal the model cannot read is one it will retry identically.
 */
export function createHookRunner(deps: HookRunnerDeps): HookRunner {
  const forEvent = (event: HookEvent, toolName: string) =>
    deps.hooks.filter((spec) => spec.event === event && matches(spec, toolName));

  /** Run one hook, reporting its result or the reason it could not run. */
  const fire = async (spec: HookSpec, toolName: string): Promise<RunCommandResult | null> => {
    const activityId = `hook_${randomUUID()}`;
    const progress = (state: HookProgress["state"], result?: RunCommandResult) =>
      deps.onProgress?.(activityId, {
        kind: "hook",
        event: spec.event,
        toolName,
        command: spec.command,
        state,
        exitCode: result?.exitCode ?? null,
        timedOut: result?.timedOut === true,
      });
    const blocked = spec.event === "PreToolUse" && spec.blocking === true;
    const failure = blocked ? "blocked" : "failed";
    let outcome: WorkspaceOutcome<RunCommandResult>;
    progress("running");
    try {
      deps.signal?.throwIfAborted();
      outcome = await deps.runCommand({
        command: spec.command,
        args: spec.args ?? [],
        timeoutMs: timeoutFor(spec),
        runId: deps.runId,
      });
    } catch (error) {
      // `runCommand` answers a `WorkspaceOutcome` for every failure it anticipates, and can still
      // reject — a malformed body from the bridge, or an injected transport in a test. Caught here
      // rather than left to propagate, because propagating turns "the hook could not run" into "the
      // tool call failed", and for a `PostToolUse` hook that means a *successful* write reported as
      // an error. That is the opposite of this module's stated rule.
      deps.onEvent?.(
        `hook ${spec.command} could not run: ${error instanceof Error ? error.message : "unknown error"}`,
      );
      progress(deps.signal?.aborted ? "cancelled" : failure);
      return null;
    }
    if (!outcome.ok) {
      deps.onEvent?.(`hook ${spec.command} could not run: ${outcome.message}`);
      progress(deps.signal?.aborted ? "cancelled" : failure);
      return null;
    }
    progress(
      deps.signal?.aborted
        ? "cancelled"
        : outcome.value.timedOut || outcome.value.exitCode !== 0
          ? failure
          : "completed",
      outcome.value,
    );
    return outcome.value;
  };

  return {
    async preToolUse(toolName) {
      for (const spec of forEvent("PreToolUse", toolName)) {
        const result = await fire(spec, toolName);
        deps.signal?.throwIfAborted();
        if (result === null) {
          // Could not run at all. A blocking hook that never executed must not silently permit the
          // call it was configured to police — that is the one case where a broken hook is fatal.
          if (spec.blocking === true) {
            return {
              blocked: true,
              reason: `A blocking PreToolUse hook (${spec.command}) could not run, so this call was refused.`,
            };
          }
          continue;
        }
        const failed = result.timedOut || result.exitCode !== 0;
        if (!failed) continue;
        if (spec.blocking !== true) {
          // Reported, not enforced: a non-blocking hook is a notification, and a user who wanted a veto
          // says so per hook.
          deps.onEvent?.(`hook ${spec.command} exited ${String(result.exitCode ?? -1)}`);
          continue;
        }
        const reason = reasonFrom(spec, result);
        deps.onEvent?.(reason);
        return { blocked: true, reason };
      }
      return ALLOWED;
    },

    async postToolUse(toolName) {
      for (const spec of forEvent("PostToolUse", toolName)) {
        const result = await fire(spec, toolName);
        // The original tool has finished. Preserve its receipt after a stopped post-hook.
        if (deps.signal?.aborted) return;
        if (result === null) continue;
        if (result.timedOut || result.exitCode !== 0) {
          // Never a block, however the hook is configured: the tool has already run.
          deps.onEvent?.(
            `PostToolUse hook ${spec.command} exited ${String(result.exitCode ?? -1)} (the call had already completed)`,
          );
        }
      }
    },
  };
}

/**
 * Apply a runner to the tools the gate never sees.
 *
 * `read` and `search` tools are not wrapped by `permissions/gate.ts` — R11.3 never gates a read, and
 * the registry deliberately builds no gated closure for one. That left a hole this function closes: a
 * hook whose matcher named `workspace_read` was accepted by the page, stored, sent on the run request
 * and then **never fired**, which is the worst of the three possible behaviours. Silence is not a
 * policy.
 *
 * Only the ungated kinds, so a gated tool is not hooked twice — its hooks run *inside* the gate, which
 * is what keeps a hook from firing for a call the policy was going to refuse. Here there is no decision
 * to be after, so the wrapper is the outermost thing and the ordering question does not arise.
 *
 * A descriptor with no `execute` is left exactly as it is: `declare_complete` is terminal *because*
 * nothing runs it (R11.3), and wrapping it would give the loop something to await and no way to stop.
 */
export function hookUngatedTools(
  descriptors: readonly ToolDescriptor[],
  runner: HookRunner,
): readonly ToolDescriptor[] {
  return descriptors.map((descriptor) => {
    if (descriptor.kind !== "read" && descriptor.kind !== "search") return descriptor;
    const execute = descriptor.tool?.execute;
    if (descriptor.tool === null || execute === undefined) return descriptor;
    const name = descriptor.name;
    return {
      ...descriptor,
      tool: {
        ...descriptor.tool,
        execute: async (args: never, options: never) => {
          const outcome = await runner.preToolUse(name);
          if (outcome.blocked) {
            // The same shape a gate refusal returns, so the model reads one vocabulary for "this call
            // did not happen and here is why" (R6.6).
            return {
              ok: false,
              refused: true,
              tool: name,
              code: "hook_blocked",
              message: outcome.reason ?? "A PreToolUse hook blocked this call.",
              retryable: false,
            };
          }
          const result = await execute(args, options);
          await runner.postToolUse(name);
          return result;
        },
      } as ToolDescriptor["tool"],
    };
  });
}
