/**
 * Reading a local model's tool calls out of its prose — P2 item 12, the wiring half.
 *
 * Feature: zoc-agent-chat-rebuild, production-plan P2 task 12 (tool-call healing).
 *
 * ## The failure this closes
 *
 * `@ai-sdk/openai-compatible` expects the server to return a well-formed `tool_calls` array.
 * `llama-server` only manages that when the model's chat template emits the exact shape its grammar
 * recognises, and a 30B quant frequently does not: it writes the call into the **text** stream in
 * whichever dialect its family was trained on. The AI SDK sees prose, `ToolLoopAgent` sees no tool call
 * and stops stepping, and the user watches the model narrate an action it never took.
 *
 * This middleware sits on the local provider only (`providers/registry.ts`) and turns that prose back
 * into `tool-call` stream parts. {@link parseToolCallsFromText} is the dialect knowledge; this file is
 * the stream discipline around it.
 *
 * ## Three rules the stream has to obey
 *
 * * **Never leak partial markup.** The moment {@link hasToolSignal} matches the buffer, text stops being
 *   forwarded. Half of `<tool_call>{"name":"wri` rendered into the transcript is worse than a delay:
 *   the user reads it as the model malfunctioning, and it cannot be retracted once shown.
 * * **Hold, do not swallow.** If the turn ends and the held text parsed to nothing, it was prose after
 *   all and is released verbatim. A model that merely *mentions* `[TOOL_CALLS]` must still be readable.
 * * **Defer to the provider.** If a native `tool-call` part arrives, the server's own grammar worked and
 *   this middleware does nothing at all — no double call, no competing parse.
 *
 * `finishReason` matters as much as the parts: a synthesised call must arrive with `tool-calls`, or the
 * agent loop treats the step as a final answer and never runs the tool it just parsed.
 */

import type { LanguageModelMiddleware } from "ai";

import {
  hasToolSignal,
  parseToolCallsFromText,
  pendingSignalLength,
} from "./tool-call-parser.ts";

/** Ids for text parts we create ourselves, when the provider never opened one. */
const SYNTHETIC_TEXT_ID = "healed-text";

/**
 * Middleware that recovers tool calls a local model wrote as text.
 *
 * `enabledToolNames` gates the markerless bare-JSON dialect only — see {@link parseToolCallsFromText}.
 * Taken from the call's own `tools` so the registry is whatever this request actually offered, rather
 * than a snapshot captured when the provider was built.
 */
export function healLocalToolCalls(): LanguageModelMiddleware {
  return {
    specificationVersion: "v3",

    async wrapStream({ doStream, params }) {
      const { stream, ...rest } = await doStream();
      const enabled = toolNamesFrom(params.tools);
      return { ...rest, stream: stream.pipeThrough(healingTransform(enabled)) };
    },

    async wrapGenerate({ doGenerate, params }): Promise<GenerateResult> {
      const result = await doGenerate();
      // A provider that produced its own calls is left alone, for the same reason the stream defers.
      if (result.content.some((part) => part.type === "tool-call")) return result;

      const text = result.content
        .filter((part): part is { type: "text"; text: string } => part.type === "text")
        .map((part) => part.text)
        .join("");
      const calls = parseToolCallsFromText(text, { enabledToolNames: toolNamesFrom(params.tools) });
      if (calls.length === 0) return result;

      return {
        ...result,
        // The markup is removed and the calls take its place: leaving both would show the user the raw
        // dialect *and* run the tool.
        content: [
          ...result.content.filter((part) => part.type !== "text"),
          ...calls.map((call) => ({
            type: "tool-call" as const,
            toolCallId: call.id,
            toolName: call.name,
            input: call.arguments,
          })),
        ],
        // Not a bare string: `LanguageModelV3FinishReason` is `{ unified, raw }` in this SDK. The
        // provider's own `raw` is preserved, because it is the only record of what llama-server actually
        // said and a diagnostic worth keeping once we have overridden the unified reading.
        finishReason: { unified: "tool-calls" as const, raw: result.finishReason.raw },
      };
    },
  };
}

/**
 * Might this turn be a markerless bare-JSON call?
 *
 * The Llama-3.2 dialect has no marker at all — the turn simply opens with `{"name":…}` — so a signal
 * scan cannot find it and the text would stream out as prose before anything got to parse it. A turn
 * whose first non-space character opens a JSON value is therefore held until the end, where the parser
 * and the tool registry decide together whether it was a call.
 *
 * Two conditions keep the cost of that hold small. It applies **only when this request offered tools**:
 * with no tools there is no call to suspect and a model answering in JSON should stream normally. And a
 * false alarm is released verbatim by the `finish` branch, so the delay is the whole penalty — a JSON
 * answer arrives at end of turn instead of incrementally.
 */
function opensWithJson(buffer: string, enabled: ReadonlySet<string> | undefined): boolean {
  if (enabled === undefined) return false;
  const head = buffer.trimStart();
  return head.startsWith("{") || head.startsWith("[");
}

/** The tool names this request offered, for the bare-JSON gate. `undefined` when it offered none. */
function toolNamesFrom(
  tools: readonly { name: string }[] | undefined,
): ReadonlySet<string> | undefined {
  if (tools === undefined || tools.length === 0) return undefined;
  return new Set(tools.map((tool) => tool.name));
}

/**
 * The stream discipline: forward prose, hold markup, resolve at the end of the turn.
 *
 * State is three fields and they are all needed. `buffer` is every text delta of this turn, because a
 * dialect marker can straddle a chunk boundary and a per-chunk test would miss it. `holding` latches:
 * once a signal has been seen the rest of the turn's text is markup or arguments, and un-holding
 * mid-turn would emit the tail of a call as prose. `nativeCall` records that the provider did its own
 * job, at which point this transform becomes a passthrough for the remainder of the turn.
 */
function healingTransform(
  enabled: ReadonlySet<string> | undefined,
): TransformStream<StreamPart, StreamPart> {
  let buffer = "";
  let holding = false;
  let nativeCall = false;
  let textId: string | null = null;
  // Text already forwarded, so releasing a false alarm does not repeat what the user has read.
  let forwarded = 0;

  return new TransformStream<StreamPart, StreamPart>({
    transform(part, controller) {
      if (part.type === "tool-call") {
        nativeCall = true;
        controller.enqueue(part);
        return;
      }

      if (part.type === "text-start") {
        textId = part.id;
        controller.enqueue(part);
        return;
      }

      if (part.type === "text-delta" && !nativeCall) {
        textId = part.id;
        buffer += part.delta;
        if (!holding && (hasToolSignal(buffer) || opensWithJson(buffer, enabled))) holding = true;
        if (holding) return;
        // No signal yet — but the tail may still *become* one. With per-character deltas `<tool_call>`
        // arrives as ten innocuous characters before the eleventh completes it, and forwarding each on
        // arrival renders `<tool_call` into the transcript before the marker is recognisable. So the
        // possible prefix is held and only committed prose is emitted.
        const safe = buffer.length - pendingSignalLength(buffer);
        if (safe <= forwarded) return;
        controller.enqueue({
          type: "text-delta",
          id: part.id,
          delta: buffer.slice(forwarded, safe),
        });
        forwarded = safe;
        return;
      }

      // `text-end` is withheld while holding: the part we may still release belongs inside that block,
      // and closing it first would put the released text after the end of its own container.
      if (part.type === "text-end" && holding) return;

      if (part.type === "finish" && holding && !nativeCall) {
        const calls = parseToolCallsFromText(buffer, { enabledToolNames: enabled });
        if (calls.length === 0) {
          // A false alarm — the model wrote about a marker rather than with one. Release exactly the
          // part the user has not already seen, then close the text block as normal.
          const held = buffer.slice(forwarded);
          if (held.length > 0) {
            controller.enqueue({ type: "text-delta", id: textId ?? SYNTHETIC_TEXT_ID, delta: held });
          }
          controller.enqueue({ type: "text-end", id: textId ?? SYNTHETIC_TEXT_ID });
          controller.enqueue(part);
          return;
        }
        controller.enqueue({ type: "text-end", id: textId ?? SYNTHETIC_TEXT_ID });
        for (const call of calls) {
          // P2's exit criterion asks for malformed calls "healed **and logged** rather than fatal". The
          // parser is pure and cannot log, so it carries the record out on the call; this is the one
          // place that knows both the repair and the run it happened in. A clean parse logs nothing.
          // `stderr`, not `console`, matching `composition.ts` and `providers/keys.ts`: the supervisor
          // captures this stream, and the line carries a tool name and a taxonomy of repairs — never an
          // argument value, which could hold workspace content.
          if (call.repairs !== undefined) {
            process.stderr.write(
              `agent-runtime healed tool-call arguments: ${call.name} (${call.repairs.join(", ")})\n`,
            );
          }
          controller.enqueue({
            type: "tool-call",
            toolCallId: call.id,
            toolName: call.name,
            input: call.arguments,
          });
        }
        // Without this the loop reads the step as a final answer and never runs what it just parsed.
        controller.enqueue({
          ...part,
          finishReason: { unified: "tool-calls" as const, raw: part.finishReason.raw },
        });
        return;
      }

      controller.enqueue(part);
    },
  });
}

/**
 * The stream part shape, taken from the installed SDK rather than described here.
 *
 * `LanguageModelV3StreamPart` is not re-exported from `ai`, and importing it from `@ai-sdk/provider`
 * would pin this file to a transitive dependency's version. Inferring it through `wrapStream`'s own
 * return type means the parts this transform emits are checked against exactly what the SDK in
 * `node_modules` accepts — a structural stand-in typechecked and then failed at the boundary, because
 * `finishReason` and `usage` are unions this file has no business restating.
 */
type StreamResult = Awaited<ReturnType<NonNullable<LanguageModelMiddleware["wrapStream"]>>>;
type GenerateResult = Awaited<ReturnType<NonNullable<LanguageModelMiddleware["wrapGenerate"]>>>;
type StreamPart = StreamResult["stream"] extends ReadableStream<infer Part> ? Part : never;
