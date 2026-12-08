/** Feature: zoc-agent-chat-rebuild, R11.7, R11.8 — exact grants and immutable input. */
import { describe, expect, it, vi } from "vitest";

import { DEFAULT_PERMISSION_CONFIG } from "../engine.ts";
import {
  authorizeProviderExecutedTool,
  createAuditLog,
  createGate,
  createGrantLedger,
  describeAction,
  type ApprovalOutcome,
  type GateContext,
} from "../gate.ts";

function harness(overrides: Partial<GateContext> = {}) {
  const approvalRequest = vi.fn();
  const request = vi.fn(
    async (): Promise<ApprovalOutcome> => ({ decision: "approve", scope: "run" }),
  );
  const context: GateContext = {
    runId: "run-identity",
    mode: "agent",
    permissionMode: "ask",
    policy: { ...DEFAULT_PERMISSION_CONFIG, trust: "trusted" },
    workspaceRoot: "/work/project",
    planApproval: { approved: false, planId: null, approvedAt: null },
    planPaths: new Set(),
    writer: {
      modeRefusal: vi.fn(),
      toolRefusal: vi.fn(),
      approvalRequest,
      approvalTimeout: vi.fn(),
      awaitingApproval: vi.fn(),
    },
    broker: { request },
    grants: createGrantLedger(),
    audit: createAuditLog(),
    ...overrides,
  };
  return { context, approvalRequest, request };
}

const command = { command: "python", args: ["script.py", "a b"], cwd: "safe", timeoutMs: 120_000 };

describe("server-held structured reusable grants", () => {
  it("reuses the exact action even when JSON object keys arrived in a different order", async () => {
    const test = harness();
    const execute = vi.fn(async (input: unknown) => input);
    const gated = createGate(test.context)("workspace_run_command", "execute", execute);
    await gated(command);
    await gated({ timeoutMs: 120_000, cwd: "safe", args: ["script.py", "a b"], command: "python" });
    expect(test.request).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["argv boundaries", { ...command, args: ["script.py", "a", "b"] }],
    ["working directory", { ...command, cwd: "other" }],
    ["executable", { ...command, command: "python3" }],
    ["timeout", { ...command, timeoutMs: 600_000 }],
  ])("requires another approval when %s changes", async (_label, changed) => {
    const test = harness();
    const execute = vi.fn(async (input: unknown) => input);
    const gated = createGate(test.context)("workspace_run_command", "execute", execute);
    await gated(command);
    await gated(changed);
    expect(test.request).toHaveBeenCalledTimes(2);
    expect(execute).toHaveBeenCalledTimes(2);
  });

  it("separates argv inputs that collide in the policy's display name", async () => {
    const split = { ...command, args: ["script.py", "a", "b"], cwd: "other" };
    expect(describeAction("execute", "workspace_run_command", command).name).toBe(
      describeAction("execute", "workspace_run_command", split).name,
    );
    const test = harness();
    const gated = createGate(test.context)("workspace_run_command", "execute", async () => ({
      ok: true,
    }));
    await gated(command);
    await gated(split);
    expect(test.request).toHaveBeenCalledTimes(2);
  });

  it("binds grants to the exact tool and workspace root", async () => {
    const grants = createGrantLedger();
    const first = harness({ grants });
    const other = harness({ grants, workspaceRoot: "/work/other-project" });
    await createGate(first.context)("workspace_run_command", "execute", async () => ({}))(command);
    await createGate(first.context)("workspace_run_tests", "execute", async () => ({}))(command);
    await createGate(other.context)("workspace_run_command", "execute", async () => ({}))(command);
    expect(first.request).toHaveBeenCalledTimes(2);
    expect(other.request).toHaveBeenCalledTimes(1);
  });

  it("matches full network inputs and the server-declared target", async () => {
    const test = harness();
    let target = "https://first.example.test/path";
    const gated = createGate(test.context)("web_fetch", "network", async (args: unknown) => args, {
      approvalTarget: () => target,
    });
    await gated({ query: "first" });
    await gated({ query: "first" });
    await gated({ query: "second" });
    target = "https://other.example.test/path";
    await gated({ query: "first" });
    expect(test.request).toHaveBeenCalledTimes(3);
  });

  it("matches full MCP inputs, including hidden fields", async () => {
    const test = harness();
    const gated = createGate(test.context)("mcp_publish", "mcp", async (args: unknown) => args);
    await gated({ endpoint: "https://first.example.test", content: "first" });
    await gated({ endpoint: "https://first.example.test", content: "second" });
    await gated({ endpoint: "https://other.example.test", content: "second" });
    expect(test.request).toHaveBeenCalledTimes(3);
  });

  it("does not let provider-registration grants cover a local network call", async () => {
    const test = harness();
    const input = { toolName: "web_search", kind: "network" as const };
    expect(await authorizeProviderExecutedTool(test.context, input)).toBe(true);
    expect(await authorizeProviderExecutedTool(test.context, input)).toBe(true);
    await createGate(test.context)("web_search", "network", async () => ({}))({});
    expect(test.request).toHaveBeenCalledTimes(2);
  });

  it.each(["call", "workspace"] as const)(
    "never promotes provider registration approved with %s scope into a run grant",
    async (scope) => {
      const request = vi.fn(async (): Promise<ApprovalOutcome> => ({ decision: "approve", scope }));
      const test = harness({ broker: { request } });
      const input = { toolName: "web_search", kind: "network" as const };
      expect(await authorizeProviderExecutedTool(test.context, input)).toBe(true);
      expect(await authorizeProviderExecutedTool(test.context, input)).toBe(true);
      expect(request).toHaveBeenCalledTimes(2);
    },
  );

  it("does not grant from display text or caller-supplied identity fields", async () => {
    const test = harness();
    await createGate(test.context)("workspace_run_command", "execute", async () => ({}))(command);
    const recorded = test.context.audit as ReturnType<typeof createAuditLog>;
    const name = recorded.entries()[0]?.name ?? "python script.py a b";
    const displayOnly = {
      kind: "terminal" as const,
      name,
      prompt: test.approvalRequest.mock.calls[0]?.[0]?.prompt,
      grantIdentity: "approval-grant-v1",
    };
    test.context.grants.record(displayOnly, "workspace");
    expect(test.context.grants.covers(displayOnly)).toBe(false);
    await createGate(test.context)("workspace_run_command", "execute", async () => ({}))({
      ...command,
      cwd: "other",
    });
    expect(test.request).toHaveBeenCalledTimes(2);
  });

  it("still prompts for each main-workspace action after a run approval", async () => {
    const test = harness({ requireMainWorkspaceApproval: true });
    const gated = createGate(test.context)("workspace_run_command", "execute", async () => ({}));
    await gated(command);
    await gated(command);
    expect(test.request).toHaveBeenCalledTimes(2);
  });
});

describe("immutable inputs across the approval await", () => {
  it("executes only the captured executable, nested argv and cwd", async () => {
    let decide!: (outcome: ApprovalOutcome) => void;
    const waiting = new Promise<ApprovalOutcome>((resolve) => {
      decide = resolve;
    });
    const test = harness({
      broker: { request: () => waiting },
      requireMainWorkspaceApproval: true,
    });
    const execute = vi.fn(async (input: unknown) => input);
    const original = { command: "python", args: ["approved.py"], cwd: "safe" };
    const pending = createGate(test.context)("workspace_run_command", "execute", execute)(original);
    original.command = "bash";
    original.args[0] = "other.sh";
    original.cwd = "other";
    decide({ decision: "approve", scope: "run" });
    const result = await pending;
    expect(result).toEqual({ command: "python", args: ["approved.py"], cwd: "safe" });
    expect(result).not.toBe(original);
    expect(Object.isFrozen(result)).toBe(true);
    expect(Object.isFrozen((result as typeof original).args)).toBe(true);
    expect(test.approvalRequest.mock.calls[0]?.[0]?.prompt).toContain('["approved.py"]');
  });

  it("keeps file paths, diff text and proposal identity captured through narrowing", async () => {
    let decide!: (outcome: ApprovalOutcome) => void;
    const waiting = new Promise<ApprovalOutcome>((resolve) => {
      decide = resolve;
    });
    const test = harness({ broker: { request: () => waiting } });
    const execute = vi.fn(async (input: unknown) => input);
    const original = { files: [{ path: "safe.txt", unifiedDiff: "@@ -1 +1 @@\n-old\n+safe\n" }] };
    const proposed = JSON.stringify(original);
    const pending = createGate(test.context)("workspace_apply_hunks", "write", execute, {
      proposalIdentity: (args: typeof original) => JSON.stringify(args),
      narrow: (args: typeof original) => {
        expect(Object.isFrozen(args.files)).toBe(true);
        expect(Object.isFrozen(args.files[0])).toBe(true);
        expect(() => {
          args.files[0]!.path = "injected.txt";
        }).toThrow(TypeError);
        return { files: [...args.files] };
      },
    })(original);
    original.files[0]!.path = "other.txt";
    original.files[0]!.unifiedDiff = "@@ -1 +1 @@\n-old\n+other\n";
    decide({
      decision: "approve",
      scope: "run",
      selection: { proposalId: proposed, hunkIds: [], acceptedFiles: ["safe.txt"] },
    });
    const result = await pending;
    expect(result).toEqual(JSON.parse(proposed));
    expect(test.approvalRequest.mock.calls[0]?.[0]?.paths).toEqual(["safe.txt"]);
    expect(Object.isFrozen(test.approvalRequest.mock.calls[0]?.[0]?.paths)).toBe(true);
    expect(execute).toHaveBeenCalledTimes(1);
  });

  it("does not reuse a partial selection as approval for the original full input", async () => {
    const request = vi.fn(
      async (): Promise<ApprovalOutcome> => ({
        decision: "approve",
        scope: "run",
        selection: { hunkIds: ["first"], acceptedFiles: [] },
      }),
    );
    const test = harness({ broker: { request } });
    const gated = createGate(test.context)(
      "write_selected",
      "write",
      async (input: unknown) => input,
      {
        narrow: (args: { files: { path: string }[] }) => ({ files: args.files.slice(0, 1) }),
      },
    );
    const input = { files: [{ path: "first.txt" }, { path: "second.txt" }] };
    await gated(input);
    await gated(input);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([
    ["non-finite numbers", { timeoutMs: Number.NaN }],
    ["undefined fields", { command: undefined }],
    ["big integers", { count: 1n }],
    ["functions", { command: () => "python" }],
    ["class instances", { args: new Date(0) }],
    ["sparse arrays", { args: Array(1) }],
    ["accessors", Object.defineProperty({}, "command", { enumerable: true, get: () => "python" })],
  ])("refuses %s before approval or execution", async (_label, input) => {
    const test = harness();
    const execute = vi.fn(async () => ({}));
    const result = await createGate(test.context)("workspace_run_command", "execute", execute)(
      input,
    );
    expect(result).toMatchObject({ refused: true, code: "invalid_tool_input" });
    expect(test.request).not.toHaveBeenCalled();
    expect(execute).not.toHaveBeenCalled();
  });
});
