/**
 * Shared TypeScript types for Zoc AI.
 *
 * AUTO-GENERATED from Python Pydantic models.
 * DO NOT EDIT MANUALLY - changes will be overwritten.
 *
 * To regenerate: pnpm schema:generate
 * Source: packages/shared-types/python/shared_schema/runtime_contracts.py
 */

// Type aliases
export type UUID = string;
export type ISODateTime = string;

// ── Enums ─────────────────────────────────────────────────────────────

export type RuntimeContextKind =
  | "file"
  | "selection"
  | "attachment"
  | "rule"
  | "skill"
  | "summary"
  | "knowledge"
  | "diagnostics"
  | "terminal";

export type RuntimeReasoningEffort =
  | "low"
  | "medium"
  | "high"
  | "xhigh";

export type RuntimeSteeringStatus =
  | "queued"
  | "applied";

// ── Interfaces ────────────────────────────────────────────────────────

export interface CanonicalRuntimeDescriptor extends RuntimeContract {
  version: 1;
  state: "ready" | "unavailable";
  generation: number;
  workspaceRoot: string;
  baseUrl?: string | null;
  token?: string | null;
}

export interface RuntimeActiveRun extends RuntimeContract {
  runId: string;
  sessionId: string;
  messageId: string;
  streamUrl: string;
  state: string;
  lastSeq: number;
  snapshot?: Record<string, unknown> | null;
}

export interface RuntimeActiveRuns extends RuntimeContract {
  schemaVersion: 1;
  workspaceRoot: string;
  sessionId: string;
  runs: RuntimeActiveRun[];
}

export interface RuntimeAdmission extends RuntimeContract {
  runId: string;
  streamUrl: string;
  queuePosition?: number | null;
}

export interface RuntimeBudgets extends RuntimeContract {
  maxSteps?: number | null;
  maxOutputTokens?: number | null;
  maxDurationMs?: number | null;
  maxContextTokens?: number | null;
}

export interface RuntimeCommandCapability extends RuntimeContract {
  schemaVersion: 1;
  workspaceRoot: string;
  workspaceGeneration: string;
  supported: boolean;
  reason?: string | null;
  strictArgv: true;
  isolationRequired: true;
  approvalScope: "call";
}

export interface RuntimeCommandInput extends RuntimeContract {
  command: string;
  args: string[];
  cwd?: string | null;
  timeoutMs?: number | null;
}

export interface RuntimeCommandPolicy extends RuntimeContract {
  trust: "trusted" | "restricted";
  runMode: "ask" | "allowlist" | "sandboxed" | "all";
  commandAllowlist: string[];
  mcpAllowlist: string[];
  networkAllowlist: string[];
  protectDeletions: boolean;
  protectDotfiles: boolean;
  protectExternal: boolean;
}

export interface RuntimeCommandRequest extends RuntimeCommandInput {
  policy: RuntimeCommandPolicy;
  sessionId: string;
  userMessageId: string;
  idempotencyKey: string;
  workspaceRoot: string;
  workspaceGeneration: string;
  pluginId: string;
}

export interface RuntimeCommandResult extends RuntimeContract {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

export interface RuntimeContextEntry extends RuntimeContract {
  path: string;
  hash: string;
  ranges?: RuntimeContextRange[] | null;
  kind: "file" | "selection" | "attachment" | "rule" | "skill" | "summary" | "knowledge" | "diagnostics" | "terminal";
  estimatedTokens: number;
  truncated: boolean;
  destinationModel?: string | null;
  required?: boolean | null;
  dirty?: boolean | null;
  sourceId?: string | null;
  sourceRevision?: number | null;
  sourceHash?: string | null;
  excerpt?: string | null;
  workspaceRoot?: string | null;
}

export interface RuntimeContextManifest extends RuntimeContract {
  entries: RuntimeContextEntry[];
}

export interface RuntimeContextRange extends RuntimeContract {
  startLine: number;
  endLine: number;
  startColumn?: number | null;
  endColumn?: number | null;
}

export type RuntimeContract = object;

export interface RuntimeKnowledgeQuery extends RuntimeContract {
  query: string;
  sourceIds?: string[] | null;
  collectionId?: string | null;
  references?: RuntimeKnowledgeReference[] | null;
}

export interface RuntimeKnowledgeReference extends RuntimeContract {
  sourceId: string;
  sourceRevision: number;
  contentHash: string;
}

export interface RuntimeRunInferenceResponse extends RuntimeContract {
  schemaVersion: 1;
  workspaceRoot: string;
  runId: string;
  sessionId: string;
  state: "queued" | "running" | "awaiting-approval" | "completed" | "cancelled" | "failed" | "interrupted";
  inferenceReceipts: InferenceReceipt[];
}

export interface RuntimeRunOptions extends RuntimeContract {
  sessionId: string;
  userMessageId?: string | null;
  idempotencyKey?: string | null;
  workspaceRoot?: string | null;
  workspaceGeneration?: string | null;
  contextManifest?: RuntimeContextManifest | null;
  sampling?: RuntimeSampling | null;
  reasoningEffort?: "low" | "medium" | "high" | "xhigh" | null;
  budgets?: RuntimeBudgets | null;
  knowledge?: RuntimeKnowledgeQuery | null;
}

export interface RuntimeSampling extends RuntimeContract {
  temperature?: number | null;
  topP?: number | null;
  topK?: number | null;
  repeatPenalty?: number | null;
  maxTokens?: number | null;
}

export interface RuntimeSteeringRequest extends RuntimeContract {
  steeringId: string;
  text: string;
}

export interface RuntimeSteeringResponse extends RuntimeContract {
  steeringId: string;
  status: "queued" | "applied";
}

import type { InferenceReceipt } from "./message-parts";
