/**
 * Shared TypeScript types for Zoc AI.
 *
 * AUTO-GENERATED from Python Pydantic models.
 * DO NOT EDIT MANUALLY - changes will be overwritten.
 *
 * To regenerate: pnpm schema:generate
 * Source: packages/shared-types/python/shared_schema/knowledge_contracts.py
 */

// Type aliases
export type UUID = string;
export type ISODateTime = string;

// ── Interfaces ────────────────────────────────────────────────────────

export interface KnowledgeCitation extends KnowledgeContract {
  sourceId: string;
  sourceRevision: number;
  sourceTitle: string;
  sourcePath: string;
  contentHash: string;
  page?: number | null;
  lineStart: number;
  lineEnd: number;
  excerpt: string;
  score: number;
  searchMode: "lexical" | "hybrid";
  trust: "untrusted";
}

export interface KnowledgeCollection extends KnowledgeContract {
  id: string;
  title: string;
}

export interface KnowledgeCollectionRequest extends KnowledgeRevisionRequest {
  title: string;
}

export type KnowledgeContract = object;

export interface KnowledgeDocument extends KnowledgeContract {
  source: KnowledgeSource;
  text: string;
}

export interface KnowledgeImportRequest extends KnowledgeContract {
  expectedRevision: number;
  title?: string | null;
  path?: string | null;
  text?: string | null;
  filename?: string | null;
  dataBase64?: string | null;
  collectionId?: string | null;
}

export interface KnowledgeNoteRequest extends KnowledgeCollectionRequest {
  text: string;
  collectionId?: string | null;
}

export interface KnowledgeQueryRequest extends KnowledgeContract {
  query: string;
  limit: number;
  sourceIds: string[];
  collectionId?: string | null;
  expectedWorkspaceRoot?: string | null;
}

export interface KnowledgeRevisionRequest extends KnowledgeContract {
  expectedRevision: number;
}

export interface KnowledgeSnapshot extends KnowledgeContract {
  workspaceRoot: string;
  schemaVersion: 1;
  revision: number;
  sources: KnowledgeSource[];
  collections: KnowledgeCollection[];
  searchMode: "lexical" | "hybrid";
  embeddingsAvailable: boolean;
  embeddingsState: "disabled" | "pending" | "running" | "ready" | "unavailable";
  embeddingsReason: string;
  pdfAvailable: boolean;
  pdfReason?: string | null;
}

export interface KnowledgeSource extends KnowledgeContract {
  id: string;
  title: string;
  kind: "text" | "markdown" | "code" | "csv" | "pdf" | "note";
  origin: string;
  contentHash: string;
  revision: number;
  status: "indexed" | "stale" | "error";
  reason?: string | null;
  collectionId?: string | null;
  approvedForMemory: boolean;
  updatedAt: string;
  characters: number;
}

export interface KnowledgeUpdateRequest extends KnowledgeRevisionRequest {
  title?: string | null;
  text?: string | null;
  collectionId?: string | null;
  approvedForMemory?: boolean | null;
}
