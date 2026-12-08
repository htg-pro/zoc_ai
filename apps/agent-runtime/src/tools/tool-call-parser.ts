/**
 * Tool calls a local model *meant* to make — P2 item 12, ported from unsloth's
 * `studio/backend/core/inference/tool_call_parser.py` and `core/tool_healing.py`.
 *
 * Feature: zoc-agent-chat-rebuild, production-plan P2 task 12 (tool-call healing).
 *
 * ## Why this exists
 *
 * ZOC reaches local models through `@ai-sdk/openai-compatible`, which expects the server to hand back
 * a well-formed `tool_calls` array. `llama-server` only does that when the model's chat template emits
 * the exact shape its own grammar recognises — and a 30B quant frequently does not. It writes the call
 * into the *text* stream instead, in whichever dialect its family was trained on. The AI SDK sees prose,
 * the agent loop sees no tool call, and the run stalls with the model narrating an action it never took.
 * That is the single largest reason agent coding "does not work" on a local model.
 *
 * This module reads that prose back into calls. It is deliberately **pure**: text in, calls out, no I/O
 * and no model state, because the ordering rules below are the whole difficulty and they need to be
 * testable against a corpus rather than against a running server.
 *
 * ## Dialects handled here
 *
 * ```text
 * <function=NAME><parameter=k>v</parameter></function>     Qwen3.5 XML
 * <function name="NAME"><parameter=k>v</parameter></function>
 * <tool_call>{"name":…,"arguments":…}</tool_call>          Qwen / Hermes
 * <|python_tag|>{"name":…,"parameters":…}                  Llama-3 custom
 * <|python_tag|>NAME.call(k="v")                           Llama-3 built-in
 * [TOOL_CALLS] [{"name":…,"arguments":…}]                  Mistral v0.3 / Nemo
 * [TOOL_CALLS]NAME{"k":"v"}                                Mistral v11+ / Magistral
 * {"name":…,"parameters":…}                                Llama-3.2 bare JSON
 * ```
 *
 * Still to port from upstream, in the order they matter for the models ZOC ships against: Gemma 4
 * (`<|tool_call>call:NAME{…}`), DeepSeek R1/V3, GLM 4.5+ (`<arg_key>`/`<arg_value>`), Kimi K2, and
 * `tool_healing.py`'s *argument* repair — unquoted keys, single quotes, trailing commas — which is a
 * separate concern from finding the call at all.
 *
 * ## Two rules that are not obvious
 *
 * * **First match wins, and dialect order is load-bearing.** A JSON string argument may legitimately
 *   contain `[TOOL_CALLS]` or `<tool_call>`; if a marker-based pass ran first it would tear the string
 *   in half. So a leading bare-JSON value is resolved *before* any marker pass — upstream's
 *   `_xml_signal_inside_leading_bare_json` guard, and the reason this file has an explicit dispatch
 *   order rather than a loop over independent matchers.
 * * **Truncation is normal, not exceptional.** A stream cut mid-call is the common case on a local
 *   model that hit its token budget, so `allowIncomplete` (the default) closes an unterminated tag or
 *   brace rather than discarding the call. `allowIncomplete: false` mirrors llama-server's strict path
 *   for when the user has turned healing off.
 */

import { parseJsonLenient } from "./repair-json.ts";

/** One call, in the shape the OpenAI wire format carries and the AI SDK consumes. */
export interface ParsedToolCall {
  /** `call_0`, `call_1`, … — positional, because no local dialect supplies an id. */
  id: string;
  name: string;
  /** JSON *text*, not an object: this is what `tool_calls[].function.arguments` is on the wire. */
  arguments: string;
  /**
   * Syntax that had to be repaired to read this call's arguments, for the log. Absent when the model
   * wrote valid JSON — the common path stays free of noise.
   *
   * P2's exit criterion asks for malformed calls "healed **and logged** rather than fatal", and a pure
   * parser must not log; carrying the record out is how both halves are satisfied.
   */
  repairs?: readonly string[];
}

export interface ParseOptions {
  /**
   * Close an unterminated call rather than dropping it. Default `true`: a local model running out of
   * budget mid-call is ordinary, and the user's intent is recoverable.
   */
  allowIncomplete?: boolean;
  /** First id index, so a second pass over a longer buffer does not renumber earlier calls. */
  idOffset?: number;
  /**
   * Gates **only** the markerless bare-JSON form. A marker-based dialect carries an explicit signal, so
   * a name that is not a registered tool there is still a real call attempt worth reporting; a bare
   * object naming nothing we registered is far more likely to be an example the model wrote out.
   */
  enabledToolNames?: ReadonlySet<string>;
}

/**
 * Markers that mean "a tool call is being written" — the signal a streaming buffer holds on.
 *
 * A partial marker must never reach the user as prose, so a stream that has seen any of these stops
 * forwarding text until the call closes or the turn ends. That is `StreamingMarkupStripper` upstream;
 * here the list is exported so the middleware can make the same decision.
 */
export const TOOL_SIGNALS: readonly string[] = [
  "<tool_call>",
  "<function=",
  '<function name="',
  "<|python_tag|>",
  "[TOOL_CALLS]",
  "<|tool_call>",
];

/** Is a tool call being written, in any dialect this module knows? */
export function hasToolSignal(text: string): boolean {
  return TOOL_SIGNALS.some((signal) => text.includes(signal));
}

/**
 * How many trailing characters of `text` might still turn into a signal.
 *
 * A streaming buffer cannot forward its last few characters the moment it receives them: with
 * per-character deltas, `<tool_call>` arrives as ten harmless-looking characters before the eleventh
 * completes the marker, and a consumer that forwarded each one has already rendered `<tool_call` into
 * the transcript. This returns the length of the longest suffix that is a proper prefix of some signal,
 * so a caller can hold exactly that much back and stream everything before it.
 *
 * `0` means the tail is committed prose and safe to emit.
 */
export function pendingSignalLength(text: string): number {
  let longest = 0;
  for (const signal of TOOL_SIGNALS) {
    const most = Math.min(signal.length - 1, text.length);
    for (let n = most; n > longest; n -= 1) {
      if (text.endsWith(signal.slice(0, n))) {
        longest = n;
        break;
      }
    }
  }
  return longest;
}

/** The index of the first byte of a balanced `{…}` or `[…]` value's terminator, or `null`. */
function balancedEnd(src: string, start: number): number | null {
  const open = src[start];
  if (open !== "{" && open !== "[") return null;
  const close = open === "{" ? "}" : "]";
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = start; i < src.length; i += 1) {
    const ch = src[i];
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      // Only meaningful inside a string, but harmless outside one — JSON has no other escape context.
      escaped = inString;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === open) depth += 1;
    else if (ch === close) {
      depth -= 1;
      if (depth === 0) return i;
    }
  }
  return null;
}

/** Attach a repair record to a call, leaving a clean parse untouched so the field stays absent. */
function withRepairs(call: ParsedToolCall, repairs: readonly string[]): ParsedToolCall {
  return repairs.length === 0 ? call : { ...call, repairs };
}

/** `{"name":…}` → a call, or `null` when it is not one. Accepts `arguments` or `parameters`. */
function callFromObject(value: unknown, id: string): ParsedToolCall | null {
  if (typeof value !== "object" || value === null) return null;
  const record = value as Record<string, unknown>;
  // Some templates nest the call under `function`, matching the wire format they were trained on.
  const inner = record.function;
  if (typeof inner === "object" && inner !== null) {
    return callFromObject(inner, id);
  }
  const name = record.name;
  if (typeof name !== "string" || name.length === 0) return null;
  const args = record.arguments ?? record.parameters ?? {};
  return {
    id,
    name,
    // A model that already stringified its arguments is passed through unchanged rather than
    // double-encoded; anything else is serialised here so the field is always JSON text.
    arguments: typeof args === "string" ? args : JSON.stringify(args),
  };
}

/**
 * Parse a JSON value, repairing model syntax, or `null`.
 *
 * Strict JSON returns with no repairs; only malformed text is walked. Before this went through
 * `parseJsonLenient`, an unquoted key or a single-quoted string meant the whole call was **dropped** —
 * the model's intent lost with nothing logged, which is the failure `repair-json.ts` documents.
 */
function parseJson(text: string): { value: unknown; repairs: readonly string[] } | null {
  const parsed = parseJsonLenient(text);
  return parsed === null ? null : { value: parsed.value, repairs: parsed.repairs };
}

// ── Qwen3.5 XML: <function=NAME><parameter=k>v</parameter></function> ────────

/**
 * The XML form, including the attribute spelling and a truncated tail.
 *
 * The close tag is found with **`lastIndexOf`**, not the first match, and that is not a micro-detail: a
 * `code` argument legitimately contains the literal text `</function>`, and taking the first occurrence
 * silently truncates the user's code at the point it mentions the tag. Upstream learned this the same
 * way — `test_code_value_containing_literal_close_tag_is_preserved` exists for it.
 *
 * But `lastIndexOf` over the *whole text* has the mirror-image bug, and this parser had it: two calls in
 * one message made the first call's body run to the second call's close tag, so the first call carried
 * the second one's markup as an argument and the second call was never emitted at all. A local model
 * emitting two calls in a turn is ordinary, so the search is bounded by the next opener instead — the
 * last close tag *belonging to this call*. A `code` value containing the literal `<function` is the case
 * that remains mis-read, and it is the rarest of the three.
 */
function parseFunctionXml(
  text: string,
  idOffset: number,
  allowIncomplete: boolean,
): ParsedToolCall[] {
  const calls: ParsedToolCall[] = [];
  // `<function=name>` and `<function name="name">` in one pass; the model picks per template.
  const opener = /<function(?:=([^>\s]+)|\s+name\s*=\s*"([^"]*)")\s*>/g;
  let match: RegExpExecArray | null;
  while ((match = opener.exec(text)) !== null) {
    const name = (match[1] ?? match[2] ?? "").trim();
    if (name.length === 0) continue;
    const bodyStart = match.index + match[0].length;
    const nextOpenerAt = text.indexOf("<function", bodyStart);
    const closeAt = text.lastIndexOf(
      "</function>",
      nextOpenerAt === -1 ? text.length : nextOpenerAt,
    );
    // `>=`, not `>`: a zero-parameter call has an empty body, so the close tag begins exactly where the
    // body would have. A close tag *before* this opener belongs to an earlier call, which is the case
    // the comparison is really guarding against.
    const closed = closeAt >= bodyStart;
    if (!closed && !allowIncomplete) continue;
    const body = closed ? text.slice(bodyStart, closeAt) : text.slice(bodyStart);
    calls.push({
      id: `call_${String(idOffset + calls.length)}`,
      name,
      arguments: JSON.stringify(parseXmlParameters(body, allowIncomplete)),
    });
    if (closed) opener.lastIndex = closeAt + "</function>".length;
  }
  return calls;
}

/**
 * `<parameter=k>v</parameter>` pairs into an object.
 *
 * Values are taken verbatim — no trimming beyond the newline a template puts after the tag, and no
 * unescaping — because a `code` or `content` argument is the common case and whitespace in it is data.
 * An unterminated final parameter is kept when healing is on: a stream cut mid-value still carries the
 * user's intent for every parameter before it.
 */
function parseXmlParameters(body: string, allowIncomplete: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  const param = /<parameter(?:=([^>\s]+)|\s+name\s*=\s*"([^"]*)")\s*>/g;
  let match: RegExpExecArray | null;
  while ((match = param.exec(body)) !== null) {
    const key = (match[1] ?? match[2] ?? "").trim();
    if (key.length === 0) continue;
    const valueStart = match.index + match[0].length;
    const closeAt = body.indexOf("</parameter>", valueStart);
    if (closeAt === -1) {
      if (allowIncomplete) out[key] = stripLeadingNewline(body.slice(valueStart));
      break;
    }
    out[key] = stripLeadingNewline(body.slice(valueStart, closeAt));
    param.lastIndex = closeAt + "</parameter>".length;
  }
  return out;
}

/** One newline directly after the opening tag is the template's formatting, not the value. */
function stripLeadingNewline(value: string): string {
  return value.startsWith("\r\n") ? value.slice(2) : value.startsWith("\n") ? value.slice(1) : value;
}

// ── Marker + JSON dialects ───────────────────────────────────────────────────

/**
 * Every `<tool_call>…</tool_call>` block (Qwen / Hermes).
 *
 * The close tag is optional under healing, and the JSON inside is read with `balancedEnd` rather than by
 * looking for the tag first: a string argument containing `</tool_call>` would otherwise cut the object.
 */
function parseTaggedJson(
  text: string,
  idOffset: number,
  allowIncomplete: boolean,
): ParsedToolCall[] {
  const calls: ParsedToolCall[] = [];
  const opener = "<tool_call>";
  let from = 0;
  for (;;) {
    const at = text.indexOf(opener, from);
    if (at === -1) break;
    const bodyStart = skipSpace(text, at + opener.length);
    const call = readJsonCall(text, bodyStart, `call_${String(idOffset + calls.length)}`, allowIncomplete);
    if (call === null) {
      from = at + opener.length;
      continue;
    }
    calls.push(call.call);
    from = call.end;
  }
  return calls;
}

/**
 * Llama-3's `<|python_tag|>`, in both spellings: a JSON object, or `NAME.call(k="v")`.
 *
 * The dotted form is the built-in-tool syntax and carries Python literals rather than JSON, so its
 * values are read as bare or quoted strings — `test_native_template_quotes_preserve_windows_path`
 * upstream is about exactly that: `"C:\Users\x"` must survive without the backslashes being eaten.
 */
function parsePythonTag(
  text: string,
  idOffset: number,
  allowIncomplete: boolean,
): ParsedToolCall[] {
  const calls: ParsedToolCall[] = [];
  const marker = "<|python_tag|>";
  let from = 0;
  for (;;) {
    const at = text.indexOf(marker, from);
    if (at === -1) break;
    const start = skipSpace(text, at + marker.length);
    from = at + marker.length;
    const id = `call_${String(idOffset + calls.length)}`;
    if (text[start] === "{" || text[start] === "[") {
      const call = readJsonCall(text, start, id, allowIncomplete);
      if (call !== null) {
        calls.push(call.call);
        from = call.end;
      }
      continue;
    }
    const dotted = parseDottedCall(text.slice(start), id, allowIncomplete);
    if (dotted !== null) calls.push(dotted);
  }
  return calls;
}

/** `NAME.call(k="v", n=1)` → a call. `null` when the parens never close and healing is off. */
function parseDottedCall(src: string, id: string, allowIncomplete: boolean): ParsedToolCall | null {
  const open = src.indexOf("(");
  if (open === -1) return null;
  const name = src.slice(0, open).replace(/\.call$/u, "").trim();
  if (!/^[A-Za-z_][\w.-]*$/u.test(name)) return null;
  const close = src.indexOf(")", open);
  if (close === -1 && !allowIncomplete) return null;
  const body = src.slice(open + 1, close === -1 ? undefined : close);
  return { id, name: name.split(".").pop() ?? name, arguments: JSON.stringify(parseKwargs(body)) };
}

/**
 * `k="v", n=1, flag=true` → an object, splitting only on commas outside quotes.
 *
 * A quoted value is taken **raw**, without JSON unescaping: these are Python literals, and a Windows
 * path `"C:\Users\x"` has no valid JSON escapes in it. Treating `\U` as an escape is how the path
 * arrives at the tool mangled.
 */
function parseKwargs(body: string): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const piece of splitTopLevel(body, ",")) {
    const eq = piece.indexOf("=");
    if (eq === -1) continue;
    const key = piece.slice(0, eq).trim();
    if (!/^[A-Za-z_][\w-]*$/u.test(key)) continue;
    const raw = piece.slice(eq + 1).trim();
    out[key] = literalFromPython(raw);
  }
  return out;
}

/** A Python-ish literal as the nearest JSON value: quoted → raw string, else number/bool/string. */
function literalFromPython(raw: string): unknown {
  if ((raw.startsWith('"') && raw.endsWith('"') && raw.length >= 2) ||
      (raw.startsWith("'") && raw.endsWith("'") && raw.length >= 2)) {
    return raw.slice(1, -1);
  }
  if (raw === "True" || raw === "true") return true;
  if (raw === "False" || raw === "false") return false;
  if (raw === "None" || raw === "null") return null;
  if (raw.length > 0 && /^-?\d+(?:\.\d+)?$/u.test(raw)) return Number(raw);
  // An unquoted string is accepted rather than rejected: templates emit bare values often enough that
  // refusing them loses real calls (`test_bare_unquoted_string_values_are_accepted`).
  return raw;
}

/** Split on `sep`, ignoring separators inside quotes, brackets or braces. */
function splitTopLevel(src: string, sep: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let quote: string | null = null;
  let start = 0;
  for (let i = 0; i < src.length; i += 1) {
    const ch = src[i];
    if (quote !== null) {
      if (ch === "\\") i += 1;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") quote = ch;
    else if (ch === "{" || ch === "[" || ch === "(") depth += 1;
    else if (ch === "}" || ch === "]" || ch === ")") depth -= 1;
    else if (ch === sep && depth === 0) {
      parts.push(src.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(src.slice(start));
  return parts.filter((part) => part.trim().length > 0);
}

function skipSpace(text: string, from: number): number {
  let i = from;
  // Indexed rather than regex so the cursor arithmetic stays explicit; `?? ""` because
  // `noUncheckedIndexedAccess` is on and a past-the-end index is a real possibility here.
  while (i < text.length && " \t\r\n".includes(text[i] ?? "")) i += 1;
  return i;
}

/**
 * Read one JSON object or array of calls starting at `start`.
 *
 * Under healing an unbalanced object is closed by appending the missing brackets — a stream cut mid-call
 * still names the tool and usually most of its arguments, and the tool's own validation is a better
 * place to reject a half-written argument than this parser is.
 */
function readJsonCall(
  text: string,
  start: number,
  id: string,
  allowIncomplete: boolean,
): { call: ParsedToolCall; end: number } | null {
  if (text[start] !== "{" && text[start] !== "[") return null;
  const end = balancedEnd(text, start);
  const body = end === null ? text.slice(start) : text.slice(start, end + 1);
  const read = parseJson(body) ?? (allowIncomplete ? parseJson(closeBrackets(body)) : null);
  if (read === null) return null;
  // An array carries a batch; only the first is returned here and the caller resumes after it, so the
  // rest are picked up by the same loop rather than being flattened out of order.
  const first = Array.isArray(read.value) ? read.value[0] : read.value;
  const call = callFromObject(first, id);
  if (call === null) return null;
  return { call: withRepairs(call, read.repairs), end: end === null ? text.length : end + 1 };
}

/** Append whatever brackets a truncated JSON value is missing, honouring string context. */
function closeBrackets(body: string): string {
  const stack: string[] = [];
  let inString = false;
  let escaped = false;
  for (const ch of body) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (ch === "\\") {
      escaped = inString;
      continue;
    }
    if (ch === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;
    if (ch === "{") stack.push("}");
    else if (ch === "[") stack.push("]");
    else if (ch === "}" || ch === "]") stack.pop();
  }
  // An unterminated string is closed first, then the containers, innermost out.
  return body + (inString ? '"' : "") + stack.reverse().join("");
}

// ── Mistral: [TOOL_CALLS] in three spellings ─────────────────────────────────

/**
 * `[TOOL_CALLS] [{…}]` (v0.3 / Nemo), `[TOOL_CALLS]NAME{…}` (v11+ / Magistral) and
 * `[TOOL_CALLS]NAME[ARGS]{…}` (Ministral / Large 3).
 *
 * Three shapes rather than three parsers because the marker is the same and only what follows differs:
 * a bracket starts a batch, a bare word starts a named call whose arguments are the next JSON object.
 */
function parseMistral(
  text: string,
  idOffset: number,
  allowIncomplete: boolean,
): ParsedToolCall[] {
  const calls: ParsedToolCall[] = [];
  const marker = "[TOOL_CALLS]";
  let from = 0;
  for (;;) {
    const at = text.indexOf(marker, from);
    if (at === -1) break;
    let cursor = skipSpace(text, at + marker.length);
    from = at + marker.length;

    // Batch form: one array holding every call.
    if (text[cursor] === "[") {
      const end = balancedEnd(text, cursor);
      const body = end === null ? text.slice(cursor) : text.slice(cursor, end + 1);
      const read = parseJson(body) ?? (allowIncomplete ? parseJson(closeBrackets(body)) : null);
      if (read !== null && Array.isArray(read.value)) {
        for (const item of read.value) {
          const call = callFromObject(item, `call_${String(idOffset + calls.length)}`);
          if (call !== null) calls.push(withRepairs(call, read.repairs));
        }
        from = end === null ? text.length : end + 1;
      }
      continue;
    }

    // Named form: a tool name, then optionally `[ARGS]`, then the arguments object.
    const nameMatch = /^[A-Za-z_][\w.-]*/u.exec(text.slice(cursor));
    if (nameMatch === null) continue;
    const name = nameMatch[0];
    cursor = skipSpace(text, cursor + name.length);
    if (text.startsWith("[ARGS]", cursor)) cursor = skipSpace(text, cursor + "[ARGS]".length);
    if (text[cursor] !== "{") continue;
    const end = balancedEnd(text, cursor);
    if (end === null && !allowIncomplete) continue;
    const body = end === null ? text.slice(cursor) : text.slice(cursor, end + 1);
    const args = parseJson(body) ?? (allowIncomplete ? parseJson(closeBrackets(body)) : null);
    if (args === null) continue;
    calls.push(
      withRepairs(
        {
          id: `call_${String(idOffset + calls.length)}`,
          name,
          arguments: JSON.stringify(args.value),
        },
        args.repairs,
      ),
    );
    from = end === null ? text.length : end + 1;
  }
  return calls;
}

// ── Llama-3.2 bare JSON, and the dispatch order ──────────────────────────────

/**
 * A leading `{"name":…,"parameters":…}` with no marker at all.
 *
 * Gated on `enabledToolNames` because it is the one form with no signal to distinguish a call from
 * prose: a model explaining *how* a tool works writes exactly this shape. With a registry to check
 * against, an unknown name is treated as content; without one the name-agnostic behaviour stands, which
 * is what a caller that has no registry has to accept.
 */
function parseBareJson(
  text: string,
  idOffset: number,
  allowIncomplete: boolean,
  enabled: ReadonlySet<string> | undefined,
): ParsedToolCall[] {
  const start = skipSpace(text, 0);
  if (text[start] !== "{" && text[start] !== "[") return [];
  const read = readJsonCall(text, start, `call_${String(idOffset)}`, allowIncomplete);
  if (read === null) return [];
  if (enabled !== undefined && !enabled.has(read.call.name)) return [];
  return [read.call];
}

/**
 * Read every tool call out of one assistant turn's text.
 *
 * **Dispatch order is the behaviour**, not an implementation detail:
 *
 * 1. A leading bare-JSON value is resolved first, so a string argument that quotes `[TOOL_CALLS]` or
 *    `<tool_call>` stays data instead of being torn in half by a marker pass.
 * 2. Then the marker dialects, each of which carries an explicit signal.
 * 3. Bare JSON anywhere else is *not* considered. A JSON object mid-prose is far more often an example
 *    the model wrote than a call it meant, and upstream reaches the same conclusion by only admitting
 *    the leading form.
 *
 * First match wins across dialects: a turn is written by one template, so a second dialect matching the
 * same text means one of the two is reading a fragment of the other.
 */
export function parseToolCallsFromText(
  text: string,
  options: ParseOptions = {},
): ParsedToolCall[] {
  const allowIncomplete = options.allowIncomplete ?? true;
  const idOffset = options.idOffset ?? 0;
  const enabled = options.enabledToolNames;

  // 1 — a leading object wins outright, so its string arguments cannot be mistaken for markup.
  const leading = parseBareJson(text, idOffset, allowIncomplete, enabled);
  if (leading.length > 0) return leading;

  // 2 — marker dialects, most specific first. `<function=` before `<tool_call>` because a Qwen3.5 XML
  // body can legitimately contain a `<tool_call>` string inside a `code` parameter.
  for (const parse of [parseFunctionXml, parseTaggedJson, parsePythonTag, parseMistral]) {
    const calls = parse(text, idOffset, allowIncomplete);
    if (calls.length > 0) return calls;
  }
  return [];
}
