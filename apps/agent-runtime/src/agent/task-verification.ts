/** Feature: zoc-agent-chat-rebuild, task 21. Verify bounded tasks against recorded check results. */
import type {
  TaskAttempt,
  TaskRecord,
  TaskVerificationReceipt,
  TranscriptSnapshot,
} from "@zoc-studio/shared-types";
import { checkpointHash, sameTaskCheckpoint, taskRunCheckpoint } from "./task-checkpoint.ts";

export function verificationInvocation(name: string, input: Record<string, unknown> | undefined) {
  const command = input?.command;
  const args = input?.args ?? (name === "workspace_run_tests" ? ["test"] : []);
  const cwd = input?.cwd ?? null;
  if (
    typeof command !== "string" ||
    !command.length ||
    !Array.isArray(args) ||
    !args.every((arg) => typeof arg === "string") ||
    input?.args === null ||
    (cwd !== null && typeof cwd !== "string")
  )
    return { command: "Invalid verification input", invocationHash: null };
  return {
    command: [command, ...args].join(" ").slice(0, 2000),
    invocationHash: checkpointHash([name, command, args, cwd]),
  };
}

export function needsVerificationHistory(attempt: TaskAttempt): boolean {
  return (
    (attempt.phase === "execute" || attempt.phase === "continue") &&
    ((attempt.state === "interrupted" && attempt.preparation !== "failed") ||
      attempt.verificationReceiptsTruncated === true ||
      (attempt.verificationReceiptsTruncated == null &&
        attempt.verificationReceipts.length >= 100) ||
      attempt.verificationReceipts.some(
        (r) => r.toolName === "workspace_run_tests" && !r.passed && !r.invocationHash,
      ))
  );
}

/** Reconcile against the immutable source reference saved when another segment was admitted. */
export function checkpointVerification(
  task: TaskRecord,
  attempt: TaskAttempt,
  snapshot: TranscriptSnapshot,
): TaskVerificationReceipt[] | null {
  const owner =
    attempt.workspaceOwnerRunId ?? task.attempts.find((a) => a.phase === "execute")?.runId;
  const source = task.attempts.find(
    (a) =>
      a.checkpoint?.runId === attempt.runId &&
      a.workspace?.ownerRunId === owner &&
      a.workspaceOwnerRunId === owner,
  );
  const ref = source?.checkpoint;
  if (!ref || !source.workspace || !owner) return null;
  if (
    attempt.workspace &&
    (["ownerRunId", "root", "branch", "commonGitDir", "device", "inode"] as const).some(
      (key) => attempt.workspace![key] !== source.workspace![key],
    )
  )
    return null;
  if (!sameTaskCheckpoint(taskRunCheckpoint(snapshot, attempt.runId), ref)) return null;
  const message = snapshot.messages.find((row) => row.id === ref.assistantMessageId);
  if (!Array.isArray(message?.parts)) return null;
  const tests = new Map<string, TaskVerificationReceipt>();
  for (const [partIndex, raw] of message.parts.entries()) {
    const part = raw as Record<string, unknown> | null;
    if (
      part?.type !== "tool-workspace_run_tests" &&
      !(part?.type === "dynamic-tool" && part.toolName === "workspace_run_tests")
    )
      continue;
    const effect = ref.effects.find((entry) => entry.partIndex === partIndex);
    if (!effect || effect.toolName !== "workspace_run_tests" || tests.has(effect.toolCallId))
      return null;
    const input = part.input as Record<string, unknown> | undefined;
    // Old test descriptors always ran at the worktree root. A discarded cwd cannot be attested.
    if (attempt.verificationReceiptsTruncated == null && input?.cwd != null) return null;
    const invocation = verificationInvocation(effect.toolName, input);
    const output = part.output as Record<string, unknown> | undefined;
    const result = (output?.value ?? output) as Record<string, unknown> | undefined;
    const exitCode =
      typeof result?.exitCode === "number" && Number.isInteger(result.exitCode)
        ? result.exitCode
        : null;
    tests.set(effect.toolCallId, {
      ...invocation,
      toolName: effect.toolName,
      toolCallId: effect.toolCallId,
      exitCode,
      passed:
        effect.state === "completed" &&
        invocation.invocationHash !== null &&
        output?.ok === true &&
        exitCode === 0 &&
        result?.timedOut !== true,
    });
  }
  const recorded = attempt.verificationReceipts.filter((r) => r.toolName === "workspace_run_tests");
  if (
    recorded.some((r) => {
      const actual = tests.get(r.toolCallId);
      return (
        !actual ||
        actual.passed !== r.passed ||
        actual.exitCode !== r.exitCode ||
        (r.invocationHash != null && r.invocationHash !== actual.invocationHash)
      );
    })
  )
    return null;
  if (
    recorded.length === tests.size &&
    new Set(recorded.map((r) => r.toolCallId)).size === tests.size
  )
    return recorded.map((r) => tests.get(r.toolCallId)!);
  // Parts preserve call order, not settlement order for concurrent tools. All observed
  // failures need a fresh post-checkpoint pass if their settlement order is unknown.
  return Array.from(tests.values()).sort((a, b) => Number(b.passed) - Number(a.passed));
}
