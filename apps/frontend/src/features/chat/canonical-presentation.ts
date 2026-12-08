/** Feature: zoc-agent-chat-rebuild, R7.1, R7.2. */
/** Structured runtime messages presented through the existing chat design system. */
import type { AgentEvents, RunLifecyclePart, UsagePart } from "@zoc-studio/shared-types";
import type { Block } from "@/screens/agent-chat-store";
import { rowsOfMessage } from "./transcript-model";
import type { ZocUIMessage } from "./wire/ui-message";

export function lifecycleOfMessage(message?: ZocUIMessage): RunLifecyclePart | undefined {
  return message?.parts.filter((part) => part.type === "data-zoc-run").at(-1)?.data;
}

export function usageOfMessage(message?: ZocUIMessage): UsagePart | undefined {
  return message?.parts.filter((part) => part.type === "data-zoc-usage").at(-1)?.data;
}

export function doneOfMessage(message?: ZocUIMessage): AgentEvents.DoneEvent | null {
  const lifecycle = lifecycleOfMessage(message);
  if (!lifecycle || !["completed", "failed", "cancelled", "interrupted"].includes(lifecycle.state))
    return null;
  return {
    type: "done",
    seq: lifecycle.seq,
    runId: lifecycle.runId,
    ts: lifecycle.ts,
    ok: lifecycle.state === "completed",
    reason: lifecycle.message ?? lifecycle.code ?? null,
    filesChanged: 0,
  };
}

export function blocksOfRuntimeMessage(
  message: ZocUIMessage,
  decisions: Readonly<Record<string, "approve" | "reject">>,
): Block[] {
  return rowsOfMessage(message).flatMap((row): Block[] => {
    switch (row.kind) {
      case "answer":
        return [{ kind: "assistant", id: row.id, text: row.text, streaming: row.streaming }];
      case "reasoning":
        return [
          {
            kind: "thinking",
            id: row.id,
            text: row.text,
            elapsedMs: row.elapsedMs,
            gist: row.redacted ? "Reasoning hidden by the model" : null,
          },
        ];
      case "tools":
        return [{ kind: "runtime", id: row.id, row }];
      case "permission":
        return [
          {
            kind: "approval",
            id: row.request.requestId,
            ...(row.request.proposalId ? { proposalId: row.request.proposalId } : {}),
            seq: row.request.seq,
            prompt: row.request.prompt,
            operation: null,
            decision: row.request.decision ?? decisions[row.request.requestId] ?? null,
          },
        ];
      case "error":
        return [
          {
            kind: "error",
            id: row.id,
            message: row.error.message ?? row.error.code ?? "The run was interrupted.",
          },
        ];
      case "usage":
        return [];
      case "diff": {
        if (!row.diff.proposalId) return [{ kind: "runtime", id: row.id, row }];
        const diffs = message.parts.flatMap((part) =>
          part.type === "data-zoc-diff" && part.data.proposalId === row.diff.proposalId
            ? [part.data]
            : [],
        );
        return row.diff.seq === diffs[0]?.seq
          ? [{ kind: "runtime", id: row.id, row: { ...row, diffs } }]
          : [];
      }
      default:
        return [{ kind: "runtime", id: row.id, row }];
    }
  });
}
