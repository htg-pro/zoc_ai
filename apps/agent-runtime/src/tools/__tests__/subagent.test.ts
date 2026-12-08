/**
 * Subagents — P2 item 15.
 *
 * Feature: zoc-agent-chat-rebuild, production-plan P2 task 15 (subagents).
 *
 * Four properties, and each is a decision `subagent.ts` makes rather than delegates:
 * the summary comes from `declare_complete`'s *input*, the budget is counted where the model cannot
 * reach it, a child registry carrying the delegation tool is refused, and a failed child is a result.
 */

import { describe, expect, it, vi } from "vitest";
import { tool, type LanguageModel } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { z } from "zod";

import { COMPLETION_TOOL, type ToolDescriptor } from "../registry.ts";
import { createSubagentTool, SUBAGENT_TOOL, SUBAGENT_MAX_STEPS } from "../subagent.ts";

/** The child's registry: the terminal signal and one read tool, which is enough to be well-formed. */
function childDescriptors(): ToolDescriptor[] {
  return [
    {
      name: "workspace_read",
      kind: "read",
      description: "",
      tool: tool({
        description: "",
        inputSchema: z.object({ path: z.string() }),
        execute: async () => ({ ok: true, content: "x" }),
      }),
    },
    {
      name: COMPLETION_TOOL,
      kind: "read",
      description: "",
      tool: tool({ description: "", inputSchema: z.object({ summary: z.string() }) }),
    },
  ];
}

function usage() {
  return {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
}

/** A model that ends its first step by declaring completion with `summary`. */
function declaring(
  summary: string,
  finishReason: Awaited<
    ReturnType<MockLanguageModelV3["doGenerate"]>
  >["finishReason"]["unified"] = "tool-calls",
): LanguageModel {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [
        {
          type: "tool-call" as const,
          toolCallId: "done",
          toolName: COMPLETION_TOOL,
          input: JSON.stringify({ summary }),
        },
      ],
      finishReason: { unified: finishReason, raw: undefined },
      usage: usage(),
      warnings: [],
    }),
  });
}

/** A model that only ever answers with prose, so the loop runs to its step ceiling. */
function talking(text: string): LanguageModel {
  return new MockLanguageModelV3({
    doGenerate: async () => ({
      content: [{ type: "text" as const, text }],
      finishReason: { unified: "stop" as const, raw: undefined },
      usage: usage(),
      warnings: [],
    }),
  });
}

function subagent(
  model: LanguageModel,
  overrides: Partial<Parameters<typeof createSubagentTool>[0]> = {},
) {
  return createSubagentTool({
    model,
    instructions: "BASE",
    descriptors: childDescriptors,
    ...overrides,
  });
}

/** `execute` is always present on this tool; the cast is the SDK's optional-execute signature. */
async function run(
  tool_: ReturnType<typeof createSubagentTool>,
  input: { task: string; label?: string },
) {
  const execute = tool_.execute as (
    args: unknown,
    options: unknown,
  ) => Promise<Record<string, unknown>>;
  return execute({ label: "probe", ...input }, {});
}

describe("spawn_subagent", () => {
  it.each(["error", "content-filter", "length", "other"] as const)(
    "rejects a direct declared result with an incomplete %s provider finish",
    async (reason) => {
      const result = await run(subagent(declaring("Untrusted completion", reason)), {
        task: "inspect the parser",
      });
      expect(result).toMatchObject({ ok: false, code: "subagent_failed" });
      expect(result.summary).toBeUndefined();
    },
  );

  it("treats cancellation with a custom reason during generation as cancelled", async () => {
    const controller = new AbortController();
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        controller.abort(new Error("Parent stopped."));
        return {
          content: [
            {
              type: "tool-call" as const,
              toolCallId: "done",
              toolName: COMPLETION_TOOL,
              input: JSON.stringify({ summary: "Do not accept this result." }),
            },
          ],
          finishReason: { unified: "tool-calls" as const, raw: undefined },
          usage: usage(),
          warnings: [],
        };
      },
    });
    const result = await run(subagent(model, { signal: controller.signal }), { task: "inspect" });
    expect(result).toMatchObject({ ok: false, code: "cancelled", retryable: false });
  });

  it("answers with the summary the child declared, not its raw text", async () => {
    const result = await run(subagent(declaring("auth lives in src/auth.ts:42")), {
      task: "find the auth entry point",
    });
    expect(result.ok).toBe(true);
    expect(result.summary).toBe("auth lives in src/auth.ts:42");
    expect(result.label).toBe("probe");
    // Declared, so not truncated: the difference tells the parent whether to trust the answer.
    expect(result.truncated).toBeUndefined();
  });

  it("marks a child that never declared completion as truncated", async () => {
    const result = await run(subagent(talking("I read three files."), { maxSteps: 2 }), {
      task: "look around",
    });
    expect(result.ok).toBe(true);
    expect(result.truncated).toBe(true);
    expect(result.summary).toBe("I read three files.");
    expect(result.steps).toBe(1);
  });

  it("refuses past the budget without calling the model", async () => {
    const model = declaring("ok");
    const generate = vi.spyOn(model as MockLanguageModelV3, "doGenerate");
    const tool_ = subagent(model, { maxSubagents: 1 });

    expect((await run(tool_, { task: "one" })).ok).toBe(true);
    const second = await run(tool_, { task: "two" });
    expect(second.ok).toBe(false);
    expect(second.code).toBe("subagent_budget_exhausted");
    // Not retryable: retrying cannot enlarge a budget, and a model told otherwise will spend the turn
    // trying.
    expect(second.retryable).toBe(false);
    expect(generate).toHaveBeenCalledTimes(1);
  });

  it("refuses a child registry that can reach the workspace", async () => {
    const writing = subagent(declaring("ok"), {
      descriptors: () => [
        ...childDescriptors(),
        {
          name: "workspace_apply_hunks",
          kind: "write",
          description: "",
          tool: tool({ description: "", inputSchema: z.object({ planId: z.string() }) }),
        },
      ],
    });
    // The wiring override that makes the child read-only lives in `composition.ts`; this is the
    // assertion that notices when it is dropped, before a child writes anything.
    await expect(run(writing, { task: "write something" })).rejects.toThrow(/read-only/);
  });

  it("refuses a child registry that carries the delegation tool", async () => {
    const recursive = subagent(declaring("ok"), {
      descriptors: () => [
        ...childDescriptors(),
        {
          name: SUBAGENT_TOOL,
          kind: "read",
          description: "",
          tool: tool({ description: "", inputSchema: z.object({ task: z.string() }) }),
        },
      ],
    });
    // Thrown rather than returned: this is a construction bug in the runtime, not something the model
    // did, and a result would let it recurse on the next build.
    await expect(run(recursive, { task: "recurse" })).rejects.toThrow(/spawn subagents/);
  });

  it("reports a failed child as a result the parent can act on", async () => {
    const model = new MockLanguageModelV3({
      doGenerate: async () => {
        throw new Error("provider exploded");
      },
    });
    const result = await run(subagent(model), { task: "try" });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("subagent_failed");
    expect(result.message).toBe("provider exploded");
    expect(result.retryable).toBe(true);
  });

  it("starts no child at all once the run is cancelled", async () => {
    const controller = new AbortController();
    controller.abort();
    const model = declaring("ok");
    const generate = vi.spyOn(model as MockLanguageModelV3, "doGenerate");
    const result = await run(subagent(model, { signal: controller.signal }), {
      task: "too late",
    });
    expect(result.ok).toBe(false);
    expect(result.code).toBe("cancelled");
    expect(result.retryable).toBe(false);
    // The provider is never reached: a cancelled Run must not open a new call.
    expect(generate).not.toHaveBeenCalled();
  });

  it("keeps the child's step ceiling well under the parent's", () => {
    expect(SUBAGENT_MAX_STEPS).toBeLessThan(40);
  });
});
