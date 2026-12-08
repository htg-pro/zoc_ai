/** Feature: zoc-agent-chat-rebuild, R11.7, R15.6, R16.1, task 21. */
import { describe, expect, it, vi } from "vitest";
import { openCommandRun } from "../command-run.ts";
import { RunManager } from "../run-driver.ts";
import { RunStore, SlotManager } from "../run-store.ts";
import type { DurableTranscriptHistory } from "../durable-transcript.ts";
import type { RunCommandResult, WorkspaceClient } from "../../tools/workspace-client.ts";
import { commandBodySchema } from "../../http/command-routes.ts";
import { createAuditLog } from "../../permissions/gate.ts";
import type { ApprovalRegistry } from "../../permissions/approvals.ts";

const request = commandBodySchema.parse({
  sessionId: "s_ext",
  userMessageId: "user_ext",
  idempotencyKey: "invoke-1",
  workspaceRoot: "/repo",
  workspaceGeneration: "launch-1",
  pluginId: "test.plugin",
  command: "python",
  args: ["a script.py", "$(dangerous)", ""],
  cwd: "src",
  policy: {
    trust: "trusted",
    runMode: "all",
    commandAllowlist: ["python"],
    mcpAllowlist: [],
    networkAllowlist: [],
    protectDeletions: true,
    protectDotfiles: true,
    protectExternal: true,
  },
});
function harness(
  output: RunCommandResult = { exitCode: 0, stdout: "done", stderr: "", timedOut: false },
) {
  const events: string[] = [];
  const saves: Parameters<DurableTranscriptHistory["checkpoint"]>[0][] = [];
  const transcripts = {
    admitRun: vi.fn(async () => {
      events.push("admit");
    }),
    checkpoint: vi.fn(async (input: Parameters<DurableTranscriptHistory["checkpoint"]>[0]) => {
      events.push("checkpoint");
      saves.push(input);
    }),
    persist: vi.fn(async () => {
      events.push("persist");
    }),
  } as unknown as DurableTranscriptHistory;
  const workspace = {
    runCommand: vi.fn(async () => {
      events.push("execute");
      return { ok: true as const, value: output };
    }),
  };
  const manager = new RunManager({
    store: new RunStore(),
    slots: new SlotManager(),
    isolate: async () => ({ isolated: true }),
    graceMs: 5,
  });
  const approvalsByRun = new Map<string, ApprovalRegistry>();
  const open = openCommandRun(request, {
    workspace: workspace as unknown as WorkspaceClient,
    transcripts,
    manager,
    approvalsByRun,
    audit: createAuditLog(),
  });
  const admitted = manager.submit({
    runId: "run_ext",
    messageId: "msg_run_ext",
    userMessageId: request.userMessageId,
    sessionId: request.sessionId,
    provider: "extension-command",
    model: "command",
    conversationMode: "agent",
    permissionMode: "ask",
    isolated: true,
    requireIsolation: true,
    open,
  });
  return {
    events,
    saves,
    transcripts,
    workspace,
    manager,
    approvalsByRun,
    driver: admitted.driver,
  };
}
const pending = async (h: ReturnType<typeof harness>) => {
  await vi.waitFor(() => expect(h.approvalsByRun.get("run_ext")?.pending()).toHaveLength(1));
  return h.approvalsByRun.get("run_ext")!;
};
describe("deterministic canonical extension command", () => {
  it("requires call approval despite all mode and saves exact input and consent before effects", async () => {
    const h = harness();
    const approvals = await pending(h);
    expect(h.workspace.runCommand).not.toHaveBeenCalled();
    const approval = approvals.pending()[0]!;
    expect(approval.offeredScopes).toEqual(["call"]);
    approvals.decideTool(approval.requestId, "approve", "workspace");
    await h.driver.settled;
    expect(h.workspace.runCommand).toHaveBeenCalledOnce();
    expect(h.workspace.runCommand).toHaveBeenCalledWith(
      expect.objectContaining({
        command: "python",
        args: ["a script.py", "$(dangerous)", ""],
        cwd: "src",
        runId: "run_ext",
        requireIsolation: true,
        expectedWorkspaceRoot: "/repo",
      }),
    );
    const receipt = h.saves.find((save) => JSON.stringify(save).includes('"decision":"approve"'));
    expect(receipt).toBeDefined();
    expect(JSON.stringify(receipt)).toContain('"decidedScope":"call"');
    expect(h.events.indexOf("execute")).toBeGreaterThan(h.events.indexOf("checkpoint"));
    expect(h.transcripts.admitRun).toHaveBeenCalledWith(
      expect.objectContaining({ workspaceGeneration: "extension-command-v1" }),
      "run_ext",
    );
    expect(h.driver.record.phase).toBe("completed");
  });
  it.each([
    { exitCode: 3, stdout: "", stderr: "test failed", timedOut: false },
    { exitCode: null, stdout: "partial", stderr: "", timedOut: true },
  ])("marks failed native receipts failed rather than completed", async (result) => {
    const h = harness(result);
    const approvals = await pending(h);
    approvals.decideTool(approvals.pending()[0]!.requestId, "approve", "call");
    await h.driver.settled;
    expect(h.driver.record.phase).toBe("failed");
  });
  it("native failure after approval preserves the exact approved consent receipt", async () => {
    const h = harness();
    const approvals = await pending(h);
    vi.mocked(h.workspace.runCommand).mockResolvedValueOnce({
      ok: false,
      code: "workspace_unavailable",
      message: "native bridge disappeared",
      retryable: true,
    } as never);
    approvals.decideTool(approvals.pending()[0]!.requestId, "approve", "call");
    await h.driver.settled;
    const frames = JSON.stringify(h.driver.record.ring.snapshot());
    expect(frames).toContain('"decision":"approve"');
    expect(frames).not.toContain('"decision":"reject"');
    expect(h.driver.record.phase).toBe("failed");
  });
  it("persists rejected approval as a terminal decision in saved history", async () => {
    const h = harness();
    const approvals = await pending(h);
    approvals.decideTool(approvals.pending()[0]!.requestId, "reject", "call");
    await h.driver.settled;
    expect(h.workspace.runCommand).not.toHaveBeenCalled();
    expect(JSON.stringify(h.driver.record.ring.snapshot())).toContain('"decision":"reject"');
    expect(h.driver.record.phase).toBe("failed");
  });
  it("cancel while awaiting approval releases its broker and never runs the command", async () => {
    const h = harness();
    await pending(h);
    h.manager.cancel("run_ext");
    await h.driver.settled;
    expect(h.workspace.runCommand).not.toHaveBeenCalled();
    expect(h.approvalsByRun.size).toBe(0);
    expect(h.driver.record.phase).toBe("cancelled");
  });
  it("a failed checkpoint refuses effects after consent", async () => {
    const h = harness();
    const approvals = await pending(h);
    vi.mocked(h.transcripts.checkpoint).mockRejectedValue(new Error("disk unavailable"));
    approvals.decideTool(approvals.pending()[0]!.requestId, "approve", "call");
    await h.driver.settled;
    expect(h.workspace.runCommand).not.toHaveBeenCalled();
    expect(h.driver.record.phase).toBe("cancelled");
    expect(JSON.stringify(h.driver.record.ring.snapshot())).toContain("transcript_save_failed");
  });
});
