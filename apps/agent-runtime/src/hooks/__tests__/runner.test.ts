/**
 * The hooks runner's rules — P2 item 17.
 *
 * Feature: zoc-agent-chat-rebuild, production-plan P2 task 17 (hooks runner).
 *
 * Each of these is a rule the runner enforces in code rather than trusting to configuration, because a
 * hook is arbitrary shell and the failure modes are asymmetric: a hook that wrongly permits is a silent
 * hole, and a hook that wrongly blocks is an agent nobody can use.
 */
import { describe, expect, it, vi } from "vitest";

import { tool } from "ai";
import { z } from "zod";

import {
  createHookRunner,
  hookUngatedTools,
  MAX_HOOK_TIMEOUT_MS,
  type HookSpec,
} from "../runner.ts";
import type { ToolDescriptor } from "../../tools/registry.ts";
// From the client that owns it, not re-exported through the runner: one definition of what a command
// returns, wherever it is read.
import type { RunCommandResult } from "../../tools/workspace-client.ts";

/** A `runCommand` that answers with a fixed exit code, recording what it was asked to run. */
function commandStub(answer: Partial<RunCommandResult> | { fail: string }): {
  runCommand: NonNullable<Parameters<typeof createHookRunner>[0]["runCommand"]>;
  calls: { command: string; args?: readonly string[]; timeoutMs?: number }[];
} {
  const calls: { command: string; args?: readonly string[]; timeoutMs?: number }[] = [];
  const runCommand = vi.fn(
    async (request: { command: string; args?: readonly string[]; timeoutMs?: number }) => {
      calls.push(request);
      if ("fail" in answer) {
        return {
          ok: false as const,
          code: "workspace_failed",
          message: answer.fail,
          retryable: false,
        };
      }
      return {
        ok: true as const,
        value: { exitCode: 0, stdout: "", stderr: "", timedOut: false, ...answer },
      };
    },
  );
  return { runCommand, calls };
}

const runner = (
  hooks: readonly HookSpec[],
  answer: Partial<RunCommandResult> | { fail: string } = {},
) => {
  const stub = commandStub(answer);
  return {
    ...createHookRunner({ hooks, runCommand: stub.runCommand, runId: "run_1" }),
    calls: stub.calls,
  };
};

describe("PreToolUse", () => {
  it("permits when the hook exits zero", async () => {
    const r = runner([{ event: "PreToolUse", command: "lint" }]);
    expect(await r.preToolUse("workspace_apply_hunks")).toEqual({ blocked: false });
    expect(r.calls).toHaveLength(1);
  });

  it("blocks on a non-zero exit only when the hook asked to block", async () => {
    const enforcing = runner([{ event: "PreToolUse", command: "lint", blocking: true }], {
      exitCode: 1,
      stderr: "two files are unformatted",
    });
    const outcome = await enforcing.preToolUse("workspace_apply_hunks");
    expect(outcome.blocked).toBe(true);
    // The hook's own words reach the refusal: a reason the model cannot read is one it retries verbatim.
    expect(outcome.reason).toContain("two files are unformatted");

    // The same failure without `blocking` is a notification, not a veto.
    const advisory = runner([{ event: "PreToolUse", command: "lint" }], { exitCode: 1 });
    expect(await advisory.preToolUse("workspace_apply_hunks")).toEqual({ blocked: false });
  });

  it("blocks when a blocking hook could not run at all", async () => {
    // The one case where a broken hook is fatal: a hook configured to police a call must not silently
    // permit it because the binary is missing.
    const r = runner([{ event: "PreToolUse", command: "missing", blocking: true }], {
      fail: "no such command",
    });
    const outcome = await r.preToolUse("workspace_apply_hunks");
    expect(outcome.blocked).toBe(true);
    expect(outcome.reason).toContain("could not run");
  });

  it("does not fail the tool call when a non-blocking hook cannot run", async () => {
    // A broken hook must not brick the agent, or configuring one is a risk nobody should take.
    const r = runner([{ event: "PreToolUse", command: "missing" }], { fail: "no such command" });
    expect(await r.preToolUse("workspace_apply_hunks")).toEqual({ blocked: false });
  });

  it("treats a timeout as a failure and says so", async () => {
    const r = runner([{ event: "PreToolUse", command: "slow", blocking: true }], {
      timedOut: true,
      exitCode: null,
    });
    const outcome = await r.preToolUse("workspace_apply_hunks");
    expect(outcome.blocked).toBe(true);
    expect(outcome.reason).toContain("timed out");
  });

  it("stops at the first blocking failure rather than running the rest", async () => {
    // The call is already refused; running further hooks would spend the user's time on a decision
    // that cannot change.
    const r = runner(
      [
        { event: "PreToolUse", command: "first", blocking: true },
        { event: "PreToolUse", command: "second" },
      ],
      { exitCode: 1 },
    );
    await r.preToolUse("workspace_apply_hunks");
    expect(r.calls.map((call) => call.command)).toEqual(["first"]);
  });
});

it("reports one hook identity and a blocked outcome without arguments or output", async () => {
  const onProgress = vi.fn();
  const r = createHookRunner({
    hooks: [{ event: "PreToolUse", command: "lint", args: ["private-arg"], blocking: true }],
    ...commandStub({ exitCode: null, timedOut: true, stderr: "private-output" }),
    runId: "run_1",
    onProgress,
  });
  expect(await r.preToolUse("workspace_read")).toMatchObject({ blocked: true });
  const activityId = onProgress.mock.calls[0]?.[0];
  expect(onProgress.mock.calls).toEqual(
    [
      { state: "running", timedOut: false },
      { state: "blocked", timedOut: true },
    ].map((receipt) => [
      activityId,
      {
        kind: "hook",
        command: "lint",
        event: "PreToolUse",
        toolName: "workspace_read",
        exitCode: null,
        ...receipt,
      },
    ]),
  );
});

it("does not continue a tool call after an aborted pre-hook", async () => {
  const abort = new AbortController();
  const onProgress = vi.fn();
  const r = createHookRunner({
    hooks: [{ event: "PreToolUse", command: "lint" }],
    runId: "run_1",
    signal: abort.signal,
    runCommand: async () => {
      abort.abort();
      return { ok: true, value: { exitCode: null, timedOut: false, stdout: "", stderr: "" } };
    },
    onProgress,
  });
  await expect(r.preToolUse("workspace_read")).rejects.toMatchObject({ name: "AbortError" });
  expect(onProgress.mock.calls.map(([, progress]) => progress.state)).toEqual([
    "running",
    "cancelled",
  ]);
});

describe("matchers select which tools a hook fires for", () => {
  it("fires for one named tool, and for every tool on '*' or absent", async () => {
    const specs: HookSpec[] = [
      { event: "PreToolUse", command: "only-writes", matcher: "workspace_apply_hunks" },
      { event: "PreToolUse", command: "everything", matcher: "*" },
      { event: "PreToolUse", command: "also-everything" },
    ];
    const write = runner(specs);
    await write.preToolUse("workspace_apply_hunks");
    expect(write.calls.map((call) => call.command)).toEqual([
      "only-writes",
      "everything",
      "also-everything",
    ]);

    const read = runner(specs);
    await read.preToolUse("workspace_read");
    expect(read.calls.map((call) => call.command)).toEqual(["everything", "also-everything"]);
  });

  it("treats a matcher as a literal name, never a pattern", async () => {
    // Tool names are a closed set the surface can offer as a list. A user-supplied regex evaluated
    // against every tool call is a foot-gun with no upside — the same reasoning that keeps
    // `workspace_grep` literal.
    const r = runner([{ event: "PreToolUse", command: "hook", matcher: "workspace_.*" }]);
    await r.preToolUse("workspace_read");
    expect(r.calls).toHaveLength(0);
  });
});

describe("PostToolUse can never block", () => {
  it("ignores `blocking` entirely, because the call already happened", async () => {
    const r = runner([{ event: "PostToolUse", command: "format", blocking: true }], {
      exitCode: 1,
    });
    // The signature has no way to refuse: a veto after the fact would be a lie.
    await expect(r.postToolUse("workspace_apply_hunks")).resolves.toBeUndefined();
    expect(r.calls).toHaveLength(1);
  });

  it("does not fire pre-hooks, and pre does not fire post-hooks", async () => {
    const both = runner([
      { event: "PreToolUse", command: "before" },
      { event: "PostToolUse", command: "after" },
    ]);
    await both.preToolUse("workspace_read");
    expect(both.calls.map((call) => call.command)).toEqual(["before"]);
  });
});

describe("timeouts are bounded by the runner, not by the config", () => {
  it("clamps a hook that asks to hold a tool call for an hour", async () => {
    const r = runner([{ event: "PreToolUse", command: "slow", timeoutMs: 3_600_000 }]);
    await r.preToolUse("workspace_read");
    expect(r.calls[0]?.timeoutMs).toBe(MAX_HOOK_TIMEOUT_MS);
  });

  it("applies a short default when a hook names none", async () => {
    const r = runner([{ event: "PreToolUse", command: "quick" }]);
    await r.preToolUse("workspace_read");
    expect(r.calls[0]?.timeoutMs).toBe(10_000);
  });

  it("refuses a zero or negative timeout rather than passing it through", async () => {
    // `timeoutMs: 0` reaching the bridge would mean "no timeout" on some paths — the opposite of what
    // the config says.
    for (const timeoutMs of [0, -1]) {
      const r = runner([{ event: "PreToolUse", command: "x", timeoutMs }]);
      await r.preToolUse("workspace_read");
      expect(r.calls[0]?.timeoutMs).toBe(1);
    }
  });
});

describe("a transport that throws", () => {
  /** `runCommand` rejects rather than answering an outcome — a malformed bridge reply does this. */
  const throwing = (hooks: readonly HookSpec[]) =>
    createHookRunner({
      hooks,
      runCommand: async () => {
        throw new Error("unexpected end of JSON input");
      },
      runId: "run_1",
    });

  it("does not fail the tool call for a non-blocking hook", async () => {
    // The rule this module states: a hook that cannot run is the hook's problem. A rejection is a
    // hook that could not run, not a hook that refused.
    expect(await throwing([{ event: "PreToolUse", command: "lint" }]).preToolUse("t")).toEqual({
      blocked: false,
    });
  });

  it("still refuses when a blocking hook could not run", async () => {
    const outcome = await throwing([
      { event: "PreToolUse", command: "guard", blocking: true },
    ]).preToolUse("t");
    expect(outcome.blocked).toBe(true);
  });

  it("never turns a completed tool call into a failure", async () => {
    // The bug this covers: an unhandled rejection here propagated out of the gate, so a *successful*
    // write whose formatter hook could not run was reported to the model as an error.
    await expect(
      throwing([{ event: "PostToolUse", command: "prettier" }]).postToolUse("t"),
    ).resolves.toBeUndefined();
  });
});

describe("hookUngatedTools", () => {
  const readTool: ToolDescriptor = {
    name: "workspace_read",
    kind: "read",
    description: "",
    tool: tool({
      description: "",
      inputSchema: z.object({ path: z.string() }),
      execute: async () => ({ ok: true, content: "hello" }),
    }),
  };

  const call = async (descriptor: ToolDescriptor) => {
    const execute = descriptor.tool?.execute as (a: unknown, o: unknown) => Promise<unknown>;
    return (await execute({ path: "a.ts" }, {})) as Record<string, unknown>;
  };

  it("fires a hook for a read tool, which the gate never wraps", async () => {
    const stub = commandStub({ exitCode: 0 });
    const [wrapped] = hookUngatedTools(
      [readTool],
      createHookRunner({
        hooks: [
          { event: "PreToolUse", command: "before" },
          { event: "PostToolUse", command: "after" },
        ],
        runCommand: stub.runCommand,
        runId: "run_1",
      }),
    );
    expect(await call(wrapped as ToolDescriptor)).toEqual({ ok: true, content: "hello" });
    expect(stub.calls.map((entry) => entry.command)).toEqual(["before", "after"]);
  });

  it("refuses the read when a blocking hook exits non-zero", async () => {
    const stub = commandStub({ exitCode: 3, stderr: "not on my watch" });
    const [wrapped] = hookUngatedTools(
      [readTool],
      createHookRunner({
        hooks: [{ event: "PreToolUse", command: "guard", blocking: true }],
        runCommand: stub.runCommand,
        runId: "run_1",
      }),
    );
    const result = await call(wrapped as ToolDescriptor);
    expect(result.ok).toBe(false);
    expect(result.code).toBe("hook_blocked");
    expect(String(result.message)).toContain("not on my watch");
  });

  it("leaves gated kinds and executeless tools untouched", async () => {
    const runner_ = createHookRunner({
      hooks: [{ event: "PreToolUse", command: "before" }],
      runCommand: commandStub({}).runCommand,
      runId: "run_1",
    });
    const mutation: ToolDescriptor = {
      // Gated, so its hooks run inside the gate. Wrapping here too would fire every hook twice.
      name: "workspace_apply_hunks",
      kind: "write",
      description: "",
      tool: tool({
        description: "",
        inputSchema: z.object({ planId: z.string() }),
        execute: async () => ({ ok: true }),
      }),
    };
    const terminal: ToolDescriptor = {
      // R11.3: terminal *because* nothing runs it. A wrapper would give the loop something to await.
      name: "declare_complete",
      kind: "read",
      description: "",
      tool: tool({ description: "", inputSchema: z.object({ summary: z.string() }) }),
    };
    const wrapped = hookUngatedTools([mutation, terminal], runner_);
    expect(wrapped[0]).toBe(mutation);
    expect(wrapped[1]).toBe(terminal);
  });
});
