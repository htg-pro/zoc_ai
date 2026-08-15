"""Model_Catalog types — search, download, and local GGUF management.

These mirror the Rust structs in `apps/desktop/src/model_catalog.rs` and are
generated to TypeScript by `scripts/generate_ts.py`, so the frontend, Rust
shell, and any future Python consumer (e.g., a catalog proxy service) cannot
drift.

Requirements: R1–R6 (see doc/requirements.md)
"""

from __future__ import annotations

from pydantic import BaseModel, ConfigDict


class _Base(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


# ── Search results (R1) ───────────────────────────────────────────────────


class CatalogSearchResult(_Base):
    """One repo returned by the Hugging Face model search API."""

    repo_id: str
    author: str
    downloads: int
    likes: int
    last_modified: str  # ISO 8601 timestamp from HF
    gated: bool  # R1.5 — auth-required repos shown disabled


# ── File listing (R2) ─────────────────────────────────────────────────────


class CatalogFile(_Base):
    """One .gguf file available for download from a repo."""

    repo_id: str
    filename: str
    quant: str | None  # parsed suffix, e.g. "Q4_K_M"; None if unparseable
    size_bytes: int
    shard_index: int | None  # 1-based, for "-00001-of-00004" filenames (R2.3)
    shard_count: int | None
    fit: str | None  # "fits" | "tight" | "exceeds" | None when unavailable (R2.4)


# ── Download progress (R3) ────────────────────────────────────────────────


class DownloadProgress(_Base):
    """Streamed progress for one active download, emitted on modelcatalog://download-progress."""

    download_id: str
    repo_id: str
    filename: str
    state: str  # DownloadState serialized lowercase: queued | downloading | paused | verifying | complete | cancelled | error
    bytes_downloaded: int
    bytes_total: int
    bytes_per_sec: float
    eta_seconds: float | None
    error: str | None
    # Absolute path the weights land at (R4.1, R6.2). Known at queue time rather
    # than only on completion, so the progress row can name its destination and
    # the delete action has a path without a second lookup. For a shard set this
    # is shard 1 — the only shard llama.cpp is ever given (R2.3).
    path: str


# ── Paused downloads (R5) ─────────────────────────────────────────────────


class PausedDownload(_Base):
    """A .part file found on disk at startup, resumable."""

    download_id: str
    repo_id: str
    filename: str
    bytes_downloaded: int
    bytes_total: int


__all__ = [
    "CatalogFile",
    "CatalogSearchResult",
    "DownloadProgress",
    "PausedDownload",
]
