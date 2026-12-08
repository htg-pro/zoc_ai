/**
 * Repairing the JSON a local model *meant* to write — P2 item 12, ported from the argument-healing half
 * of unsloth's `studio/backend/core/tool_healing.py`.
 *
 * Feature: zoc-agent-chat-rebuild, production-plan P2 task 12 (tool-call healing).
 *
 * ## The gap this closes
 *
 * Finding a tool call is not the same as being able to run it. `tool-call-parser.ts` locates the call in
 * whatever dialect the model used, and then hands its arguments to `JSON.parse` — which a local model's
 * arguments routinely fail. Measured against the parser as it stood:
 *
 * ```text
 * DROPPED   {name: "ls", arguments: {path: "/tmp"}}        unquoted keys
 * DROPPED   {'name': 'ls', 'arguments': {'path': '/tmp'}}  single quotes
 * DROPPED   {"name":"ls","arguments":{"path":"/tmp",}}     trailing comma
 * ok        {"name":"ls","arguments":{"path":"/tmp"}}      strict JSON only
 * ```
 *
 * A call the model plainly meant was **silently dropped** — worse than reaching the tool and failing a
 * schema, because nothing was logged and the loop simply stalled. P2's exit criterion asks for malformed
 * calls "healed and logged rather than fatal"; this is the healing, and {@link RepairedJson.repairs} is
 * what makes it loggable.
 *
 * ## One walk, not a stack of regexes
 *
 * Every repair here is decided during a single character walk that tracks string state. Sequential
 * regex passes are the obvious implementation and they are wrong on the inputs that matter: a
 * `content` argument holding `"a: b, c"` has a colon and a comma inside a string, and a pass that
 * quotes "unquoted keys" or strips "trailing commas" textually corrupts the user's data. The walk knows
 * when it is inside a string and copies those spans verbatim.
 *
 * ## What is deliberately not repaired
 *
 * Nothing is invented. A missing value, a missing key, a truncated structure — those are handled by the
 * parser's own truncation close or left to fail, because guessing at content the model never wrote
 * produces a tool call that runs the wrong thing. Repair here is strictly about *syntax the model got
 * wrong while writing what it meant*.
 */

/** A repaired value, and the record of what had to change to get it. */
export interface RepairedJson {
  value: unknown;
  /**
   * Human-readable repairs, in the order they were applied. Empty when the text was already valid JSON,
   * which is the case that must stay free of noise: a well-behaved model should log nothing.
   */
  repairs: readonly string[];
}

/** Characters that end an unquoted scalar. A bare value runs to its container's next boundary. */
const VALUE_TERMINATORS = new Set([",", "}", "]"]);

/** Python spellings a model trained on Python examples writes into JSON. */
const PYTHON_LITERALS: ReadonlyMap<string, string> = new Map([
  ["True", "true"],
  ["False", "false"],
  ["None", "null"],
  ["nan", "null"],
  ["NaN", "null"],
]);

/**
 * Parse `text` as JSON, repairing the syntax a local model gets wrong.
 *
 * Strict JSON is tried first and returns with no repairs recorded — the common path stays exact and
 * silent. Only on failure is the walk run, and only then can a repair be reported.
 *
 * `null` means the text could not be made into JSON at all, which is still a real answer: the caller
 * drops the call rather than running something it had to invent.
 */
export function parseJsonLenient(text: string): RepairedJson | null {
  const strict = tryParse(text);
  if (strict.ok) return { value: strict.value, repairs: [] };

  const { source, repairs } = normalise(text);
  const healed = tryParse(source);
  if (healed.ok) return { value: healed.value, repairs };
  return null;
}

function tryParse(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    return { ok: true, value: JSON.parse(text) as unknown };
  } catch {
    return { ok: false };
  }
}

/**
 * Rewrite model-JSON into JSON, recording each kind of repair once.
 *
 * The cursor is explicit rather than regex-driven so string spans can be copied through untouched — the
 * whole reason this is a walk. Repairs are de-duplicated by kind: a call with eight unquoted keys should
 * log "unquoted object keys", not the same line eight times.
 */
function normalise(text: string): { source: string; repairs: string[] } {
  const out: string[] = [];
  const seen = new Set<string>();
  const note = (repair: string) => {
    seen.add(repair);
  };

  let i = 0;
  while (i < text.length) {
    const ch = text[i] ?? "";

    // A double-quoted string is JSON already: copy it verbatim, escapes and all.
    if (ch === '"') {
      const end = copyDoubleQuoted(text, i, out);
      i = end;
      continue;
    }

    // A single-quoted string is Python's spelling. Re-quote it, escaping any `"` it contains.
    if (ch === "'") {
      const end = convertSingleQuoted(text, i, out);
      note("single-quoted strings");
      i = end;
      continue;
    }

    // A comma directly before a closing bracket is trailing; JSON has no such thing.
    if (ch === ",") {
      const next = nextMeaningful(text, i + 1);
      if (next !== -1 && (text[next] === "}" || text[next] === "]")) {
        note("trailing commas");
        i += 1;
        continue;
      }
      out.push(ch);
      i += 1;
      continue;
    }

    // Whitespace is structure, never a value. Emitted before the branches below so each of them is
    // deciding about a real character — an earlier version tested `isValueStart` at the space after a
    // comma, decided a value began there, and swallowed the *next key* as a bare string.
    if (/\s/u.test(ch)) {
      out.push(ch);
      i += 1;
      continue;
    }

    // A bare word: either an unquoted key, a Python literal, or an unquoted scalar value.
    if (/[A-Za-z_$]/u.test(ch)) {
      const next = handleBareWord(text, i, out, note);
      i = next > i ? next : i + 1;
      continue;
    }

    // An unquoted value that does not start with a letter — `/tmp/x`, `./rel`. Only after `:` or `[`:
    // after a comma an *object* expects a key, and `handleBareWord` is what decides that by looking
    // ahead for a colon rather than guessing from what came before.
    if (isValueStart(text, i) && !/[-\d[{]/u.test(ch)) {
      const next = quoteBareValue(text, i, out, note);
      // A zero-width step would spin forever; the guard is what stops a malformed value from hanging
      // the run rather than failing it.
      i = next > i ? next : i + 1;
      continue;
    }

    out.push(ch);
    i += 1;
  }
  return { source: out.join(""), repairs: [...seen] };
}

/** Copy a `"…"` span verbatim, returning the index just past it. */
function copyDoubleQuoted(text: string, start: number, out: string[]): number {
  out.push('"');
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i] ?? "";
    out.push(ch);
    if (ch === "\\" && i + 1 < text.length) {
      out.push(text[i + 1] ?? "");
      i += 2;
      continue;
    }
    i += 1;
    if (ch === '"') return i;
  }
  // Unterminated: the parser's truncation close deals with it, so the span is left as-is.
  return i;
}

/**
 * Rewrite a `'…'` span as `"…"`, returning the index just past it.
 *
 * A `"` inside the original becomes `\"`, and a `\'` becomes a bare `'` — Python's escape for a quote
 * that JSON does not recognise, and leaving it would produce `\'` in the output, which `JSON.parse`
 * rejects.
 */
function convertSingleQuoted(text: string, start: number, out: string[]): number {
  out.push('"');
  let i = start + 1;
  while (i < text.length) {
    const ch = text[i] ?? "";
    if (ch === "\\" && i + 1 < text.length) {
      const next = text[i + 1] ?? "";
      out.push(next === "'" ? "'" : `\\${next}`);
      i += 2;
      continue;
    }
    if (ch === "'") {
      out.push('"');
      return i + 1;
    }
    out.push(ch === '"' ? '\\"' : ch);
    i += 1;
  }
  out.push('"');
  return i;
}

/** Index of the next non-whitespace character at or after `from`, or `-1`. */
function nextMeaningful(text: string, from: number): number {
  for (let i = from; i < text.length; i += 1) {
    if (!/\s/u.test(text[i] ?? "")) return i;
  }
  return -1;
}

/**
 * Is position `i` where a *value* begins?
 *
 * Decided by looking backwards for the nearest structural character: a value follows `:`, `,`, `[` or
 * the start of input. A key follows `{` or `,` *inside an object* — which the caller distinguishes by
 * looking forward for a `:` instead, because tracking container context through a truncated document is
 * less reliable than asking what comes next.
 */
function isValueStart(text: string, i: number): boolean {
  for (let j = i - 1; j >= 0; j -= 1) {
    const ch = text[j] ?? "";
    if (/\s/u.test(ch)) continue;
    return ch === ":" || ch === "[";
  }
  return false;
}

/**
 * A bare word: an unquoted key, a Python literal, or an unquoted string value.
 *
 * Which one is decided by what follows, not by what precedes: a word followed by `:` is a key whatever
 * came before it, and that survives a truncated document where container tracking would not.
 */
function handleBareWord(
  text: string,
  start: number,
  out: string[],
  note: (repair: string) => void,
): number {
  let end = start;
  while (end < text.length && /[\w$.-]/u.test(text[end] ?? "")) end += 1;
  const word = text.slice(start, end);
  const after = nextMeaningful(text, end);

  if (after !== -1 && text[after] === ":") {
    out.push(JSON.stringify(word));
    note("unquoted object keys");
    return end;
  }

  const literal = PYTHON_LITERALS.get(word);
  if (literal !== undefined) {
    out.push(literal);
    note("Python literals (True/False/None)");
    return end;
  }

  // A JSON-valid scalar is left exactly as written; only a bare word needs quoting.
  if (isJsonScalar(word)) {
    out.push(word);
    return end;
  }

  // An unquoted string value. Read on to the container boundary rather than stopping at the word, so a
  // bare path or sentence with spaces survives whole — `{path: /tmp/my notes.txt}` is a real thing a
  // local model writes, and quoting only `/tmp/my` would hand the tool a different file.
  return quoteBareValue(text, start, out, note);
}

/** Is `word` already something `JSON.parse` accepts as a scalar? */
function isJsonScalar(word: string): boolean {
  return word === "true" || word === "false" || word === "null" || /^-?\d+(?:\.\d+)?$/u.test(word);
}

/**
 * Quote an unquoted value, from `start` to its container boundary.
 *
 * Trailing whitespace is dropped and inner whitespace kept: the boundary is the container's, so the run
 * may include spaces the model wrote inside the value, and trimming only the ends is the reading that
 * matches how a human wrote it.
 */
function quoteBareValue(
  text: string,
  start: number,
  out: string[],
  note: (repair: string) => void,
): number {
  let end = start;
  let depth = 0;
  while (end < text.length) {
    const ch = text[end] ?? "";
    if (ch === '"' || ch === "'") break;
    if (ch === "[" || ch === "{") depth += 1;
    else if (VALUE_TERMINATORS.has(ch) && depth === 0) break;
    else if (ch === "}" || ch === "]") depth -= 1;
    end += 1;
  }
  const raw = text.slice(start, end);
  const value = raw.trimEnd();
  if (value.length === 0) {
    out.push(raw);
    return end;
  }
  out.push(JSON.stringify(value));
  note("unquoted string values");
  // Whitespace trimmed off the value is still part of the document; emitting it keeps the output's
  // structure aligned with the input's for anything that follows.
  out.push(raw.slice(value.length));
  return end;
}
