/**
 * Shared TypeScript types for Zoc AI.
 *
 * AUTO-GENERATED from Python Pydantic models.
 * DO NOT EDIT MANUALLY - changes will be overwritten.
 *
 * To regenerate: pnpm schema:generate
 * Source: packages/shared-types/python/shared_schema/model_catalog.py
 */

// Type aliases
export type UUID = string;
export type ISODateTime = string;

// ── Interfaces ────────────────────────────────────────────────────────

export interface CatalogFile {
  repo_id: string;
  filename: string;
  quant: string | null;
  size_bytes: number;
  shard_index: number | null;
  shard_count: number | null;
  fit: string | null;
}

export interface CatalogSearchResult {
  repo_id: string;
  author: string;
  downloads: number;
  likes: number;
  last_modified: string;
  gated: boolean;
}

export interface DownloadProgress {
  download_id: string;
  repo_id: string;
  filename: string;
  state: string;
  bytes_downloaded: number;
  bytes_total: number;
  bytes_per_sec: number;
  eta_seconds: number | null;
  error: string | null;
  path: string;
}

export interface PausedDownload {
  download_id: string;
  repo_id: string;
  filename: string;
  bytes_downloaded: number;
  bytes_total: number;
}
