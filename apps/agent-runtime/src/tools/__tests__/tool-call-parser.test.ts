/**
 * Dialect parsing for a local model's tool calls.
 *
 * Feature: zoc-agent-chat-rebuild, production-plan P2 task 12 (tool-call healing).
 */
/**
 * The tool-call parser's corpus — P2 item 12.
 *
 * Cases are ported from unsloth's `studio/backend/tests/test_tool_call_parser_strict.py` and its
 * sibling suites, because the value in that module is the *evidence*: every assertion here is a shape a
 * real local model produced and a real user hit. A TypeScript transliteration of the Python would have
 * carried its idioms; the corpus is what makes the port faithful.
 *
 * Read `strict` as "healing off" (`allowIncomplete: false`) — llama-server's own path when the user has
 * turned Auto-Heal off — and the default as "healing on".
 */
import { describe, expect, it } from "vitest";

import {
  hasToolSignal,
  parseToolCallsFromText,
  type ParsedToolCall,
} from "../tool-call-parser.ts";

/** The single call `text` should produce, with arguments decoded for comparison. */
function only(text: string, allowIncomplete = false): { name: string; arguments: unknown } {
  const calls = parseToolCallsFromText(text, { allowIncomplete });
  expect(calls, `expected exactly one call, got ${JSON.stringify(calls)}`).toHaveLength(1);
  const call = calls[0] as ParsedToolCall;
  return { name: call.name, arguments: JSON.parse(call.arguments) as unknown };
}

describe("Qwen3.5 XML — <function=NAME><parameter=k>v</parameter></function>", () => {
  it("accepts a closed call with trailing prose", () => {
    expect(
      only(
        "<function=web_search><parameter=query>weather london</parameter></function>" +
          " Let me check that for you.",
      ),
    ).toEqual({ name: "web_search", arguments: { query: "weather london" } });
  });

  it("accepts a closed call with only trailing whitespace, and with none", () => {
    const expected = { name: "web_search", arguments: { query: "cats" } };
    expect(only("<function=web_search><parameter=query>cats</parameter></function>   \n\n")).toEqual(
      expected,
    );
    expect(only("<function=web_search><parameter=query>cats</parameter></function>")).toEqual(
      expected,
    );
  });

  it("reads two calls in one message as two calls", () => {
    // The bug this covers: the close tag was found with `lastIndexOf` over the whole text, so the first
    // call's body ran to the *second* call's close tag — one mangled call carrying the other's markup,
    // and the second call never emitted. A local model emitting two calls in a turn is ordinary.
    const calls = parseToolCallsFromText(
      "<function=workspace_read><parameter=path>a.ts</parameter></function>" +
        "<function=workspace_read><parameter=path>b.ts</parameter></function>",
    );
    expect(
      calls.map((call) => ({ name: call.name, arguments: JSON.parse(call.arguments) as unknown })),
    ).toEqual([
      { name: "workspace_read", arguments: { path: "a.ts" } },
      { name: "workspace_read", arguments: { path: "b.ts" } },
    ]);
  });

  it("reads every parameter of a multi-argument call", () => {
    expect(
      only(
        "<function=terminal><parameter=command>ls -la</parameter>" +
          "<parameter=workdir>home</parameter></function> running it now",
      ),
    ).toEqual({ name: "terminal", arguments: { command: "ls -la", workdir: "home" } });
  });

  it("preserves a literal close tag inside a code argument", () => {
    // The `lastIndexOf` rule. Taking the FIRST `</function>` truncates the user's code at the point it
    // mentions the tag — silently, and in the argument most likely to contain it.
    expect(
      only('<function=python><parameter=code>print("</function>")</parameter></function> all done'),
    ).toEqual({ name: "python", arguments: { code: 'print("</function>")' } });
  });

  it("reads the attribute spelling", () => {
    expect(
      only('<function name="web_search"><parameter=query>cats</parameter></function>'),
    ).toEqual({ name: "web_search", arguments: { query: "cats" } });
  });

  it("accepts a closed zero-parameter call", () => {
    expect(only("<function=list_files></function>")).toEqual({
      name: "list_files",
      arguments: {},
    });
  });

  it("rejects an unterminated call when healing is off, and heals it when on", () => {
    const truncated = "<function=web_search><parameter=query>cats";
    expect(parseToolCallsFromText(truncated, { allowIncomplete: false })).toEqual([]);
    // A stream that ran out of budget still named the tool and the argument it was writing.
    expect(only(truncated, true)).toEqual({ name: "web_search", arguments: { query: "cats" } });
  });

  it("drops the template's newline after a tag but keeps whitespace inside a value", () => {
    expect(
      only("<function=python><parameter=code>\n  indented\n</parameter></function>"),
    ).toEqual({ name: "python", arguments: { code: "  indented\n" } });
  });
});

describe("Qwen / Hermes — <tool_call>{json}</tool_call>", () => {
  it("accepts a closed call with trailing prose", () => {
    expect(
      only('<tool_call>{"name":"web_search","arguments":{"query":"cats"}}</tool_call> on it'),
    ).toEqual({ name: "web_search", arguments: { query: "cats" } });
  });

  it("accepts `parameters` as well as `arguments`", () => {
    expect(only('<tool_call>{"name":"ls","parameters":{"path":"/tmp"}}</tool_call>')).toEqual({
      name: "ls",
      arguments: { path: "/tmp" },
    });
  });

  it("unwraps the nested `function` spelling", () => {
    expect(
      only('<tool_call>{"function":{"name":"ls","arguments":{"path":"/"}}}</tool_call>'),
    ).toEqual({ name: "ls", arguments: { path: "/" } });
  });

  it("reads a string argument containing the close tag", () => {
    // `balancedEnd` walks the JSON rather than searching for the tag, so a value quoting it survives.
    expect(
      only('<tool_call>{"name":"echo","arguments":{"s":"</tool_call>"}}</tool_call>'),
    ).toEqual({ name: "echo", arguments: { s: "</tool_call>" } });
  });

  it("heals a truncated object and refuses it when healing is off", () => {
    const cut = '<tool_call>{"name":"web_search","arguments":{"query":"cat';
    expect(parseToolCallsFromText(cut, { allowIncomplete: false })).toEqual([]);
    expect(only(cut, true)).toEqual({ name: "web_search", arguments: { query: "cat" } });
  });

  it("returns both calls when a turn writes two", () => {
    const calls = parseToolCallsFromText(
      '<tool_call>{"name":"a","arguments":{}}</tool_call>' +
        '<tool_call>{"name":"b","arguments":{}}</tool_call>',
    );
    expect(calls.map((call) => call.name)).toEqual(["a", "b"]);
    // Ids are positional and distinct — the AI SDK keys results by them.
    expect(calls.map((call) => call.id)).toEqual(["call_0", "call_1"]);
  });
});

describe("Llama-3 — <|python_tag|>", () => {
  it("reads the JSON form", () => {
    expect(only('<|python_tag|>{"name":"ls","parameters":{"path":"/"}}')).toEqual({
      name: "ls",
      arguments: { path: "/" },
    });
  });

  it("reads the dotted built-in form", () => {
    expect(only('<|python_tag|>brave_search.call(query="cats")')).toEqual({
      name: "brave_search",
      arguments: { query: "cats" },
    });
  });

  it("keeps a Windows path intact", () => {
    // The reason quoted values are taken raw: `\U` is not a JSON escape, and decoding it as one either
    // throws or mangles the path the tool is about to be handed.
    expect(only('<|python_tag|>open_file.call(path="C:\\Users\\sanjeev\\notes.txt")')).toEqual({
      name: "open_file",
      arguments: { path: "C:\\Users\\sanjeev\\notes.txt" },
    });
  });

  it("accepts bare unquoted values and Python literals", () => {
    expect(only("<|python_tag|>search.call(query=cats, limit=5, deep=True)")).toEqual({
      name: "search",
      arguments: { query: "cats", limit: 5, deep: true },
    });
  });

  it("does not split on a comma inside a quoted value", () => {
    expect(only('<|python_tag|>note.call(text="a, b, c")')).toEqual({
      name: "note",
      arguments: { text: "a, b, c" },
    });
  });

  it("rejects a truncated dotted call when healing is off", () => {
    const cut = '<|python_tag|>search.call(query="cats"';
    expect(parseToolCallsFromText(cut, { allowIncomplete: false })).toEqual([]);
    expect(only(cut, true)).toEqual({ name: "search", arguments: { query: "cats" } });
  });
});

describe("Mistral — [TOOL_CALLS] in three spellings", () => {
  it("reads the v0.3 batch array", () => {
    const calls = parseToolCallsFromText(
      '[TOOL_CALLS] [{"name":"a","arguments":{"x":1}},{"name":"b","arguments":{}}]',
    );
    expect(calls.map((call) => call.name)).toEqual(["a", "b"]);
    expect(JSON.parse(calls[0]?.arguments ?? "null")).toEqual({ x: 1 });
  });

  it("reads the v11+ named form", () => {
    expect(only('[TOOL_CALLS]web_search{"query":"cats"}')).toEqual({
      name: "web_search",
      arguments: { query: "cats" },
    });
  });

  it("reads the Ministral [ARGS] form", () => {
    expect(only('[TOOL_CALLS]web_search[ARGS]{"query":"cats"}')).toEqual({
      name: "web_search",
      arguments: { query: "cats" },
    });
  });
});

describe("bare JSON, and the dispatch order that makes it safe", () => {
  it("reads a leading bare object as a call", () => {
    expect(only('{"name":"ls","parameters":{"path":"/"}}')).toEqual({
      name: "ls",
      arguments: { path: "/" },
    });
  });

  it("keeps markup quoted inside a leading object as data", () => {
    // The reason bare JSON is resolved FIRST. If a marker pass ran before it, `[TOOL_CALLS]` inside this
    // string argument would be read as a call and tear the value in half — the model asked to write that
    // text to a file, not to invoke anything.
    expect(
      only('{"name":"write","parameters":{"content":"[TOOL_CALLS]foo{\\"a\\":1}"}}'),
    ).toEqual({ name: "write", arguments: { content: '[TOOL_CALLS]foo{"a":1}' } });

    expect(only('{"name":"write","parameters":{"content":"<tool_call>x</tool_call>"}}')).toEqual({
      name: "write",
      arguments: { content: "<tool_call>x</tool_call>" },
    });
  });

  it("ignores a JSON object that is not leading", () => {
    // A model explaining a tool writes exactly this shape mid-prose. Only the leading form is admitted,
    // so an example stays an example.
    expect(
      parseToolCallsFromText('Here is how you would call it: {"name":"ls","parameters":{}}'),
    ).toEqual([]);
  });

  it("treats an unregistered name as content when a registry is supplied", () => {
    const text = '{"name":"totally_made_up","parameters":{}}';
    expect(
      parseToolCallsFromText(text, { enabledToolNames: new Set(["ls", "write"]) }),
    ).toEqual([]);
    // …and still reads it when the caller has no registry to check against.
    expect(parseToolCallsFromText(text)).toHaveLength(1);
  });

  it("does not gate a marker dialect on the registry", () => {
    // A marker is an explicit signal: an unknown name there is a real call attempt worth reporting, so
    // the loop can tell the model the tool does not exist instead of silently dropping the turn.
    expect(
      parseToolCallsFromText('<tool_call>{"name":"nope","arguments":{}}</tool_call>', {
        enabledToolNames: new Set(["ls"]),
      }),
    ).toHaveLength(1);
  });
});

describe("hasToolSignal", () => {
  it("recognises every dialect's opener, so a stream holds the text back", () => {
    for (const marker of [
      "<tool_call>",
      "<function=web_search>",
      '<function name="x">',
      "<|python_tag|>",
      "[TOOL_CALLS]",
      "<|tool_call>",
    ]) {
      expect(hasToolSignal(`thinking… ${marker}`), marker).toBe(true);
    }
  });

  it("stays quiet on ordinary prose, including prose about tools", () => {
    for (const text of ["Let me search for that.", "I will call the function now.", ""]) {
      expect(hasToolSignal(text), text).toBe(false);
    }
  });

  it("carries the id offset so a re-parse does not renumber earlier calls", () => {
    const calls = parseToolCallsFromText('<tool_call>{"name":"a","arguments":{}}</tool_call>', {
      idOffset: 3,
    });
    expect(calls[0]?.id).toBe("call_3");
  });
});

describe("argument repair — the syntax a local model gets wrong", () => {
  /** Every one of these was measured as DROPPED before `repair-json.ts` existed. */
  const only1 = (text: string) => {
    const calls = parseToolCallsFromText(text);
    expect(calls, `dropped: ${text}`).toHaveLength(1);
    return calls[0] as ParsedToolCall;
  };

  it("reads unquoted object keys", () => {
    const call = only1('<tool_call>{name: "ls", arguments: {path: "/tmp"}}</tool_call>');
    expect(call.name).toBe("ls");
    expect(JSON.parse(call.arguments)).toEqual({ path: "/tmp" });
    expect(call.repairs).toContain("unquoted object keys");
  });

  it("reads single-quoted strings", () => {
    const call = only1("<tool_call>{'name': 'ls', 'arguments': {'path': '/tmp'}}</tool_call>");
    expect(JSON.parse(call.arguments)).toEqual({ path: "/tmp" });
    expect(call.repairs).toContain("single-quoted strings");
  });

  it("reads a trailing comma", () => {
    const call = only1('<tool_call>{"name":"ls","arguments":{"path":"/tmp",}}</tool_call>');
    expect(JSON.parse(call.arguments)).toEqual({ path: "/tmp" });
    expect(call.repairs).toContain("trailing commas");
  });

  it("reads Python literals", () => {
    const call = only1(
      '<tool_call>{"name":"search","arguments":{"deep":True,"limit":None,"cached":False}}</tool_call>',
    );
    expect(JSON.parse(call.arguments)).toEqual({ deep: true, limit: null, cached: false });
    expect(call.repairs).toContain("Python literals (True/False/None)");
  });

  it("reads an unquoted path value, spaces and all", () => {
    // Stopping at the first space would hand the tool a different file.
    const call = only1('<tool_call>{"name":"read","arguments":{"path": /tmp/my notes.txt}}</tool_call>');
    expect(JSON.parse(call.arguments)).toEqual({ path: "/tmp/my notes.txt" });
    expect(call.repairs).toContain("unquoted string values");
  });

  it("repairs several kinds at once and records each", () => {
    const call = only1("<tool_call>{name: 'write', arguments: {path: /tmp/a, force: True,}}</tool_call>");
    expect(call.name).toBe("write");
    expect(JSON.parse(call.arguments)).toEqual({ path: "/tmp/a", force: true });
    expect(new Set(call.repairs)).toEqual(
      new Set([
        "unquoted object keys",
        "single-quoted strings",
        "unquoted string values",
        "Python literals (True/False/None)",
        "trailing commas",
      ]),
    );
  });

  it("records nothing when the model wrote valid JSON", () => {
    // The common path must stay silent: a well-behaved model should produce no log line at all.
    const call = only1('<tool_call>{"name":"ls","arguments":{"path":"/tmp"}}</tool_call>');
    expect(call.repairs).toBeUndefined();
  });

  it("does not touch a colon or comma inside a string", () => {
    // Why repair is one string-aware walk rather than a stack of regexes: a textual pass that quoted
    // "unquoted keys" or stripped "trailing commas" would corrupt this argument's data.
    const call = only1(
      '<tool_call>{name: "note", arguments: {text: "a: b, c,", other: "x"}}</tool_call>',
    );
    expect(JSON.parse(call.arguments)).toEqual({ text: "a: b, c,", other: "x" });
  });

  it("still refuses text that is not a call at all", () => {
    // Repair fixes syntax the model got wrong while writing what it meant; it invents nothing.
    expect(parseToolCallsFromText("<tool_call>not json in any dialect</tool_call>")).toEqual([]);
  });
});
