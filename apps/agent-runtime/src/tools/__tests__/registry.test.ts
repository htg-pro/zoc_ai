/**
 * Tool registry guards and Property 15 — zoc-agent-chat-rebuild.
 *
 * Feature: zoc-agent-chat-rebuild, Property 15.
 *
 * Property 15: Workspace failure is retryable and non-fatal (validates R6.6)
 *
 * Plus the R10.16 guard, which is the assertion that pins the single-mutation-path
 * decision rather than trusting a comment: the tool-name set contains no
 * `write_file` and no `delete_file`, and every tool tagged `write` resolves to
 * `workspace_apply_hunks`.
 */

import { describe, expect, it, vi } from "vitest";
import fc from "fast-check";
import { tool } from "ai";
import { z } from "zod";
import type { ToolKind } from "@zoc-studio/shared-types";

import {
  COMPLETION_TOOL,
  FORBIDDEN_TOOL_NAMES,
  MCP_PREFIX,
  MUTATION_TOOL,
  PLAN_TOOL,
  assertReadOnlyRegistry,
  assertRegistryIsWellFormed,
  buildToolDescriptors,
  kindOf,
  toToolMap,
  toolCatalogue,
  type ToolDescriptor,
} from "../registry.ts";
import { SKILL_TOOL } from "../skill-descriptor.ts";
import { SUBAGENT_TOOL } from "../subagent.ts";
import { ABSENT_DIGEST, WorkspaceClient } from "../workspace-client.ts";

const RUNS = { numRuns: 200 } as const;

/** A gate that records calls and otherwise passes through. */
function recordingGate() {
  const gated: Array<{ name: string; kind: ToolKind }> = [];
  const gate = <A, R>(name: string, kind: ToolKind, execute: (args: A) => Promise<R>) => {
    gated.push({ name, kind });
    return execute;
  };
  return { gated, gate };
}

/** A stand-in for `tools/plan.ts`'s tool: this file tests the registry, not the plan. */
const planStub = tool({
  description: "stub",
  inputSchema: z.object({ title: z.string() }),
  execute: async () => ({ ok: true }),
});

/** A well-formed completion entry, for the assertion tests below. */
const completionEntry = (): ToolDescriptor => ({
  name: COMPLETION_TOOL,
  kind: "read",
  description: "",
  tool: tool({ description: "", inputSchema: z.object({ summary: z.string() }) }),
});

function descriptors(client: WorkspaceClient): readonly ToolDescriptor[] {
  const { gate } = recordingGate();
  return buildToolDescriptors({
    workspace: client,
    sessionId: "sess_1",
    mode: "agent",
    gated: gate,
  });
}

function clientWith(fetchImpl: typeof fetch): WorkspaceClient {
  return new WorkspaceClient({
    bridgeUrl: "http://127.0.0.1:9/bridge",
    servicesUrl: "http://127.0.0.1:9",
    token: "token-0123456789",
    fetchImpl,
  });
}

it("runs repository tests in the exact working directory and argv recorded by verification", async () => {
  const client = clientWith(vi.fn());
  const execute = vi.spyOn(client, "runCommand").mockResolvedValue({
    ok: true,
    value: { exitCode: 0, stdout: "", stderr: "", timedOut: false },
  });
  const target = descriptors(client).find((descriptor) => descriptor.name === "workspace_run_tests");
  await target!.tool!.execute!({ command: "pnpm", args: ["test", "suite one"], cwd: "packages/a" }, {} as never);
  expect(execute).toHaveBeenCalledWith(expect.objectContaining({
    command: "pnpm", args: ["test", "suite one"], cwd: "packages/a",
  }));
});

describe("R10.16: exactly one mutation path", () => {
  const list = descriptors(clientWith(vi.fn()));

  it("contains no write_file and no delete_file", () => {
    const names = list.map((descriptor) => descriptor.name);
    for (const forbidden of FORBIDDEN_TOOL_NAMES) {
      expect(names).not.toContain(forbidden);
    }
  });

  it("resolves every write-kind tool to workspace_apply_hunks", () => {
    const writers = list.filter((descriptor) => descriptor.kind === "write");
    expect(writers).toHaveLength(1);
    expect(writers[0]?.name).toBe(MUTATION_TOOL);
  });

  it("refuses a registry that adds a forbidden name", () => {
    for (const forbidden of FORBIDDEN_TOOL_NAMES) {
      expect(() =>
        assertRegistryIsWellFormed([
          { name: forbidden, kind: "write", description: "", tool: null },
          completionEntry(),
        ]),
      ).toThrow(/R10\.16/);
    }
  });

  it("refuses a second write-kind tool under any name", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: 1, maxLength: 24 }).filter((name) => name !== MUTATION_TOOL),
        (name) => {
          expect(() =>
            assertRegistryIsWellFormed([
              { name, kind: "write", description: "", tool: null },
              completionEntry(),
            ]),
          ).toThrow(/single mutation path|R10\.16/);
        },
      ),
      RUNS,
    );
  });

  it("refuses a duplicate tool name", () => {
    expect(() =>
      assertRegistryIsWellFormed([
        { name: "workspace_read", kind: "read", description: "", tool: null },
        { name: "workspace_read", kind: "read", description: "", tool: null },
        completionEntry(),
      ]),
    ).toThrow(/collision/);
  });

  it("covers all four HunkActions through the one tool", () => {
    // R10.10: no action needs a tool of its own.
    const mutation = list.find((descriptor) => descriptor.name === MUTATION_TOOL);
    expect(mutation).toBeDefined();
    const schema = JSON.stringify(mutation?.tool?.inputSchema ?? {});
    for (const action of ["create", "modify", "delete", "rename"]) {
      expect(schema).toContain(action);
    }
  });
});

describe("registry shape", () => {
  const list = descriptors(clientWith(vi.fn()));

  it("names built-ins with the workspace_ prefix or a control verb", () => {
    for (const descriptor of list) {
      const ok =
        descriptor.name.startsWith("workspace_") ||
        descriptor.name === PLAN_TOOL ||
        descriptor.name === SUBAGENT_TOOL ||
        descriptor.name === SKILL_TOOL ||
        descriptor.name === COMPLETION_TOOL;
      expect(ok, `unexpected tool name ${descriptor.name}`).toBe(true);
    }
  });

  it("reserves the MCP namespace without using it in M1", () => {
    expect(MCP_PREFIX).toBe("mcp__");
    for (const descriptor of list) {
      expect(descriptor.name.startsWith(MCP_PREFIX)).toBe(false);
    }
  });

  it("gives declare_complete a callable tool with no execute (R11.3)", () => {
    const completion = list.find((descriptor) => descriptor.name === COMPLETION_TOOL);
    expect(completion).toBeDefined();
    // Callable, so the model is told about it and `hasToolCall` can fire; and with
    // no `execute`, so the call is never resolved. The absence *is* the signal —
    // but only for a tool that reached the model in the first place.
    expect(completion?.tool).not.toBeNull();
    expect(completion?.tool?.execute).toBeUndefined();
    expect(completion?.tool?.inputSchema).toBeDefined();
  });

  it("refuses a registry with no way to end, or one whose end is unreachable", () => {
    const read: ToolDescriptor = {
      name: "workspace_read",
      kind: "read",
      description: "",
      tool: null,
    };
    expect(() => assertRegistryIsWellFormed([read])).toThrow(/missing/);
    expect(() =>
      assertRegistryIsWellFormed([
        read,
        { name: COMPLETION_TOOL, kind: "read", description: "", tool: null },
      ]),
    ).toThrow(/hasToolCall can never fire/);
    expect(() =>
      assertRegistryIsWellFormed([
        read,
        {
          name: COMPLETION_TOOL,
          kind: "read",
          description: "",
          tool: tool({
            description: "",
            inputSchema: z.object({ summary: z.string() }),
            execute: async () => ({ ok: true }),
          }),
        },
      ]),
    ).toThrow(/has an execute/);
  });

  it("never gates read or search, and always gates the rest", () => {
    for (const entry of toolCatalogue(list)) {
      const shouldGate = entry.kind !== "read" && entry.kind !== "search";
      expect(entry.gated, entry.name).toBe(shouldGate);
    }
  });

  it("puts the completion tool in the agent's map and omits an unsupplied plan tool", () => {
    const map = toToolMap(list);
    // The terminal signal has to be in the map or the model can never send it.
    expect(Object.keys(map)).toContain(COMPLETION_TOOL);
    expect(Object.keys(map)).toContain("workspace_read");
    expect(Object.keys(map)).toContain(MUTATION_TOOL);
    // `propose_plan` was not supplied here, so it is listed but not callable.
    expect(list.some((descriptor) => descriptor.name === PLAN_TOOL)).toBe(true);
    expect(Object.keys(map)).not.toContain(PLAN_TOOL);
  });

  it("carries the plan tool into the map once the Run supplies it", () => {
    const withPlan = buildToolDescriptors({
      workspace: clientWith(vi.fn()),
      sessionId: "sess_1",
      mode: "agent",
      proposePlan: planStub,
      gated: recordingGate().gate,
    });
    expect(Object.keys(toToolMap(withPlan))).toContain(PLAN_TOOL);
  });

  it("resolves a kind for every registered tool and null for anything else", () => {
    for (const descriptor of list) {
      expect(kindOf(list, descriptor.name)).toBe(descriptor.kind);
    }
    expect(kindOf(list, "no_such_tool")).toBeNull();
  });

  it("wraps exactly the gated tools and no others", () => {
    const { gated, gate } = recordingGate();
    buildToolDescriptors({
      workspace: clientWith(vi.fn()),
      sessionId: "sess_1",
      mode: "agent",
      gated: gate,
    });
    const wrapped = gated.map((entry) => entry.name).sort();
    expect(wrapped).toEqual([MUTATION_TOOL, "workspace_run_command", "workspace_run_tests"]);
  });
});

describe("P2 item 14: the agent can enumerate and grep the workspace", () => {
  /** A client whose bridge answers `body` for whatever route is called. */
  function answering(body: unknown): WorkspaceClient {
    return clientWith(
      vi.fn(async () =>
        Promise.resolve(new Response(JSON.stringify(body), { status: 200 })),
      ) as unknown as typeof fetch,
    );
  }

  /** The registered descriptor's `tool`, asserted non-null so each case reads as one call. */
  function toolNamed(name: string, client: WorkspaceClient) {
    const found = descriptors(client).find((descriptor) => descriptor.name === name);
    expect(found, `${name} is not registered`).toBeDefined();
    const inner = found?.tool;
    expect(inner, `${name} has no tool`).not.toBeNull();
    return inner as NonNullable<typeof inner>;
  }

  it("registers both as read-kind, so the policy gate treats them as reads", () => {
    // `read`/`search` kinds are never gated (R11.3). That is right: neither mutates anything, and a
    // model that must ask permission to *look* cannot orient itself in a workspace it has not seen.
    const list = descriptors(clientWith(vi.fn()));
    const kinds = new Map(list.map((descriptor) => [descriptor.name, descriptor.kind]));
    expect(kinds.get("workspace_list")).toBe("read");
    expect(kinds.get("workspace_grep")).toBe("search");
  });

  it("sends the listing request the bridge route expects", async () => {
    const fetchImpl = vi.fn(async () =>
      Promise.resolve(new Response(JSON.stringify({ entries: [], truncated: false }), { status: 200 })),
    ) as unknown as typeof fetch;
    const client = clientWith(fetchImpl);
    const listTool = toolNamed("workspace_list", client);
    await listTool.execute?.({ path: "src", depth: 3 }, {} as never);

    const [url, init] = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock
      .calls[0]!;
    expect(String(url)).toContain("/workspace/list");
    // Snake case on the wire, because the route is Rust and `serde` names the field `run_id`.
    expect(JSON.parse(String(init.body))).toMatchObject({ path: "src", depth: 3, run_id: "" });
  });

  it("sends the grep request, and never asks for a regex", async () => {
    const fetchImpl = vi.fn(async () =>
      Promise.resolve(
        new Response(JSON.stringify({ files: [], total: 0, truncated: false }), { status: 200 }),
      ),
    ) as unknown as typeof fetch;
    const client = clientWith(fetchImpl);
    const grepTool = toolNamed("workspace_grep", client);
    await grepTool.execute?.(
      { query: "helper", includes: ["**/*.ts"], excludes: [], caseSensitive: true, maxResults: 20 },
      {} as never,
    );

    const [, init] = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock
      .calls[0]!;
    const body = JSON.parse(String(init.body)) as Record<string, unknown>;
    expect(body).toMatchObject({
      query: "helper",
      includes: ["**/*.ts"],
      case_sensitive: true,
      max_results: 20,
    });
    // No regex flag is sent, and Desktop_Core leaves `is_regex` false: a model cannot hand this a
    // catastrophically-backtracking pattern and stall the user's machine.
    expect(body).not.toHaveProperty("is_regex");
    expect(body).not.toHaveProperty("regex");
  });

  it("returns a truncated listing as truncated rather than as everything", async () => {
    // An agent that believes a cut listing is complete will overlook what it never saw, so the cap has
    // to survive into the tool result.
    const client = answering({ entries: [{ path: "a.ts", kind: "file" }], truncated: true });
    const result = await toolNamed("workspace_list", client).execute?.(
      { path: "", depth: 2 },
      {} as never,
    );
    expect(result).toMatchObject({ ok: true, truncated: true });
  });

  it("surfaces a refused path as a tool error the model can read", async () => {
    const fetchImpl = vi.fn(async () =>
      Promise.resolve(
        new Response(JSON.stringify({ code: "path_refused", message: "outside the workspace" }), {
          status: 403,
        }),
      ),
    ) as unknown as typeof fetch;
    const result = await toolNamed("workspace_list", clientWith(fetchImpl)).execute?.(
      { path: "../..", depth: 2 },
      {} as never,
    );
    // Not a throw: the loop has to be able to tell the model its path was refused and let it try another.
    expect(result).toMatchObject({ ok: false });
  });
});

describe("R32.5: Ask mode's registry is read-only", () => {
  function ask(): { list: readonly ToolDescriptor[]; gated: Array<{ name: string }> } {
    const { gated, gate } = recordingGate();
    const list = buildToolDescriptors({
      workspace: clientWith(vi.fn()),
      sessionId: "sess_1",
      mode: "ask",
      proposePlan: planStub,
      gated: gate,
    });
    return { list, gated };
  }

  it("offers reading, searching, and ending — and nothing else", () => {
    const names = ask()
      .list.map((descriptor) => descriptor.name)
      .sort();
    // `workspace_list` and `workspace_grep` belong here (P2 item 14): both are read-kind, both mutate
    // nothing, and Ask mode's restriction is about effects rather than about how much the model may
    // look at. Answering "where is this handled?" without them meant guessing paths.
    // `spawn_subagent` belongs here for the same reason (P2 item 15): a child gets exactly this
    // registry, so delegating a read is still only reading, and Ask mode is the mode that most wants
    // forty files read and summarised. It is listed with no callable tool when the Run supplied none.
    // `use_skill` too, and for the same reason: a skill is text out of a file this workspace ships, so
    // loading one is reading (P4 item 22).
    // `.sort()`ed, so this is alphabetical rather than registry order.
    expect(names).toEqual([
      COMPLETION_TOOL,
      SUBAGENT_TOOL,
      SKILL_TOOL,
      "workspace_grep",
      "workspace_list",
      "workspace_read",
      "workspace_search_context",
    ]);
  });

  it("omits propose_plan even when the Run supplies it (design.md:1536)", () => {
    // Supplied above and still absent: the mode decides the registry, not the
    // availability of an implementation.
    expect(ask().list.some((descriptor) => descriptor.name === PLAN_TOOL)).toBe(false);
    expect(Object.keys(toToolMap(ask().list))).not.toContain(PLAN_TOOL);
  });

  it("never builds a gated closure, because it offers nothing to gate", () => {
    // Built, not filtered. A registry assembled in full and then trimmed would
    // have called the gate for the mutation path on the way.
    expect(ask().gated).toEqual([]);
  });

  it("still lets the model end the conversation", () => {
    expect(Object.keys(toToolMap(ask().list))).toContain(COMPLETION_TOOL);
  });

  it("refuses an Ask registry that reaches the workspace or offers a plan", () => {
    expect(() =>
      assertReadOnlyRegistry([{ name: MUTATION_TOOL, kind: "write", description: "", tool: null }]),
    ).toThrow(/R32\.5/);
    expect(() =>
      assertReadOnlyRegistry([
        { name: "workspace_run_command", kind: "execute", description: "", tool: null },
      ]),
    ).toThrow(/R32\.5/);
    expect(() =>
      assertReadOnlyRegistry([{ name: PLAN_TOOL, kind: "read", description: "", tool: null }]),
    ).toThrow(/no place in Ask mode/);
  });

  it("leaves Plan and Agent mode registries whole", () => {
    for (const mode of ["plan", "agent"] as const) {
      const list = buildToolDescriptors({
        workspace: clientWith(vi.fn()),
        sessionId: "sess_1",
        mode,
        proposePlan: planStub,
        gated: recordingGate().gate,
      });
      const names = list.map((descriptor) => descriptor.name);
      expect(names, mode).toContain(MUTATION_TOOL);
      expect(names, mode).toContain(PLAN_TOOL);
      expect(names, mode).toContain(COMPLETION_TOOL);
    }
  });
});

describe("Property 15: workspace failure is retryable and non-fatal (R6.6)", () => {
  it("turns every transport failure into a retryable result, never a throw", async () => {
    const failures = [
      () => Promise.reject(new Error("ECONNREFUSED")),
      () => Promise.reject(new TypeError("fetch failed")),
      () => Promise.reject(new Error("socket hang up")),
    ];

    for (const failure of failures) {
      const client = clientWith(failure as unknown as typeof fetch);
      const outcome = await client.read("src/index.ts");
      expect(outcome.ok).toBe(false);
      expect(outcome.ok === false && outcome.retryable).toBe(true);
      expect(outcome.ok === false && outcome.code).toBe("workspace_unavailable");
    }
  });

  it("marks a 5xx or back-off status retryable and a 4xx not", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom(400, 403, 404, 409, 413, 422, 408, 425, 429, 500, 502, 503, 504),
        async (status) => {
          const client = clientWith(
            (async () =>
              new Response(JSON.stringify({ code: "x", message: "y" }), {
                status,
              })) as unknown as typeof fetch,
          );
          const outcome = await client.read("src/index.ts");
          expect(outcome.ok).toBe(false);
          const expected = status >= 500 || [408, 425, 429].includes(status);
          expect(outcome.ok === false && outcome.retryable, `status ${status}`).toBe(expected);
        },
      ),
      { numRuns: 30 },
    );
  });

  it("treats an unresolved endpoint as retryable rather than fatal", async () => {
    const client = new WorkspaceClient({
      bridgeUrl: null,
      servicesUrl: null,
      token: "t",
      fetchImpl: vi.fn() as unknown as typeof fetch,
    });
    for (const outcome of [
      await client.read("a"),
      await client.applyHunks({ planId: "p", files: [{ path: "a", action: "modify" }] }),
      await client.runCommand({ command: "true" }),
      await client.contextSearch("s", "q"),
    ]) {
      expect(outcome.ok).toBe(false);
      expect(outcome.ok === false && outcome.retryable).toBe(true);
    }
  });

  it("surfaces a failure as a tool result the model can read", async () => {
    const client = clientWith((async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch);
    const list = descriptors(client);
    const read = list.find((descriptor) => descriptor.name === "workspace_read");
    const execute = read?.tool?.execute as (args: { path: string }) => Promise<unknown>;

    // The whole point: this resolves, it does not reject. A throw here would end
    // the Run for a service that is merely restarting.
    const result = (await execute({ path: "src/index.ts" })) as Record<string, unknown>;
    expect(result.ok).toBe(false);
    expect(result.retryable).toBe(true);
    expect(typeof result.message).toBe("string");
  });

  it("does not mark a non-JSON error body as unreadable", async () => {
    const client = clientWith(
      (async () =>
        new Response("<html>gateway timeout</html>", { status: 504 })) as unknown as typeof fetch,
    );
    const outcome = await client.read("a");
    expect(outcome.ok).toBe(false);
    expect(outcome.ok === false && outcome.retryable).toBe(true);
    // The HTML body is not echoed into the message.
    expect(outcome.ok === false && outcome.message).not.toContain("<html>");
  });
});

describe("apply-hunks request shaping", () => {
  it("sends all four actions through one call with snake_case keys", async () => {
    const bodies: string[] = [];
    const client = clientWith((async (_url: unknown, init?: RequestInit) => {
      bodies.push(String(init?.body));
      return new Response(JSON.stringify({ plan_id: "p", applied: [], checkpoint_id: null }), {
        status: 200,
      });
    }) as unknown as typeof fetch);

    await client.applyHunks({
      planId: "plan_1",
      files: [
        { path: "new.ts", action: "create", unifiedDiff: "@@", baseDigest: ABSENT_DIGEST },
        { path: "old.ts", action: "modify", unifiedDiff: "@@", baseDigest: "sha256:aa" },
        { path: "gone.ts", action: "delete", unifiedDiff: "@@" },
        { path: "to.ts", action: "rename", sourcePath: "from.ts" },
      ],
    });

    expect(bodies).toHaveLength(1);
    const body = JSON.parse(bodies[0] as string) as Record<string, unknown>;
    expect(body.plan_id).toBe("plan_1");
    expect(body.checkpoint).toBe(true);
    const files = body.files as Array<Record<string, unknown>>;
    expect(files.map((file) => file.action)).toEqual(["create", "modify", "delete", "rename"]);
    expect(files[0]?.base_digest).toBe(ABSENT_DIGEST);
    expect(files[3]?.source_path).toBe("from.ts");
  });

  it("keeps the absent-file digest distinct from an empty file's", () => {
    // R10.15, asserted on the TypeScript side too so both ends agree.
    expect(ABSENT_DIGEST).toBe("absent:0");
    expect(ABSENT_DIGEST).not.toMatch(/^sha256:/);
  });
});

describe("ui-rebuild UR2.5.1: the mutation call emits its diffs before the gate", () => {
  /**
   * The ordering *is* the requirement. A Diff_Part written after the gate resolves cannot inform the
   * decision the gate is waiting on, and the review card would render hunks for a write that has
   * already landed. So the gate here never resolves on its own: what is asserted is what exists while
   * the user is still deciding.
   */
  function mutationWith(gateOpens: Promise<void>) {
    const written: Array<{ planId: string; path: string; hunkIds: string[] }> = [];
    const applied: string[] = [];
    const client = clientWith((async () => {
      applied.push("called");
      return new Response(JSON.stringify({ plan_id: "p", applied: [], checkpoint_id: null }), {
        status: 200,
      });
    }) as unknown as typeof fetch);

    const list = buildToolDescriptors({
      workspace: client,
      sessionId: "sess_1",
      runId: "run_1",
      mode: "agent",
      gated:
        <A, R>(_name: string, _kind: ToolKind, execute: (args: A) => Promise<R>) =>
        async (args: A) => {
          await gateOpens;
          return execute(args);
        },
      writeDiff: (part) => {
        written.push({
          planId: part.planId,
          path: part.path,
          hunkIds: part.hunks.map((hunk) => hunk.hunkId),
        });
      },
    });

    const mutation = list.find((descriptor) => descriptor.name === MUTATION_TOOL);
    const execute = mutation?.tool?.execute as (args: unknown) => Promise<unknown>;
    return { execute, written, applied };
  }

  it("writes one part per file while the decision is still pending", async () => {
    let open = () => {};
    const gateOpens = new Promise<void>((resolve) => {
      open = resolve;
    });
    const { execute, written, applied } = mutationWith(gateOpens);

    const pending = execute({
      planId: "plan_1",
      files: [
        { path: "a.ts", action: "modify", unifiedDiff: "@@ -1,1 +1,2 @@\n-a\n+b\n+c" },
        { path: "to.ts", action: "rename", sourcePath: "from.ts", unifiedDiff: "" },
      ],
    });
    // One microtask, so the emission's synchronous work is done and the gate's await has parked.
    await Promise.resolve();

    expect(written.map((part) => part.path)).toEqual(["a.ts", "to.ts"]);
    expect(written[0]?.hunkIds).toHaveLength(1);
    // The rename is emitted with no hunks rather than skipped, so its file-level decision exists.
    expect(written[1]?.hunkIds).toEqual([]);
    // And nothing has been written to the workspace yet, which is the half that makes the review real.
    expect(applied).toEqual([]);

    open();
    await pending;
    expect(applied).toEqual(["called"]);
  });

  it("stays callable with no writer behind it, for the catalogue route", async () => {
    // `GET /v1/tools` builds a registry with no Run and therefore no writer. A required `writeDiff`
    // would have made that route fabricate one.
    const client = clientWith(
      (async () =>
        new Response(JSON.stringify({ plan_id: "p", applied: [], checkpoint_id: null }), {
          status: 200,
        })) as unknown as typeof fetch,
    );
    const list = buildToolDescriptors({
      workspace: client,
      sessionId: "sess_1",
      mode: "agent",
      gated: recordingGate().gate,
    });
    const mutation = list.find((descriptor) => descriptor.name === MUTATION_TOOL);
    const execute = mutation?.tool?.execute as (args: unknown) => Promise<unknown>;
    const result = (await execute({
      planId: "plan_1",
      files: [{ path: "a.ts", action: "modify", unifiedDiff: "@@ -1,1 +1,1 @@\n-a\n+b" }],
    })) as Record<string, unknown>;
    expect(result.ok).toBe(true);
  });
});
