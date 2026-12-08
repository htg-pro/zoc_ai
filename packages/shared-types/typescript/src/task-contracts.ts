/**
 * Shared TypeScript types for Zoc AI.
 *
 * AUTO-GENERATED from Python Pydantic models.
 * DO NOT EDIT MANUALLY - changes will be overwritten.
 *
 * To regenerate: pnpm schema:generate
 * Source: packages/shared-types/python/shared_schema/task_contracts.py
 */

// Type aliases
export type UUID = string;
export type ISODateTime = string;

// ── Interfaces ────────────────────────────────────────────────────────

export interface TaskActionRequest extends TaskContract {
  expectedRevision: number;
  action: "start" | "resume" | "continue" | "pause" | "cancel" | "complete";
  expectedCheckpointHash?: string | null;
  acknowledgedCheckpointHash?: string | null;
}

export interface TaskAttempt extends TaskContract {
  runId: string;
  parentRunId?: string | null;
  phase: "plan" | "research" | "execute" | "continue" | "verify";
  state: "running" | "completed" | "failed" | "cancelled" | "interrupted";
  startedAt: string;
  endedAt?: string | null;
  usage: TaskUsage;
  summary: string;
  verification: "pending" | "passed" | "failed" | "unverified";
  verificationReceipts: TaskVerificationReceipt[];
  verificationReceiptsTruncated?: boolean | null;
  resultEvidence?: TaskResultEvidence | null;
  predecessorRunId?: string | null;
  workspaceOwnerRunId?: string | null;
  workspace?: TaskWorkspaceRef | null;
  checkpoint?: TaskRunCheckpointRef | null;
  reservation?: TaskUsage | null;
  preparation?: "pending" | "ready" | "failed" | null;
}

export interface TaskBoard extends TaskContract {
  schemaVersion: 1;
  workspaceRoot: string;
  sessionId: string;
  revision: number;
  tasks: TaskRecord[];
}

export interface TaskBudget extends TaskContract {
  maxIterations: number;
  maxSteps: number;
  maxTokens: number;
  maxElapsedMs: number;
  commandResources?: TaskCommandResources | null;
}

export interface TaskCheckpointRequest extends TaskContract {
  expectedRevision: number;
  task: TaskRecord;
}

export interface TaskCommandResources extends TaskContract {
  cpuPercent: number;
  memoryMiB: number;
  maxProcesses: number;
}

export interface TaskCompletionEligibility extends TaskContract {
  eligible: boolean;
  code: "eligible" | "review-required" | "checks-failed" | "tests-required" | "read-evidence-required" | "declaration-required";
  reason: string;
}

export interface TaskContinuationEligibility extends TaskContract {
  available: boolean;
  code: "ready" | "task-active" | "not-writable" | "task-closed" | "budget-exhausted" | "checkpoint-unavailable" | "isolation-unavailable" | "effects-uncertain";
  reason: string;
  checkpoint?: TaskRunCheckpointRef | null;
  workspace?: TaskWorkspaceRef | null;
  requiresAcknowledgement: boolean;
}

export type TaskContract = object;

export interface TaskCreateRequest extends TaskContract {
  expectedRevision: number;
  title: string;
  prompt: string;
  workflow: "bugfix" | "refactor" | "docs" | "testing" | "research";
  access: "read" | "write";
  staged?: boolean | null;
  model: TaskModel;
  budget: TaskBudget;
  verificationPrompt: string;
  dueAt?: string | null;
}

export interface TaskEffectRef extends TaskContract {
  toolCallId: string;
  toolName: string;
  partIndex: number;
  inputHash: string;
  receiptHash?: string | null;
  state: "completed" | "failed" | "denied" | "uncertain";
}

export interface TaskModel extends TaskContract {
  provider: string;
  modelId: string;
  baseUrl?: string | null;
}

export interface TaskRecord extends TaskContract {
  id: string;
  sessionId: string;
  title: string;
  prompt: string;
  workflow: "bugfix" | "refactor" | "docs" | "testing" | "research";
  access: "read" | "write";
  staged?: boolean | null;
  model: TaskModel;
  budget: TaskBudget;
  verificationPrompt: string;
  status: "planned" | "scheduled" | "running" | "paused" | "interrupted" | "needs-review" | "completed" | "failed" | "cancelled" | "budget-exhausted";
  revision: number;
  attempts: TaskAttempt[];
  usage: TaskUsage;
  schedule?: TaskSchedule | null;
  checkpoint: string;
  createdAt: string;
  updatedAt: string;
  completion?: TaskCompletionEligibility | null;
  continuation?: TaskContinuationEligibility | null;
}

export interface TaskResultEvidence extends TaskContract {
  declaredComplete: boolean;
  receipts: TaskResultReceipt[];
}

export interface TaskResultReceipt extends TaskContract {
  toolCallId: string;
  toolName: string;
  kind: "read" | "research";
  target: string;
  sourceHash?: string | null;
  passed: boolean;
  truncated: boolean;
}

export interface TaskRunCheckpointRef extends TaskContract {
  runId: string;
  assistantMessageId: string;
  lastSeq: number;
  transcriptRevision: number;
  partsHash: string;
  effects: TaskEffectRef[];
  uncertainEffects: TaskEffectRef[];
}

export interface TaskSchedule extends TaskContract {
  dueAt: string;
  status: "pending" | "missed" | "consumed" | "cancelled";
  reason?: string | null;
  execution: "application-only";
}

export interface TaskUsage extends TaskContract {
  iterations: number;
  steps: number;
  inputTokens: number;
  outputTokens: number;
  elapsedMs: number;
  tokensKnown: boolean;
}

export interface TaskVerificationReceipt extends TaskContract {
  toolCallId: string;
  toolName: string;
  command: string;
  invocationHash?: string | null;
  exitCode?: number | null;
  passed: boolean;
}

export interface TaskWorkspaceRef extends TaskContract {
  ownerRunId: string;
  root: string;
  branch: string;
  base?: string | null;
  device: string;
  inode: string;
  commonGitDir: string;
  headCommit: string;
}
