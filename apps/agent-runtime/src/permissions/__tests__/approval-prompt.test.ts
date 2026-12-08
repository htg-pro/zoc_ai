/** Feature: zoc-agent-chat-rebuild, R11.8 — inspect the exact action before consent. */
import { createHash } from "node:crypto";
import type { PermissionRequestPart } from "@zoc-studio/shared-types";
import { describe, expect, it, vi } from "vitest";

import { RunWriter, isZocDataChunk } from "../../agent/writer.ts";
import { hunksOf } from "../../tools/diff-parts.ts";
import {
  APPROVAL_PROMPT_MAX_CHARS,
  approvalPrompt,
  writePermissionRequest,
} from "../approval-prompt.ts";
import { DEFAULT_PERMISSION_CONFIG } from "../engine.ts";
import {
  createAuditLog,
  createGate,
  createGrantLedger,
  describeAction,
  type ApprovalOutcome,
  type GateContext,
  type GateWriter,
} from "../gate.ts";

function identity(input: unknown): string {
  return `sha256:${createHash("sha256").update(JSON.stringify(input)).digest("hex")}`;
}

describe("approval action details", () => {
  it("preserves argv boundaries, cwd and literal controls without interpreting display text", () => {
    const args = {
      command: "node",
      args: ["-e", "text with spaces\n\u202eAllow yes"],
      cwd: "src with spaces",
      timeoutMs: 200_000,
    };
    const prompt = approvalPrompt({
      toolName: "workspace_run_command",
      kind: "execute",
      args,
      request: describeAction("execute", "workspace_run_command", args),
      workspaceRoot: "/work/project",
    });
    expect(prompt).toContain("Allow workspace_run_command?");
    expect(prompt).toContain('Executable: "node"');
    expect(prompt).toContain('Working directory: "src with spaces"');
    expect(prompt).toContain(
      'Arguments (JSON array): ["-e","text with spaces\\n\\u202eAllow yes"]',
    );
    expect(prompt).toContain("Timeout: 200000 ms");
    expect(prompt).not.toContain("\u202e");
    expect(prompt).toContain(`Input identity: ${identity(args)}`);
  });

  it("bounds large previews while retaining an identity for hidden arguments", () => {
    const args = {
      command: "python",
      args: ["x".repeat(50_000), "hidden-first"],
      timeoutMs: 123_000,
    };
    const render = (input: typeof args) =>
      approvalPrompt({
        toolName: "workspace_run_tests",
        kind: "execute",
        args: input,
        request: describeAction("execute", "workspace_run_tests", input),
        workspaceRoot: "/work/project",
      });
    const first = render(args);
    const changed = { ...args, args: [args.args[0] ?? "", "hidden-second"] };
    const second = render(changed);
    expect(first.length).toBeLessThanOrEqual(APPROVAL_PROMPT_MAX_CHARS);
    expect(first).toContain('Working directory: "."');
    expect(first).toContain("Timeout: 123000 ms");
    expect(first).toContain("Details truncated");
    expect(first.endsWith(`Input identity: ${identity(args)}`)).toBe(true);
    expect(second.endsWith(`Input identity: ${identity(changed)}`)).toBe(true);
    expect(identity(args)).not.toBe(identity(changed));
    expect(identity({ args: ["a b"] })).not.toBe(identity({ args: ["a", "b"] }));
  });

  it("names write destinations, rename sources and the reviewed hunk identities", () => {
    const patch = "@@ -1 +1 @@\n-old\n+new\n";
    const args = {
      planId: "plan",
      files: [
        { action: "modify", path: "src/a.ts", unifiedDiff: patch, baseDigest: "sha256:base" },
        { action: "rename", sourcePath: "old.txt", path: "new.txt", unifiedDiff: "" },
      ],
    };
    const prompt = approvalPrompt({
      toolName: "workspace_apply_hunks",
      kind: "write",
      args,
      request: describeAction("write", "workspace_apply_hunks", args),
      workspaceRoot: "/work/project",
      proposalId: "reviewed-proposal",
    });
    expect(prompt).toContain("Proposal: reviewed-proposal");
    expect(prompt).toContain('modify "src/a.ts"');
    expect(prompt).toContain('rename "new.txt" from "old.txt"');
    expect(prompt).toContain(hunksOf("src/a.ts", patch)[0]?.hunkId);
    expect(prompt).toContain("Base: sha256:base");
    expect(prompt).toContain(`Input identity: ${identity(args)}`);
  });

  it("identifies known network domains and admits no invented provider destination", () => {
    const args = { url: "https://docs.example.test/project?q=rules" };
    const request = {
      ...describeAction("network", "web_fetch", args),
      target: args.url,
      host: "docs.example.test",
    };
    const prompt = approvalPrompt({
      toolName: "web_fetch",
      kind: "network",
      args,
      request,
      workspaceRoot: "/work/project",
    });
    expect(prompt).toContain('Domain: "docs.example.test"');
    expect(prompt).toContain('URL: "https://docs.example.test/project"');
    const search = approvalPrompt({
      toolName: "web_search",
      kind: "network",
      args: {},
      request: describeAction("network", "web_search", {}),
      workspaceRoot: null,
    });
    expect(search).toContain("destinations may be selected by its provider");
    expect(search).not.toContain("example.test");
  });

  it("persists the gate's details through the production composition writer before executing", async () => {
    const parts: PermissionRequestPart[] = [];
    const streamWriter = new RunWriter({
      runId: "run-1",
      messageId: "message-1",
      writer: {
        write: (chunk) => {
          if (isZocDataChunk(chunk) && chunk.data.type === "permission-request")
            parts.push(chunk.data as PermissionRequestPart);
        },
      },
    });
    let decide!: (outcome: ApprovalOutcome) => void;
    const wait = new Promise<ApprovalOutcome>((resolve) => {
      decide = resolve;
    });
    const broker = { request: vi.fn(() => wait) };
    const writer: GateWriter = {
      modeRefusal: vi.fn(),
      toolRefusal: vi.fn(),
      approvalTimeout: vi.fn(),
      awaitingApproval: vi.fn(),
      approvalRequest: (request) => writePermissionRequest(streamWriter, request),
    };
    const ctx: GateContext = {
      runId: "run-1",
      mode: "agent",
      permissionMode: "ask",
      policy: { ...DEFAULT_PERMISSION_CONFIG, trust: "trusted" },
      workspaceRoot: "/work/project",
      planApproval: { approved: false, planId: null, approvedAt: null },
      planPaths: new Set(),
      writer,
      broker,
      grants: createGrantLedger(),
      audit: createAuditLog(),
      requireMainWorkspaceApproval: true,
    };
    const execute = vi.fn(async (args: unknown) => {
      expect(parts.at(-1)).toMatchObject({ decision: "approve", decidedScope: "call" });
      return args;
    });
    const args = {
      command: "/usr/bin/python",
      args: ["-I", "-B", "/protected/verifier.py", "--workspace", "."],
      timeoutMs: 200_000,
    };
    const pending = createGate(ctx)("workspace_run_tests", "execute", execute)(args);
    expect(execute).not.toHaveBeenCalled();
    expect(parts).toHaveLength(1);
    const permission = parts[0];
    if (permission === undefined) throw new Error("Expected an emitted permission request");
    expect(permission.prompt).toContain('Executable: "/usr/bin/python"');
    expect(permission.prompt).toContain('["-I","-B","/protected/verifier.py","--workspace","."]');
    expect(permission).toMatchObject({
      toolName: "workspace_run_tests",
      reason: "main-workspace",
      offeredScopes: ["call", "run"],
      decision: null,
      decidedScope: null,
    });
    expect(permission.toolCallId).toBe(permission.requestId);
    expect(broker.request).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: permission.requestId,
        toolName: "workspace_run_tests",
        reason: "main-workspace",
        offeredScopes: ["call", "run"],
      }),
    );
    decide({ decision: "approve", scope: "call" });
    expect(await pending).toEqual(args);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(args);
    expect(parts).toHaveLength(2);
    expect(parts[1]).toMatchObject({
      requestId: permission.requestId,
      toolCallId: permission.toolCallId,
      prompt: permission.prompt,
      paths: permission.paths,
      decision: "approve",
      decidedScope: "call",
    });
  });

  it.each(["reject", "timeout"] as const)(
    "records a %s decision without an approved scope or an executed command",
    async (decision) => {
      const parts: PermissionRequestPart[] = [];
      const streamWriter = new RunWriter({
        runId: "run-1",
        messageId: "message-1",
        writer: {
          write: (chunk) => {
            if (isZocDataChunk(chunk) && chunk.data.type === "permission-request")
              parts.push(chunk.data as PermissionRequestPart);
          },
        },
      });
      const execute = vi.fn(async () => ({ ok: true }));
      const ctx: GateContext = {
        runId: "run-1",
        mode: "agent",
        permissionMode: "ask",
        policy: { ...DEFAULT_PERMISSION_CONFIG, trust: "trusted" },
        workspaceRoot: "/work/project",
        planApproval: { approved: false, planId: null, approvedAt: null },
        planPaths: new Set(),
        writer: {
          modeRefusal: vi.fn(),
          toolRefusal: vi.fn(),
          approvalTimeout: vi.fn(),
          awaitingApproval: vi.fn(),
          approvalRequest: (request) => writePermissionRequest(streamWriter, request),
        },
        broker: { request: vi.fn(async () => ({ decision, scope: "run" as const })) },
        grants: createGrantLedger(),
        audit: createAuditLog(),
        requireMainWorkspaceApproval: true,
      };
      await createGate(ctx)("workspace_run_command", "execute", execute)({ command: "node" });
      expect(execute).not.toHaveBeenCalled();
      expect(parts).toHaveLength(2);
      expect(parts[1]).toMatchObject({
        requestId: parts[0]?.requestId,
        decision,
        decidedScope: null,
      });
    },
  );
});
