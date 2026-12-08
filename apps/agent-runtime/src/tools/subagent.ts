/**
 * Subagents — P2 item 15, and the answer to `MissingSubsystems.tsx`'s "No subagents in this build".
 *
 * Feature: zoc-agent-chat-rebuild, production-plan P2 task 15 (subagents).
 *
 * ## Why this is a tool and not an MCP server
 *
 * The plan says "subagents via MCP, following `claude_subagent_mcp.py`", and the reason those three
 * references are MCP servers is that their *parent* is someone else's CLI: you cannot add a tool to
 * `claude` or `codex`, so you hand them a server and they need no special-casing. ZOC owns its parent
 * loop, so the same shape here would mean this process starting a server, connecting to it as a client,
 * and speaking JSON-RPC to itself to reach a function three files away. That is the indirection
 * `hooks/runner.ts` declined for the same reason: one producer, one consumer, no bus.
 *
 * What the references actually contribute is the *contract* — a task in, a summary out, a budget the
 * parent sets, no shared transcript — and that is what this module implements.
 *
 * ## The child is read-only, and that is the whole safety argument
 *
 * A subagent gets Ask mode's registry: read, list, grep, search-context, and read-capability MCP
 * tools. It cannot apply hunks, run commands, or propose a plan.
 *
 * Not a placeholder for "writes later". R10.16 permits exactly one mutation path so that the plan, the
 * per-hunk review and the approval dock are unavoidable, and a writing subagent would have to raise an
 * approval request for a call the user never saw proposed — an approval prompt whose subject is
 * invisible is worse than no subagent. Fan-out reading is also the case that actually pays: the parent
 * spends 200 tokens on a summary instead of 20,000 on eight files it read to find one function.
 *
 * So the division is: children gather, the parent decides and writes.
 *
 * ## Three bounds, all set here rather than trusted to the model
 *
 * * {@link MAX_SUBAGENTS_PER_RUN} spawns per Run, counted in a closure the model cannot reach.
 * * {@link SUBAGENT_MAX_STEPS} steps per child, well under the parent's 40.
 * * the parent's `AbortSignal`, so cancelling a Run cancels the children it is waiting on (R25.3).
 *
 * And two guarantees checked at spawn time rather than asserted in a comment: the registry the child
 * is handed passes `assertReadOnlyRegistry`, and it carries no callable delegation tool of its own.
 * Both are properties of the *wiring* in `composition.ts`, which is exactly why they are verified here
 * — the failure mode of getting them wrong is silent and one edit away.
 *
 * A child that hits its step ceiling returns what it found so far rather than failing: a partial answer
 * is worth more to the parent than an error, and the step count says so plainly.
 */

import type { LanguageModel } from "ai";
import { tool, type Tool } from "ai";
import { z } from "zod";

import { buildAgent } from "../agent/build-agent.ts";
import { assertProviderCompletion, isAbortFailure } from "../agent/error-taxonomy.ts";
import { COMPLETION_TOOL, assertReadOnlyRegistry, type ToolDescriptor } from "./registry.ts";

/** The tool the parent calls. */
export const SUBAGENT_TOOL = "spawn_subagent";

/** How many children one Run may spawn in total. */
export const MAX_SUBAGENTS_PER_RUN = 6;

/** A child's step ceiling. Small on purpose: a subagent that needs 40 steps is the parent's job. */
export const SUBAGENT_MAX_STEPS = 12;

/** How much of a child's summary reaches the parent. A summary longer than this is not a summary. */
const SUMMARY_BUDGET = 8_000;

/**
 * What a subagent is told, appended to the Run's own instructions.
 *
 * Appended rather than replacing them, because the workspace's rules, the project's conventions and
 * the folded context are as true for a child as for the parent — and re-deriving them here would be a
 * second system prompt to keep in sync with `system-instructions.ts`.
 */
export const SUBAGENT_ADDENDUM = [
  "",
  "## You are a subagent",
  "",
  "A parent agent delegated one task to you. You have read-only tools: you can read, list, grep and",
  "search the workspace, and you cannot change it, run commands, or spawn a subagent of your own.",
  "",
  "Answer the task and nothing else. When you are done, call declare_complete with a summary that",
  "stands on its own — file paths, line numbers, and what you concluded. The parent sees only that",
  "summary, so anything you leave out is work it has to repeat.",
].join("\n");

export interface SubagentDeps {
  /** The Run's resolved model. A child on a different model would be a second routing decision. */
  readonly model: LanguageModel;
  /** The Run's assembled instructions; {@link SUBAGENT_ADDENDUM} is appended to them. */
  readonly instructions: string;
  /**
   * The child's registry, built per spawn.
   *
   * A thunk because it is built from the same context this tool ends up in, and because a fresh one
   * per child keeps a long Run's children from sharing anything but the workspace client.
   */
  readonly descriptors: () => readonly ToolDescriptor[];
  /** Passed to the child's tools untouched, as the parent's is. */
  readonly experimentalContext?: unknown;
  /** The parent Run's signal, so a cancelled Run does not leave a child talking to a provider. */
  readonly signal?: AbortSignal;
  /** Told when a child starts, finishes or is refused, so the operator log shows the fan-out. */
  readonly onEvent?: (message: string) => void;
  readonly maxSteps?: number;
  readonly maxSubagents?: number;
  /** Runtime composition always supplies the shared RunManager executor. */
  readonly executeChild?: (input: SubagentExecution) => Promise<ManagedSubagentResult>;
}

export interface SubagentExecution {
  readonly task: string;
  readonly label: string;
  readonly instructions: string;
  readonly descriptors: readonly ToolDescriptor[];
  readonly experimentalContext: unknown;
  readonly maxSteps: number;
}

export interface ManagedSubagentResult {
  readonly childRunId: string;
  readonly summary: string;
  readonly declared: boolean;
  readonly steps: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** What the parent gets back. A failure is a result, never a throw (R6.6). */
interface SubagentResult {
  readonly ok: boolean;
  readonly label?: string;
  readonly summary?: string;
  readonly steps?: number;
  /** True when the child stopped at its step ceiling rather than declaring itself done. */
  readonly truncated?: boolean;
  readonly code?: string;
  readonly message?: string;
  readonly retryable?: boolean;
  readonly childRunId?: string;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
}

/**
 * The summary a child produced.
 *
 * `declare_complete`'s *input* is the summary — it has no `execute`, so there is no output to read —
 * and the model's own last text is the fallback for a child that stopped at the step ceiling instead.
 */
function summaryOf(result: {
  readonly text?: string;
  readonly steps?: ReadonlyArray<{ readonly toolCalls?: ReadonlyArray<unknown> }>;
}): { summary: string; declared: boolean } {
  for (const step of [...(result.steps ?? [])].reverse()) {
    for (const call of step.toolCalls ?? []) {
      const named = call as { toolName?: unknown; input?: unknown };
      if (named.toolName !== COMPLETION_TOOL) continue;
      const summary = (named.input as { summary?: unknown } | null)?.summary;
      if (typeof summary === "string" && summary.trim().length > 0) {
        return { summary: summary.trim().slice(0, SUMMARY_BUDGET), declared: true };
      }
    }
  }
  const text = (result.text ?? "").trim();
  return { summary: text.slice(0, SUMMARY_BUDGET), declared: false };
}

/**
 * The parent's delegation tool.
 *
 * `read` kind, and not gated: a child can only do what a read-only registry allows, and every tool
 * inside it carries the parent's own gate. Tagging it `execute` would raise an approval prompt for
 * "may I read some files", which is the prompt fatigue R11.3 avoids by never gating reads.
 */
export function createSubagentTool(deps: SubagentDeps): Tool {
  const ceiling = deps.maxSubagents ?? MAX_SUBAGENTS_PER_RUN;
  const isCancelled = () => deps.signal?.aborted === true;
  let spawned = 0;

  return tool({
    description:
      "Delegate one self-contained investigation to a read-only subagent and get back a summary. " +
      "Use it when answering something would mean reading many files you do not need in full — " +
      "the child reads them and reports; you keep the context. It cannot change the workspace, " +
      "run commands, or delegate further.",
    inputSchema: z.object({
      task: z
        .string()
        .min(1)
        .max(8_000)
        .describe(
          "The whole task, written for someone who cannot see this conversation: what to find, " +
            "where to look, and what the answer should contain.",
        ),
      label: z
        .string()
        .max(64)
        .default("subagent")
        .describe("A short name for this child, shown in the log. E.g. 'auth-flow'."),
    }),
    execute: async ({ task, label }): Promise<SubagentResult> => {
      if (isCancelled()) {
        // Checked here rather than left to the provider: a cancelled Run must not open a new provider
        // call, and a mid-loop cancellation is exactly when the model's next step arrives anyway.
        return {
          ok: false,
          label,
          code: "cancelled",
          message: "The run was cancelled, so no subagent was started.",
          retryable: false,
        };
      }
      if (spawned >= ceiling) {
        const message = `This run has already spawned ${String(ceiling)} subagents, which is the limit. Do the rest of the work yourself.`;
        deps.onEvent?.(message);
        // Not retryable: retrying cannot make the budget larger, and a model told "retryable" will.
        return { ok: false, code: "subagent_budget_exhausted", message, retryable: false };
      }
      spawned += 1;
      deps.onEvent?.(`subagent ${label} started (${String(spawned)}/${String(ceiling)})`);

      const descriptors = deps.descriptors();
      // Asserted, not trusted to the wiring. Composition builds the child's registry by overriding
      // `mode` to `"ask"`, and if a later edit drops that override the child silently gains the
      // mutation path and the two execute tools — a change no test of *this* module would catch and no
      // user would see until a subagent wrote a file. So the guarantee is checked where it is relied
      // on, by the same assertion Ask mode's own registry passes.
      assertReadOnlyRegistry(descriptors);
      if (descriptors.some((entry) => entry.name === SUBAGENT_TOOL && entry.tool !== null)) {
        // Refused rather than trusted to the caller: a child with this tool recurses until the
        // provider bill or the stack runs out, and the check belongs where the recursion would be.
        throw new Error(
          `${SUBAGENT_TOOL} is in the child's registry, so a subagent could spawn subagents. ` +
            "Build the child's descriptors without it.",
        );
      }

      try {
        if (deps.executeChild !== undefined) {
          const result = await deps.executeChild({
            task,
            label,
            instructions: `${deps.instructions}\n${SUBAGENT_ADDENDUM}`,
            descriptors,
            experimentalContext: deps.experimentalContext ?? {},
            maxSteps: deps.maxSteps ?? SUBAGENT_MAX_STEPS,
          });
          return {
            ok: true,
            label,
            childRunId: result.childRunId,
            summary: result.summary,
            steps: result.steps,
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens,
            ...(result.declared ? {} : { truncated: true }),
          };
        }
        let stepFailure: { error: unknown } | null = null;
        const child = buildAgent({
          model: deps.model,
          instructions: `${deps.instructions}\n${SUBAGENT_ADDENDUM}`,
          descriptors,
          experimentalContext: deps.experimentalContext ?? {},
          maxSteps: deps.maxSteps ?? SUBAGENT_MAX_STEPS,
          onStepFailure: (error) => {
            stepFailure ??= { error };
          },
        });
        const result = await child.generate({
          messages: [{ role: "user", content: task }],
          ...(deps.signal === undefined ? {} : { abortSignal: deps.signal }),
        });
        if (stepFailure !== null) throw (stepFailure as { error: unknown }).error;
        assertProviderCompletion(result.finishReason);
        deps.signal?.throwIfAborted();
        const { summary, declared } = summaryOf(result);
        const steps = result.steps.length;
        deps.onEvent?.(
          `subagent ${label} finished in ${String(steps)} step${steps === 1 ? "" : "s"}${declared ? "" : " without declaring completion"}`,
        );
        return {
          ok: true,
          label,
          summary:
            summary.length > 0
              ? summary
              : "The subagent produced no summary. Treat this as no answer rather than an empty one.",
          steps,
          ...(declared ? {} : { truncated: true }),
        };
      } catch (error) {
        const message = error instanceof Error ? error.message : "The subagent failed.";
        // A cancellation mid-generate arrives as an `AbortError`, and retrying it is pointless — the
        // Run it belonged to is already going away. Read off the error rather than the signal, which
        // was checked before the call and says nothing about what happened during it.
        const aborted = isCancelled() || isAbortFailure(error);
        deps.onEvent?.(`subagent ${label} failed: ${message}`);
        // The parent decides what to do with a failed child, which is why this is a result: a throw
        // would end the whole Run over one delegation the parent could have done itself.
        return {
          ok: false,
          label,
          code: aborted ? "cancelled" : "subagent_failed",
          message,
          retryable: !aborted,
        };
      }
    },
  });
}

/** The descriptor, so the registry stays a list of entries rather than a set of special cases. */
export function subagentDescriptor(subagent: Tool | null): ToolDescriptor {
  return {
    name: SUBAGENT_TOOL,
    // `read`: the child's registry is read-only and each of its tools carries the parent's gate.
    kind: "read",
    description:
      "Delegate a read-only investigation to a subagent and get back a summary instead of the " +
      "files it had to read.",
    tool: subagent,
  };
}
