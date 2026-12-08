/** Feature: zoc-agent-chat-rebuild, R15.6, R16.3, task 21. Socket-free recovery through the real SDK loop and run driver. */
import { describe, expect, it, vi } from "vitest";
import { tool } from "ai";
import { MockLanguageModelV3, simulateReadableStream } from "ai/test";
import { z } from "zod";

import { streamRun, type RunContext, type ZocUIMessage } from "../build-agent.ts";
import { RunDriver } from "../run-driver.ts";
import { RunRecord } from "../run-store.ts";
import { COMPLETION_TOOL, type ToolDescriptor } from "../../tools/registry.ts";
import { writePermissionRequest } from "../../permissions/approval-prompt.ts";
import { createAuditLog, createGate, createGrantLedger } from "../../permissions/gate.ts";
import { DEFAULT_PERMISSION_CONFIG } from "../../permissions/engine.ts";

type StreamPart =
  Awaited<ReturnType<MockLanguageModelV3["doStream"]>>["stream"] extends ReadableStream<infer Part>
    ? Part
    : never;

function step(name: string, callId: string, input: Record<string, unknown>): StreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: `text:${callId}` },
    { type: "text-delta", id: `text:${callId}`, delta: "Saving this step." },
    { type: "text-end", id: `text:${callId}` },
    { type: "tool-call", toolCallId: callId, toolName: name, input: JSON.stringify(input) },
    {
      type: "finish",
      finishReason: { unified: "tool-calls", raw: undefined },
      usage: {
        inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
        outputTokens: { total: 3, text: 3, reasoning: 0 },
      },
    },
  ];
}

function receipt(messages: readonly ZocUIMessage[]): boolean {
  return messages.some((message) =>
    message.parts.some(
      (part) =>
        part.type === "tool-workspace_write" &&
        part.toolCallId === "effect" &&
        part.state === "output-available",
    ),
  );
}

function fixture(
  checkpoint: (messages: readonly ZocUIMessage[]) => Promise<void>,
  requiresApproval = false,
) {
  const effects = vi.fn(async () =>
    requiresApproval
      ? { ok: true, exitCode: 0, stdout: "Saved command result", stderr: "", timedOut: false }
      : { ok: true, path: "result.txt" },
  );
  const descriptors: ToolDescriptor[] = [
    {
      name: "workspace_write",
      kind: "write",
      description: "",
      tool: tool({ inputSchema: z.object({ path: z.string() }), execute: effects }),
    },
    {
      name: COMPLETION_TOOL,
      kind: "read",
      description: "",
      tool: tool({ inputSchema: z.object({ summary: z.string() }) }),
    },
  ];
  let calls = 0;
  const model = new MockLanguageModelV3({
    doStream: async () => {
      calls += 1;
      return {
        stream: simulateReadableStream({
          chunks:
            calls === 1
              ? requiresApproval
                ? step("workspace_run_command", "effect", { command: "fixture" })
                : step("workspace_write", "effect", { path: "result.txt" })
              : step(COMPLETION_TOOL, "complete", { summary: "done" }),
          initialDelayInMs: null,
          chunkDelayInMs: null,
        }),
      };
    },
  });
  const saved: ZocUIMessage[][] = [];
  const checkpoints = vi.fn(async (messages: readonly ZocUIMessage[]) => {
    await checkpoint(messages);
    saved.push(structuredClone([...messages]));
  });
  const finished = vi.fn(async (messages: readonly ZocUIMessage[]) => {
    saved.push(structuredClone([...messages]));
  });
  const driver = new RunDriver({
    record: new RunRecord({
      runId: "recovery",
      sessionId: "s1",
      provider: "openai",
      model: "mock",
      conversationMode: "agent",
      permissionMode: "auto",
    }),
    messageId: "assistant",
    graceMs: 1,
    open: (binding) => {
      binding.persistOnCheckpoint?.(checkpoints);
      binding.persistOnSettled?.(finished);
      const context: RunContext = {
        runId: binding.runId,
        sessionId: binding.sessionId,
        messageId: binding.messageId,
        provider: "openai",
        model: "mock",
        languageModel: model,
        conversationMode: "agent",
        permissionMode: "auto",
        signal: binding.signal,
        instructions: { instructions: "BASE", appliedSources: [], skipped: [] },
        request: {
          instructions: "BASE",
          pin: null,
          mentions: [],
          toolSchemas: [],
          messages: [{ id: "u1", role: "user", text: "write" }],
          contextLimit: 100_000,
          sessionMessageCount: 1,
        },
        bind: (writer) => {
          if (!requiresApproval) return { descriptors };
          const gated = createGate({
            runId: binding.runId,
            mode: "agent",
            permissionMode: "ask",
            policy: { ...DEFAULT_PERMISSION_CONFIG, trust: "trusted" },
            workspaceRoot: "/fixture",
            planApproval: { approved: false, planId: null, approvedAt: null },
            planPaths: new Set(),
            writer: {
              modeRefusal: vi.fn(),
              toolRefusal: vi.fn(),
              approvalTimeout: vi.fn(),
              awaitingApproval: vi.fn(),
              approvalRequest: (request) => writePermissionRequest(writer, request),
            },
            broker: { request: async () => ({ decision: "approve", scope: "call" }) },
            grants: createGrantLedger(),
            audit: createAuditLog(),
            requireMainWorkspaceApproval: true,
          });
          return {
            descriptors: [
              {
                name: "workspace_run_command",
                kind: "execute",
                description: "",
                tool: tool({
                  inputSchema: z.object({ command: z.string() }),
                  execute: gated("workspace_run_command", "execute", async () => {
                    await driver.checkpointNow();
                    return effects();
                  }),
                }),
              },
              descriptors[1]!,
            ],
          };
        },
        checkpoint: () => driver.checkpointNow(),
      };
      return streamRun(context);
    },
  });
  return { driver, effects, checkpoints, finished, saved, calls: () => calls };
}

describe("durable model step boundaries", () => {
  it("saves resolved command approval before execution and its output before another model step", async () => {
    let resolveSave!: () => void;
    const save = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const commandReceipt = (messages: readonly ZocUIMessage[]) =>
      messages.some((message) =>
        message.parts.some(
          (part) =>
            part.type === "tool-workspace_run_command" && part.state === "output-available",
        ),
      );
    const approved = (messages: readonly ZocUIMessage[]) =>
      messages.some((message) =>
        message.parts.some(
          (part) =>
            part.type === "data-zoc-permission" &&
            part.data.decision === "approve" &&
            part.data.decidedScope === "call",
        ),
      );
    const f = fixture(async (messages) => {
      if (commandReceipt(messages)) await save;
    }, true);
    const running = f.driver.start();
    await vi.waitFor(() =>
      expect(f.checkpoints.mock.calls.some(([messages]) => commandReceipt(messages))).toBe(true),
    );
    expect(f.effects).toHaveBeenCalledOnce();
    expect(f.calls()).toBe(1);
    expect(f.saved.some(approved)).toBe(true);
    expect(f.saved.some(commandReceipt)).toBe(false);
    resolveSave();
    await running;
    await f.driver.persistenceSettled();
    const savedStep = f.saved.find(commandReceipt)!;
    expect(approved(savedStep)).toBe(true);
    expect(savedStep[0]?.parts).toContainEqual(
      expect.objectContaining({
        type: "tool-workspace_run_command",
        toolCallId: "effect",
        state: "output-available",
        output: {
          ok: true,
          exitCode: 0,
          stdout: "Saved command result",
          stderr: "",
          timedOut: false,
        },
      }),
    );
    expect(savedStep[0]?.metadata?.lastSeq).toBeGreaterThan(0);
    expect(f.calls()).toBe(2);
    expect(f.effects).toHaveBeenCalledOnce();
  });

  it("saves completed effects and partial text before dispatching the next model step", async () => {
    let resolveSave!: () => void;
    const save = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const f = fixture(async (messages) => {
      if (receipt(messages)) await save;
    });
    const running = f.driver.start();
    await vi.waitFor(() =>
      expect(f.checkpoints.mock.calls.some(([messages]) => receipt(messages))).toBe(true),
    );
    expect(f.effects).toHaveBeenCalledOnce();
    expect(f.calls()).toBe(1);
    expect(f.saved.some(receipt)).toBe(false);
    resolveSave();
    await running;
    await f.driver.persistenceSettled();
    expect(f.calls()).toBe(2);
    expect(f.effects).toHaveBeenCalledOnce();
    expect(f.saved.some(receipt)).toBe(true);
    const savedStep = f.saved.find(receipt)![0]!;
    expect(savedStep.parts).toContainEqual(
      expect.objectContaining({ type: "text", text: "Saving this step." }),
    );
    expect(savedStep.metadata?.lastSeq).toBeGreaterThan(0);
    expect(await f.driver.settled).toBe("completed");
  });

  it("stops further dispatch when saving a completed effect fails and retains its final receipt", async () => {
    const error = new Error("receipt save failed");
    const f = fixture(async (messages) => {
      if (receipt(messages)) throw error;
    });
    await f.driver.start();
    expect(f.calls()).toBe(1);
    expect(f.effects).toHaveBeenCalledOnce();
    expect(await f.driver.settled).toBe("cancelled");
    await expect(f.driver.persistenceSettled()).rejects.toBe(error);
    expect(f.finished).toHaveBeenCalledOnce();
    expect(f.saved.some(receipt)).toBe(true);
  });

  it("does not dispatch a provider after cancellation while saving the initial checkpoint", async () => {
    let resolveSave!: () => void;
    const save = new Promise<void>((resolve) => {
      resolveSave = resolve;
    });
    const f = fixture(async () => save);
    const running = f.driver.start();
    await vi.waitFor(() => expect(f.checkpoints).toHaveBeenCalledOnce());
    f.driver.cancel();
    resolveSave();
    await running;
    expect(f.calls()).toBe(0);
    expect(f.effects).not.toHaveBeenCalled();
    expect(await f.driver.settled).toBe("cancelled");
    await f.driver.persistenceSettled();
  });
});
