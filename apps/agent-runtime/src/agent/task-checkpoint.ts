/** Feature: zoc-agent-chat-rebuild, task 21. Bind recovery checkpoints to the original tool receipts. */
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type {
  TaskEffectRef,
  TaskRunCheckpointRef,
  TranscriptSnapshot,
} from "@zoc-studio/shared-types";

const readOnlyTools = new Set([
  "workspace_read",
  "workspace_list",
  "workspace_grep",
  "workspace_search_context",
  "declare_complete",
  "propose_plan",
  "use_skill",
  "spawn_subagent",
]);

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, item]) => [key, canonical(item)]),
    );
  return value ?? null;
}

export function checkpointHash(value: unknown): string {
  return `sha256:${createHash("sha256")
    .update(JSON.stringify(canonical(value)))
    .digest("hex")}`;
}

/** Other turns can advance the transcript revision without changing this run's evidence. */
export function sameTaskCheckpoint(
  current: TaskRunCheckpointRef | null,
  saved: TaskRunCheckpointRef,
): boolean {
  return (
    current !== null &&
    current.runId === saved.runId &&
    current.assistantMessageId === saved.assistantMessageId &&
    current.lastSeq === saved.lastSeq &&
    current.transcriptRevision >= saved.transcriptRevision &&
    current.partsHash === saved.partsHash &&
    isDeepStrictEqual(current.effects, saved.effects) &&
    isDeepStrictEqual(current.uncertainEffects, saved.uncertainEffects)
  );
}

export function taskRunCheckpoint(
  snapshot: TranscriptSnapshot,
  runId: string,
): TaskRunCheckpointRef | null {
  if (snapshot.recovery != null) return null;
  const matches = snapshot.messages.filter((record) => {
    const metadata = record.metadata as Record<string, unknown> | undefined;
    return record.role === "assistant" && metadata?.runId === runId;
  });
  const message = matches[0];
  if (
    matches.length !== 1 ||
    !message ||
    typeof message.id !== "string" ||
    !message.id.length ||
    message.id.length > 256 ||
    !Array.isArray(message.parts)
  )
    return null;
  const metadata = message.metadata as Record<string, unknown> | undefined;
  const seq = metadata?.lastSeq;
  if (
    typeof seq !== "number" ||
    !Number.isSafeInteger(seq) ||
    seq < 1 ||
    message.parts.length > 10001
  )
    return null;
  const effects: TaskEffectRef[] = [];
  for (const [partIndex, value] of message.parts.entries()) {
    if (!value || typeof value !== "object") continue;
    const part = value as Record<string, unknown>;
    const type = typeof part.type === "string" ? part.type : "";
    if (type !== "dynamic-tool" && !type.startsWith("tool-")) continue;
    const toolName = type === "dynamic-tool" ? part.toolName : type.slice(5);
    if (typeof toolName !== "string" || !toolName.length || toolName.length > 128) return null;
    if (readOnlyTools.has(toolName)) continue;
    if (
      typeof part.toolCallId !== "string" ||
      !part.toolCallId.length ||
      part.toolCallId.length > 256
    )
      return null;
    const output = part.output as Record<string, unknown> | undefined;
    const provider = (part.resultProviderMetadata ?? part.providerMetadata) as
      | { zoc?: { code?: string } }
      | undefined;
    const call = (part.callProviderMetadata ?? part.providerMetadata) as
      | { zoc?: { kind?: string } }
      | undefined;
    if (call?.zoc?.kind === "read") continue;
    const abandoned =
      provider?.zoc?.code === "tool_abandoned" ||
      provider?.zoc?.code === "tool_cancelled" ||
      provider?.zoc?.code === "cancelled" ||
      ["run_cancelled", "cancelled", "workspace_unavailable", "workspace_failed"].includes(
        typeof output?.code === "string" ? output.code : "",
      );
    const state =
      part.state === "output-denied"
        ? "denied"
        : part.state === "output-error"
          ? abandoned
            ? "uncertain"
            : "failed"
          : part.state === "output-available" && part.preliminary !== true
            ? abandoned || typeof output?.ok !== "boolean"
              ? "uncertain"
              : output?.ok === false
                ? "failed"
                : "completed"
            : "uncertain";
    effects.push({
      toolCallId: part.toolCallId,
      toolName,
      partIndex,
      inputHash: checkpointHash(part.input),
      receiptHash: state === "uncertain" ? null : checkpointHash(part),
      state,
    });
    if (effects.length > 100) return null;
  }
  return {
    runId,
    assistantMessageId: message.id,
    lastSeq: seq,
    transcriptRevision: snapshot.revision,
    partsHash: checkpointHash(message.parts),
    effects,
    uncertainEffects: effects.filter((effect) => effect.state === "uncertain"),
  };
}
