/** Feature: zoc-agent-chat-rebuild, R6.5, R11.7, R15.6, R16.1, task 21. durable deterministic extension command Runs. */
import { createUIMessageStream } from "ai";
import type { CommandRequest } from "../http/command-routes.ts";
import { createApprovalRegistry, type ApprovalRegistry } from "../permissions/approvals.ts";
import type { GateWriter } from "../permissions/gate.ts";
import { writePermissionRequest } from "../permissions/approval-prompt.ts";
import { createAuditLog, createGate, createGrantLedger } from "../permissions/gate.ts";
import type { WorkspaceClient } from "../tools/workspace-client.ts";
import type { ZocUIMessage } from "./build-agent.ts";
import type { DurableTranscriptHistory } from "./durable-transcript.ts";
import type { OpenRunStream, RunManager } from "./run-driver.ts";
import { createRunWriter } from "./writer.ts";

export function openCommandRun(
  request: CommandRequest,
  deps: {
    workspace: WorkspaceClient;
    transcripts: DurableTranscriptHistory;
    manager: RunManager;
    approvalsByRun: Map<string, ApprovalRegistry>;
    audit: ReturnType<typeof createAuditLog>;
  },
): OpenRunStream {
  return async (binding) => {
    binding.signal.throwIfAborted();
    if (binding.isolated !== true)
      throw new Error("An extension command requires its own isolated worktree.");
    // Stable across launches: the same invocation must never repeat after a restart.
    await deps.transcripts.admitRun(
      { ...request, workspaceGeneration: "extension-command-v1" },
      binding.runId,
    );
    const user: ZocUIMessage = {
      id: request.userMessageId,
      role: "user",
      parts: [
        {
          type: "text",
          text: `Extension ${request.pluginId} requested ${JSON.stringify([request.command, ...request.args])}${request.cwd ? ` in ${request.cwd}` : ""}.`,
        },
      ],
    };
    const persist = (messages: readonly ZocUIMessage[], aborted: boolean) => ({
      sessionId: request.sessionId,
      runId: binding.runId,
      messages: [user, ...messages],
      aborted,
    });
    await deps.transcripts.checkpoint(persist([], false));
    binding.persistOnCheckpoint?.((messages, aborted) =>
      deps.transcripts.checkpoint(persist(messages, aborted)),
    );
    binding.persistOnSettled?.((messages, aborted) =>
      deps.transcripts.persist(persist(messages, aborted)),
    );
    return createUIMessageStream<ZocUIMessage>({
      generateId: () => binding.messageId,
      onError: (error) =>
        error instanceof Error ? error.message : "The extension command failed.",
      execute: async ({ writer }) => {
        const runWriter = createRunWriter({
          runId: binding.runId,
          messageId: binding.messageId,
          writer,
        });
        const approvals = createApprovalRegistry({ runId: binding.runId });
        const release = () => approvals.releaseRun(binding.runId);
        deps.approvalsByRun.set(binding.runId, approvals);
        binding.signal.addEventListener("abort", release, { once: true });
        let permission: Parameters<GateWriter["approvalRequest"]>[0] | undefined;
        let consentApproved = false;
        const gate = createGate({
          runId: binding.runId,
          mode: "agent",
          permissionMode: "ask",
          policy: request.policy,
          workspaceRoot: request.workspaceRoot,
          offline: true,
          planApproval: { approved: false, planId: null, approvedAt: null },
          planPaths: new Set(),
          grants: createGrantLedger(),
          audit: deps.audit,
          broker: approvals,
          writer: {
            modeRefusal: (_tool, code, message) => {
              runWriter.error({ code, message, retryable: false });
            },
            toolRefusal: (_tool, message) => {
              runWriter.error({ code: "permission_denied", message, retryable: false });
            },
            providerToolRefusal: (_tool, message) => {
              runWriter.error({ code: "permission_denied", message, retryable: false });
            },
            approvalRequest: (prompt) => {
              permission = prompt;
              writePermissionRequest(runWriter, prompt);
              runWriter.lifecycle({ state: "awaiting-approval" });
            },
            approvalTimeout: () => {
              runWriter.error({
                code: "permission_timeout",
                message: "The command approval expired.",
                retryable: false,
              });
            },
            awaitingApproval: () => {
              runWriter.lifecycle({ state: "awaiting-approval" });
            },
          },
        });
        const toolCallId = `${binding.runId}:command`;
        try {
          binding.signal.throwIfAborted();
          writer.write({
            type: "start",
            messageId: binding.messageId,
            messageMetadata: {
              runId: binding.runId,
              userMessageId: request.userMessageId,
              provider: "extension-command",
              model: "command",
              conversationMode: "agent",
              startedAt: new Date().toISOString(),
              finishedAt: null,
              inputTokens: 0,
              outputTokens: 0,
              estimatedCostCents: null,
              tokensPerSecond: null,
              messagesInContext: 0,
              sessionMessageCount: 0,
              messagesOutOfWindow: 0,
              summaryActive: false,
              rulesSources: [],
            },
          });
          runWriter.lifecycle({
            state: "running",
            provider: "extension-command",
            model: "command",
          });
          const input = {
            command: request.command,
            args: request.args,
            ...(request.cwd ? { cwd: request.cwd } : {}),
            timeoutMs: request.timeoutMs,
            pluginId: request.pluginId,
          };
          writer.write({
            type: "tool-input-available",
            toolCallId,
            toolName: "workspace_run_command",
            input,
          });
          const checkpointDriver = deps.manager.driver(binding.runId);
          if (checkpointDriver === null) throw new Error("The command lost its runtime owner.");
          await checkpointDriver.checkpointNow();
          const execute = gate(
            "workspace_run_command",
            "execute",
            async (approved: typeof input) => {
              binding.signal.throwIfAborted();
              // A committed approval receipt must precede process effects.
              if (permission === undefined)
                throw new Error("The exact command approval receipt is unavailable.");
              consentApproved = true;
              runWriter.permission({
                ...permission,
                paths: [...permission.paths],
                offeredScopes: [...permission.offeredScopes],
                toolCallId,
                decision: "approve",
                decidedScope: "call",
              });
              runWriter.lifecycle({
                state: "running",
                provider: "extension-command",
                model: "command",
              });
              if (deps.manager.driver(binding.runId) !== checkpointDriver)
                throw new Error("The command lost its runtime owner.");
              await checkpointDriver.checkpointNow();
              binding.signal.throwIfAborted();
              return deps.workspace.runCommand({
                ...approved,
                runId: binding.runId,
                requireIsolation: true,
                expectedWorkspaceRoot: request.workspaceRoot,
                signal: binding.signal,
              });
            },
            { requireHumanApproval: true },
          );
          const outcome = await execute(input);
          if (permission !== undefined && !consentApproved && !outcome.ok)
            runWriter.permission({
              ...permission,
              paths: [...permission.paths],
              offeredScopes: [...permission.offeredScopes],
              toolCallId,
              decision: outcome.code === "permission_timeout" ? "timeout" : "reject",
              decidedScope: "call",
            });
          binding.signal.throwIfAborted();
          writer.write({ type: "tool-output-available", toolCallId, output: outcome });
          const failed = !outcome.ok || outcome.value.timedOut || outcome.value.exitCode !== 0;
          if (!outcome.ok)
            runWriter.error({
              code: outcome.code,
              message: outcome.message,
              retryable: outcome.retryable,
            });
          else if (failed)
            runWriter.error({
              code: outcome.value.timedOut ? "command_timeout" : "command_failed",
              message: outcome.value.timedOut
                ? "The command exceeded its execution timeout."
                : `The command exited with status ${String(outcome.value.exitCode)}.`,
              retryable: false,
            });
          runWriter.lifecycle({ state: failed ? "failed" : "completed" });
          writer.write({ type: "finish", finishReason: failed ? "error" : "stop" });
        } finally {
          release();
          binding.signal.removeEventListener("abort", release);
          if (deps.approvalsByRun.get(binding.runId) === approvals)
            deps.approvalsByRun.delete(binding.runId);
        }
      },
    });
  };
}
