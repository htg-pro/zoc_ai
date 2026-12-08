/** Feature: zoc-agent-chat-rebuild, task 21, R16.1, R25.1, R25.6. */
import type {
  TaskCompletionEligibility,
  TaskRecord,
  TaskVerificationReceipt,
  TranscriptSnapshot,
} from "@zoc-studio/shared-types";
import { checkpointVerification, needsVerificationHistory } from "./task-verification.ts";
import { hasStageResult } from "./task-stages.ts";

/** A later pass resolves only the test invocation that produced the failure. */
export function unresolvedTest(
  receipts: Iterable<TaskVerificationReceipt>,
): TaskVerificationReceipt | undefined {
  const failures = new Map<string, TaskVerificationReceipt>();
  for (const receipt of receipts) {
    if (receipt.toolName !== "workspace_run_tests") continue;
    if (!receipt.invocationHash) {
      if (!receipt.passed) return receipt;
      continue;
    }
    if (receipt.passed) failures.delete(receipt.invocationHash);
    else failures.set(receipt.invocationHash, receipt);
  }
  return failures.values().next().value;
}

/** One backend-owned rule shared by board views and the explicit review action. */
export function taskCompletionEligibility(
  task: TaskRecord,
  snapshot?: TranscriptSnapshot,
): TaskCompletionEligibility {
  if (task.status !== "needs-review")
    return {
      eligible: false,
      code: "review-required",
      reason: "Only a task awaiting review can be accepted.",
    };
  const latestWriting = [...task.attempts]
    .reverse()
    .find((attempt) => attempt.phase === "execute" || attempt.phase === "continue");
  const latestAttempt = task.attempts.at(-1);
  if (task.access === "write") {
    const segments = task.attempts.filter(
      (attempt) => attempt.phase === "execute" || attempt.phase === "continue",
    );
    const receipts: TaskVerificationReceipt[] = [];
    for (const attempt of segments) {
      const history = needsVerificationHistory(attempt)
        ? snapshot && checkpointVerification(task, attempt, snapshot)
        : attempt.verificationReceipts;
      if (!history)
        return {
          eligible: false,
          code: "checks-failed",
          reason:
            "The task's verification receipts are incomplete. Inspect the original checkpoint before accepting its result.",
        };
      receipts.push(...history);
    }
    const failed = unresolvedTest(receipts);
    if (failed)
      return {
        eligible: false,
        code: "checks-failed",
        reason: failed.invocationHash
          ? `Continue coding and rerun the failed test with the same arguments and working directory: ${failed.command.slice(0, 400)}`
          : "A failed test lacks its full invocation identity. Inspect its transcript and verify the repair in a new task.",
      };
  }
  const currentAttempts =
    task.access === "write"
      ? [
          ...(latestWriting ? [latestWriting] : []),
          ...(latestAttempt?.phase === "verify" ? [latestAttempt] : []),
        ]
      : task.attempts.slice(-1);
  if (
    currentAttempts.some(
      (attempt) =>
        attempt.verification === "failed" ||
        attempt.verificationReceipts
          .filter((receipt) => receipt.toolName === "workspace_run_tests")
          .slice(-1)
          .some((receipt) => !receipt.passed) ||
        attempt.resultEvidence?.receipts.some((receipt) => !receipt.passed),
    )
  )
    return {
      eligible: false,
      code: "checks-failed",
      reason: "A recorded check failed. Review that failure before creating a new task.",
    };
  if (task.access === "write") {
    if (
      latestWriting?.state !== "completed" ||
      latestWriting.verification !== "passed" ||
      latestWriting.verificationReceipts
        .filter((receipt) => receipt.toolName === "workspace_run_tests")
        .at(-1)?.passed !== true
    )
      return {
        eligible: false,
        code: "tests-required",
        reason:
          "The latest writing result requires recorded passing tests after its final changes before acceptance.",
      };
    if (
      task.staged &&
      (latestAttempt?.phase !== "verify" ||
        latestAttempt.predecessorRunId !== latestWriting.runId ||
        !hasStageResult(latestAttempt))
    )
      return {
        eligible: false,
        code: "review-required",
        reason:
          "Accepting this task requires a completed reviewer run that inspected the worktree.",
      };
  } else {
    const latest = task.attempts.at(-1);
    if (
      latest?.state !== "completed" ||
      !latest.resultEvidence?.receipts.some((receipt) => receipt.passed)
    )
      return {
        eligible: false,
        code: "read-evidence-required",
        reason:
          "Read tasks require an actual successful workspace read or cited research receipt in the latest result.",
      };
    if (latest.resultEvidence.declaredComplete !== true || !latest.summary.trim())
      return {
        eligible: false,
        code: "declaration-required",
        reason:
          "The latest read result must explicitly declare completion before you can accept it.",
      };
  }
  return {
    eligible: true,
    code: "eligible",
    reason:
      task.access === "write"
        ? "Recorded tests passed. Review the result before accepting it."
        : "Recorded read or research results support this declared result. Review it before accepting it.",
  };
}
