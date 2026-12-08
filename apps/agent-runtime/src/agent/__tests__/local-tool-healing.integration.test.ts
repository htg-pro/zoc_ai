/**
 * A local model's prose tool call reaches the tool loop.
 *
 * Feature: zoc-agent-chat-rebuild, production-plan P2 task 12 (tool-call healing).
 */
/**
 * A local model's text-written tool call, driven through the **real** agent loop — P2 items 12 and 14.
 *
 * ## The gap this closes
 *
 * `tools/__tests__/heal-local-tool-calls.test.ts` drives the middleware's `TransformStream` directly, so
 * it proves the parts that come *out*. It cannot prove the thing that actually matters: that
 * `ToolLoopAgent` accepts a synthesised `tool-call` part and calls the tool's `execute`. That is a
 * contract with `ai@6`, not with our own transform, and the only way to assert it is to run the loop.
 *
 * Which is also why this is the closest reachable stand-in for the P2 exit test. A true end-to-end run
 * needs Desktop_Core (for the bridge that `workspace_list`/`workspace_grep` reach), the Python gateway,
 * and llama-server holding a 27B — none of which a unit suite can stand up. What it *can* pin is the
 * link in that chain nothing else covers: dialect text in, executed tool out.
 *
 * The model here writes `<tool_call>{…}</tool_call>` into its **text** stream, exactly as a Qwen3.5 quant
 * does when llama-server's grammar does not recognise its template. Without the middleware that is prose
 * and the loop stops; with it the tool runs.
 */
import { describe, expect, it } from "vitest";
import { tool, wrapLanguageModel } from "ai";
import { MockLanguageModelV3, convertReadableStreamToArray, simulateReadableStream } from "ai/test";
import { z } from "zod";

import { streamRun, type RunContext } from "../build-agent.ts";
import { COMPLETION_TOOL, type ToolDescriptor } from "../../tools/registry.ts";
import { healLocalToolCalls } from "../../tools/heal-local-tool-calls.ts";

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV3["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

function usage(): Extract<StreamPart, { type: "finish" }>["usage"] {
  return {
    inputTokens: { total: 10, noCache: 10, cacheRead: 0, cacheWrite: 0 },
    outputTokens: { total: 5, text: 5, reasoning: 0 },
  };
}

const completion: ToolDescriptor = {
  name: COMPLETION_TOOL,
  kind: "read",
  description: "",
  tool: tool({ description: "", inputSchema: z.object({ summary: z.string() }) }),
};

/** Per-character deltas — the worst case, where no single chunk holds the marker. */
const deltas = (text: string, id = "answer"): StreamPart[] =>
  [...text].map((ch) => ({ type: "text-delta", id, delta: ch }) as StreamPart);

/** A turn that writes `body` as text, then finishes with `stop` — no native tool call anywhere. */
function textOnlyTurn(body: string): StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "answer" },
    ...deltas(body),
    { type: "text-end", id: "answer" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage: usage() },
  ];
}

/** The second turn: the loop's next step, which ends the run. */
function completionTurn(): StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    {
      type: "tool-call",
      toolCallId: "complete",
      toolName: COMPLETION_TOOL,
      input: '{"summary":"done"}',
    },
    { type: "finish", finishReason: { unified: "tool-calls", raw: undefined }, usage: usage() },
  ];
}

/**
 * Run the loop against a model whose first turn is `body` as text, with the healing middleware wrapped
 * around it exactly as `providers/registry.ts` wraps the local provider.
 *
 * Returns the tool's recorded calls, so a test asserts what actually executed rather than what was
 * emitted — the distinction this file exists for.
 */
async function runWith(
  body: string,
  options: { heal?: boolean } = {},
): Promise<{ executed: unknown[] }> {
  const executed: unknown[] = [];
  const listFiles: ToolDescriptor = {
    name: "workspace_list",
    kind: "read",
    description: "",
    tool: tool({
      description: "",
      inputSchema: z.object({ path: z.string().default("") }),
      execute: async (args) => {
        executed.push(args);
        return { ok: true, entries: [], truncated: false };
      },
    }),
  };

  const turns = [textOnlyTurn(body), completionTurn()];
  let turn = 0;
  const base = new MockLanguageModelV3({
    doStream: async () => ({
      stream: simulateReadableStream({
        chunks: turns[Math.min(turn++, turns.length - 1)] ?? [],
        initialDelayInMs: null,
        chunkDelayInMs: null,
      }),
    }),
  });

  const context: RunContext = {
    runId: "run-heal",
    sessionId: "session-heal",
    messageId: "message-heal",
    provider: "local",
    model: "qwen3.8-27b",
    // Wrapped the same way the local provider is, so this asserts the composition and not a copy of it.
    languageModel:
      options.heal === false
        ? base
        : wrapLanguageModel({ model: base, middleware: healLocalToolCalls() }),
    conversationMode: "agent",
    permissionMode: "auto",
    instructions: { instructions: "BASE", appliedSources: [], skipped: [] },
    request: {
      instructions: "BASE",
      pin: null,
      mentions: [],
      toolSchemas: [],
      messages: [{ id: "user", role: "user", text: "list the src directory" }],
      contextLimit: 128_000,
      sessionMessageCount: 1,
    },
    bind: () => ({
      descriptors: [listFiles, completion],
      providerTools: {
        authorizeWebSearch: async () => false,
        descriptorsFor: () => [listFiles, completion],
      },
    }),
  };

  await convertReadableStreamToArray(streamRun(context));
  return { executed };
}

describe("a local model's text-written tool call reaches the tool", () => {
  it("executes the tool the model wrote as prose", async () => {
    // The whole point, end to end through `ToolLoopAgent`: `<tool_call>` in the text stream becomes a
    // real call, and the tool's `execute` runs with the arguments the model meant.
    const { executed } = await runWith(
      '<tool_call>{"name":"workspace_list","arguments":{"path":"src"}}</tool_call>',
    );
    expect(executed).toEqual([{ path: "src" }]);
  });

  it("does nothing without the middleware — which is the bug this closes", async () => {
    // The same turn, unwrapped. The loop sees prose, no tool runs, and the model has narrated an action
    // it never took. This is what every local-model run did before item 12.
    const { executed } = await runWith(
      '<tool_call>{"name":"workspace_list","arguments":{"path":"src"}}</tool_call>',
      { heal: false },
    );
    expect(executed).toEqual([]);
  });

  it("executes a call whose arguments needed repairing", async () => {
    // Items 12's two halves together: the dialect is found *and* its malformed JSON is healed. Unquoted
    // keys and a trailing comma both used to drop the call silently.
    const { executed } = await runWith(
      "<tool_call>{name: 'workspace_list', arguments: {path: 'src/lib',}}</tool_call>",
    );
    expect(executed).toEqual([{ path: "src/lib" }]);
  });

  it("executes a call the stream cut short", async () => {
    // A local model running out of budget mid-call is ordinary. The truncation close means the turn is
    // still actionable rather than lost.
    const { executed } = await runWith('<tool_call>{"name":"workspace_list","arguments":{"path":"src"');
    expect(executed).toEqual([{ path: "src" }]);
  });

  it("runs nothing when the model only talked about a tool call", async () => {
    // The false-alarm path, asserted where it counts: prose that mentions the marker must not fabricate
    // a call. A middleware that guessed here would be worse than one that missed.
    const { executed } = await runWith("You would write [TOOL_CALLS] and then an array.");
    expect(executed).toEqual([]);
  });

  it("reads a markerless bare-JSON call, because the tool was offered", async () => {
    // The Llama-3.2 dialect: no marker at all. Held only because this request offered tools, and
    // resolved against their names — `workspace_list` is one, so the object is a call.
    const { executed } = await runWith('{"name":"workspace_list","parameters":{"path":"."}}');
    expect(executed).toEqual([{ path: "." }]);
  });

  it("leaves a bare object naming no offered tool as text", async () => {
    const { executed } = await runWith('{"name":"delete_everything","parameters":{}}');
    expect(executed).toEqual([]);
  });
});
