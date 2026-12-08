/**
 * Shared TypeScript types for Zoc AI.
 *
 * AUTO-GENERATED from Python Pydantic models.
 * DO NOT EDIT MANUALLY - changes will be overwritten.
 *
 * To regenerate: pnpm schema:generate
 * Source: packages/shared-types/python/shared_schema/persistence_contracts.py
 */

// Type aliases
export type UUID = string;
export type ISODateTime = string;

// ── Interfaces ────────────────────────────────────────────────────────

export interface LegacyDiaryMigrationReport extends PersistenceContract {
  schemaVersion: 1;
  sessions: LegacyDiaryMigrationSessionOutcome[];
  skippedRecords: number;
  conflictingRuns: string[];
}

export interface LegacyDiaryMigrationRequest extends PersistenceContract {
  workspaceRoot: string;
}

export interface LegacyDiaryMigrationSessionOutcome extends PersistenceContract {
  sessionId: string;
  outcome: "created" | "already-imported" | "source-changed" | "identity-conflict";
}

export type PersistenceContract = object;

export interface TranscriptAppendMessage extends PersistenceContract {
  type: "append-message";
  message: Record<string, unknown>;
}

export interface TranscriptAppendRunEvent extends PersistenceContract {
  type: "append-run-event";
  event: Record<string, unknown>;
}

export interface TranscriptDraft extends PersistenceContract {
  text: string;
  attachments: Record<string, unknown>[];
}

export interface TranscriptOperationsRequest extends PersistenceContract {
  expectedRevision: number;
  operationId: string;
  operations: TranscriptOperation[];
}

export interface TranscriptSetCheckpoint extends PersistenceContract {
  type: "set-checkpoint";
  checkpoint: Record<string, unknown>;
}

export interface TranscriptSetDraft extends PersistenceContract {
  type: "set-draft";
  draft: TranscriptDraft | null;
}

export interface TranscriptSnapshot extends PersistenceContract {
  schemaVersion: 1;
  revision: number;
  messages: Record<string, unknown>[];
  draft?: TranscriptDraft | null;
  runJournal: Record<string, unknown>[];
  checkpoints: Record<string, unknown>[];
  updatedAt?: string | null;
  recovery?: Record<string, string> | null;
}

export interface TranscriptUpdateMessage extends PersistenceContract {
  type: "update-message";
  messageId: string;
  patch: Record<string, unknown>;
}

// ── Union Types ───────────────────────────────────────────────────────

export type TranscriptOperation =
  | TranscriptAppendMessage
  | TranscriptUpdateMessage
  | TranscriptSetDraft
  | TranscriptAppendRunEvent
  | TranscriptSetCheckpoint;
