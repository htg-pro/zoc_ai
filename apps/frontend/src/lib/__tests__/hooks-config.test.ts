/**
 * Settings → Hooks' store — P2 item 17.
 *
 * What is worth a test here is not the CRUD but the two places this module decides something:
 * `sanitizeHooks` (a hand-edited or half-written entry must cost the hook, not every run) and
 * `hooksForRun` (what actually reaches the runtime's closed schema).
 *
 * `sanitizeHooks` is driven directly rather than through `localStorage`, because Node's shim is the
 * partial one `settings.ts` documents: `getItem` is not a function, so the store correctly falls back
 * to memory and a seeded key would never be read.
 */

import { beforeEach, describe, expect, it } from "vitest";

import {
  __resetHooksForTests,
  addHook,
  getHooks,
  hooksForRun,
  removeHook,
  sanitizeHooks,
  setHookEnabled,
} from "../hooks-config";

beforeEach(() => {
  __resetHooksForTests();
});

describe("sanitizeHooks", () => {
  it("drops a malformed entry rather than every hook", () => {
    const hooks = sanitizeHooks([
      { event: "PreToolUse", command: "  " },
      { event: "Whenever", command: "eslint" },
      { event: "PreToolUse", command: "eslint", blocking: true },
      "not a hook",
    ]);
    expect(hooks.map((hook) => hook.command)).toEqual(["eslint"]);
    // A stored entry with no id still gets one, so React keys and removal keep working.
    expect(hooks[0]?.id.length).toBeGreaterThan(0);
  });

  it("reads a hostile value as the safer hook, not the more powerful one", () => {
    // `"yes"` is not `true`: a hook that can refuse tool calls must say so exactly.
    expect(
      sanitizeHooks([{ event: "PreToolUse", command: "eslint", blocking: "yes" }])[0]?.blocking,
    ).toBe(false);
  });

  it("answers with no hooks for anything that is not a list", () => {
    for (const raw of [null, undefined, 7, "[]", { event: "PreToolUse" }]) {
      expect(sanitizeHooks(raw)).toEqual([]);
    }
  });
});

describe("the hooks store", () => {
  it("adds, disables and removes by id, so two hooks sharing a command stay independent", () => {
    for (const event of ["PreToolUse", "PostToolUse"] as const) {
      addHook({ event, matcher: "*", command: "make", args: [], blocking: false, enabled: true });
    }
    removeHook(getHooks()[0]?.id ?? "");
    expect(getHooks().map((hook) => hook.event)).toEqual(["PostToolUse"]);
  });

  it("sends neither the disabled hooks nor the renderer's id", () => {
    addHook({
      event: "PreToolUse",
      matcher: "*",
      command: "guard",
      args: [],
      blocking: true,
      enabled: true,
    });
    addHook({
      event: "PostToolUse",
      matcher: "*",
      command: "format",
      args: [],
      blocking: false,
      enabled: true,
    });
    setHookEnabled(getHooks()[1]?.id ?? "", false);

    const wire = hooksForRun();
    expect(wire).toEqual([{ event: "PreToolUse", command: "guard", args: [], blocking: true }]);
    // `matcher: "*"` is omitted rather than sent: the runner treats absent and `"*"` alike, and the
    // shorter body is the one with nothing to disagree about.
    expect(wire[0]).not.toHaveProperty("matcher");
    expect(wire[0]).not.toHaveProperty("id");
  });

  it("keeps a named tool matcher on the wire", () => {
    addHook({
      event: "PostToolUse",
      matcher: "workspace_write_files",
      command: "prettier",
      args: ["--write"],
      blocking: false,
      enabled: true,
    });
    expect(hooksForRun()[0]).toEqual({
      event: "PostToolUse",
      matcher: "workspace_write_files",
      command: "prettier",
      args: ["--write"],
      blocking: false,
    });
  });
});
