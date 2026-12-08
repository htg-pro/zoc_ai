/**
 * Shared TypeScript types for Zoc AI.
 *
 * AUTO-GENERATED from Python Pydantic models.
 * DO NOT EDIT MANUALLY - changes will be overwritten.
 *
 * To regenerate: pnpm schema:generate
 * Source: packages/shared-types/python/shared_schema/search_contracts.py
 */

// Type aliases
export type UUID = string;
export type ISODateTime = string;

// ── Interfaces ────────────────────────────────────────────────────────

export interface ReplacementFile extends SearchContract {
  file: string;
  base_hash: string;
  matches: ReplacementMatch[];
}

export interface ReplacementMatch extends SearchContract {
  id: string;
  line: number;
  /** One-based Unicode scalar column */
  column: number;
  /** UTF-8 byte offset in the original file */
  start: number;
  end: number;
  before: string;
  after: string;
}

export type SearchContract = object;

export interface WorkspaceReplacePreview extends SearchContract {
  workspace_root: string;
  proposal_id: string;
  files: ReplacementFile[];
  total: number;
}

export interface WorkspaceReplaceReceipt extends SearchContract {
  proposal_id: string;
  checkpoint_id: string;
  applied_paths: string[];
  replacements: number;
}
