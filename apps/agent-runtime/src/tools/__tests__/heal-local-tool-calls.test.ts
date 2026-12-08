/**
 * The healing middleware's stream discipline.
 *
 * Feature: zoc-agent-chat-rebuild, production-plan P2 task 12 (tool-call healing).
 */
/**
 * The healing middleware's stream discipline — P2 item 12, the wiring half.
 *
 * The parser has its own corpus (`tool-call-parser.test.ts`); what these assert is the part a pure test
 * cannot: that a *stream* never leaks partial markup, that a false alarm is released rather than
 * swallowed, that a provider which produced its own call is left alone, and that a synthesised call
 * arrives with `finishReason.unified === "tool-calls"` — without which `ToolLoopAgent` reads the step as
 * a final answer and never runs the tool.
 *
 * The parts are driven through the transform directly rather than through a live model: the middleware's
 * contract is with the stream, and a fake provider would test the fake.
 */
import { describe, expect, it } from "vitest";

import { healLocalToolCalls } from "../heal-local-tool-calls.ts";

/** A `finish` part in the shape this SDK uses — `finishReason` is an object, not a string. */
const FINISH = {
  type: "finish" as const,
  finishReason: { unified: "stop" as const, raw: "stop" },
  usage: { inputTokens: 1, outputTokens: 1, totalTokens: 2 },
};

/** Push `parts` through the middleware's stream wrapper and collect what comes out. */
async function through(
  parts: readonly unknown[],
  tools?: readonly { name: string }[],
): Promise<Record<string, unknown>[]> {
  const middleware = healLocalToolCalls();
  const source = new ReadableStream({
    start(controller) {
      for (const part of parts) controller.enqueue(part);
      controller.close();
    },
  });
  const wrapped = await middleware.wrapStream?.({
    doStream: () => Promise.resolve({ stream: source } as never),
    doGenerate: () => Promise.resolve({} as never),
    params: (tools === undefined ? {} : { tools }) as never,
    model: {} as never,
  });
  const out: Record<string, unknown>[] = [];
  const reader = (wrapped as { stream: ReadableStream }).stream.getReader();
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    out.push(value as Record<string, unknown>);
  }
  return out;
}

/** Every text delta that reached the consumer, concatenated. */
const textOf = (parts: readonly Record<string, unknown>[]): string =>
  parts
    .filter((part) => part.type === "text-delta")
    .map((part) => String(part.delta))
    .join("");

const callsOf = (parts: readonly Record<string, unknown>[]) =>
  parts.filter((part) => part.type === "tool-call");

/** Split `text` into per-character deltas — the worst case for a marker straddling a chunk. */
const deltas = (text: string, id = "t0") =>
  [...text].map((ch) => ({ type: "text-delta", id, delta: ch }));

describe("a call written as text becomes a real tool call", () => {
  it("emits the call and never shows the markup", async () => {
    const parts = await through([
      { type: "text-start", id: "t0" },
      ...deltas('<tool_call>{"name":"ls","arguments":{"path":"/"}}</tool_call>'),
      FINISH,
    ]);
    const calls = callsOf(parts);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ toolName: "ls", input: '{"path":"/"}' });
    // The user must never see a fragment of the dialect. Half of `<tool_call>{"name":"l` reads as the
    // model malfunctioning, and it cannot be retracted once rendered.
    expect(textOf(parts)).toBe("");
  });

  it("sets the finish reason the agent loop needs to keep stepping", async () => {
    const parts = await through([
      { type: "text-start", id: "t0" },
      ...deltas('<tool_call>{"name":"ls","arguments":{}}</tool_call>'),
      FINISH,
    ]);
    const finish = parts.find((part) => part.type === "finish");
    expect(finish?.finishReason).toEqual({ unified: "tool-calls", raw: "stop" });
  });

  it("closes the text block before the call, not after it", async () => {
    // A `tool-call` inside an open text block is malformed: the consumer is still appending to a text
    // part it was never told had ended.
    const parts = await through([
      { type: "text-start", id: "t0" },
      ...deltas('<tool_call>{"name":"ls","arguments":{}}</tool_call>'),
      FINISH,
    ]);
    const order = parts.map((part) => part.type);
    expect(order.indexOf("text-end")).toBeLessThan(order.indexOf("tool-call"));
    expect(order.indexOf("tool-call")).toBeLessThan(order.indexOf("finish"));
  });

  it("survives a marker split across chunk boundaries", async () => {
    // Per-character deltas: no single chunk contains `<tool_call>`, so a per-chunk test would miss it.
    // The buffer is what the signal is tested against, and this is why.
    const parts = await through([
      { type: "text-start", id: "t0" },
      ...deltas('<tool_call>{"name":"grep","arguments":{"q":"x"}}</tool_call>'),
      FINISH,
    ]);
    expect(callsOf(parts)).toHaveLength(1);
  });

  it("does not leak the marker's own prefix while it is still arriving", async () => {
    // The bug this test caught. With per-character deltas the first ten characters of `<tool_call>` look
    // like ordinary text, and forwarding each on arrival put `<tool_call` in the transcript before the
    // eleventh made it recognisable. A trailing prefix of any signal is held until it is resolved.
    const parts = await through([
      { type: "text-start", id: "t0" },
      ...deltas('Sure. <tool_call>{"name":"ls","arguments":{}}</tool_call>'),
      FINISH,
    ]);
    // The prose before the marker still streams — holding everything would defeat the point.
    expect(textOf(parts)).toBe("Sure. ");
    expect(callsOf(parts)).toHaveLength(1);
  });
});

describe("text that only looks like a call", () => {
  it("releases a held false alarm verbatim rather than swallowing it", async () => {
    // A model discussing the protocol must stay readable. `[TOOL_CALLS]` here has no call after it, so
    // the hold is resolved by releasing the text, not by dropping the turn.
    const prose = "You would write [TOOL_CALLS] followed by an array.";
    const parts = await through([{ type: "text-start", id: "t0" }, ...deltas(prose), FINISH]);
    expect(textOf(parts)).toBe(prose);
    expect(callsOf(parts)).toHaveLength(0);
    // …and the finish reason is untouched: nothing was synthesised, so nothing should claim it was.
    expect(parts.find((part) => part.type === "finish")?.finishReason).toEqual({
      unified: "stop",
      raw: "stop",
    });
  });

  it("does not repeat prose it had already forwarded", async () => {
    // The `forwarded` cursor. Releasing the whole buffer on a false alarm would duplicate everything the
    // user had already read before the marker appeared.
    const parts = await through([
      { type: "text-start", id: "t0" },
      ...deltas("Reading the file. [TOOL_CALLS] is the marker."),
      FINISH,
    ]);
    expect(textOf(parts)).toBe("Reading the file. [TOOL_CALLS] is the marker.");
  });

  it("closes the text block exactly once on a false alarm", async () => {
    const parts = await through([
      { type: "text-start", id: "t0" },
      ...deltas("about [TOOL_CALLS] only"),
      { type: "text-end", id: "t0" },
      FINISH,
    ]);
    expect(parts.filter((part) => part.type === "text-end")).toHaveLength(1);
  });
});

describe("a provider that got it right is left alone", () => {
  it("passes a native tool call through and synthesises nothing", async () => {
    const parts = await through([
      { type: "tool-call", toolCallId: "native_0", toolName: "ls", input: "{}" },
      FINISH,
    ]);
    expect(callsOf(parts)).toHaveLength(1);
    expect(parts[0]).toMatchObject({ toolCallId: "native_0" });
    // The provider's own finish reason stands: overriding it would claim credit for a decision the
    // server already made.
    expect(parts.find((part) => part.type === "finish")?.finishReason).toEqual({
      unified: "stop",
      raw: "stop",
    });
  });

  it("stops healing for the rest of the turn once a native call arrives", async () => {
    // Text after a native call is commentary, not a second dialect to parse — parsing it would risk a
    // duplicate call for the same intent.
    const parts = await through([
      { type: "tool-call", toolCallId: "native_0", toolName: "ls", input: "{}" },
      { type: "text-start", id: "t0" },
      ...deltas('<tool_call>{"name":"rm","arguments":{}}</tool_call>'),
      FINISH,
    ]);
    expect(callsOf(parts).map((call) => call.toolCallId)).toEqual(["native_0"]);
  });
});

describe("the bare-JSON gate uses this request's own tools", () => {
  it("reads a leading bare object when the tool is registered", async () => {
    const parts = await through(
      [
        { type: "text-start", id: "t0" },
        ...deltas('{"name":"ls","parameters":{"path":"/"}}'),
        FINISH,
      ],
      [{ name: "ls" }],
    );
    expect(callsOf(parts)).toHaveLength(1);
  });

  it("leaves it as text when the name is not a tool this request offered", async () => {
    const text = '{"name":"totally_made_up","parameters":{}}';
    const parts = await through(
      [{ type: "text-start", id: "t0" }, ...deltas(text), FINISH],
      [{ name: "ls" }],
    );
    expect(callsOf(parts)).toHaveLength(0);
    expect(textOf(parts)).toBe(text);
  });
});
