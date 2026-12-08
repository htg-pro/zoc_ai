"""Workspace knowledge records and cited, explicitly untrusted retrieval."""

from typing import Literal

from pydantic import BaseModel, ConfigDict, Field


class KnowledgeContract(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class KnowledgeCollection(KnowledgeContract):
    id: str
    title: str


class KnowledgeSource(KnowledgeContract):
    id: str
    title: str
    kind: Literal["text", "markdown", "code", "csv", "pdf", "note"]
    origin: str
    content_hash: str = Field(alias="contentHash")
    revision: int = Field(ge=1)
    status: Literal["indexed", "stale", "error"]
    reason: str | None = None
    collection_id: str | None = Field(default=None, alias="collectionId")
    approved_for_memory: bool = Field(default=False, alias="approvedForMemory")
    updated_at: str = Field(alias="updatedAt")
    characters: int = Field(ge=0)


class KnowledgeSnapshot(KnowledgeContract):
    workspace_root: str = Field(alias="workspaceRoot")
    schema_version: Literal[1] = Field(default=1, alias="schemaVersion")
    revision: int = Field(ge=0)
    sources: list[KnowledgeSource] = Field(default_factory=list)
    collections: list[KnowledgeCollection] = Field(default_factory=list)
    search_mode: Literal["lexical", "hybrid"] = Field(default="lexical", alias="searchMode")
    embeddings_available: bool = Field(default=False, alias="embeddingsAvailable")
    embeddings_state: Literal["disabled", "pending", "running", "ready", "unavailable"] = Field(
        default="disabled", alias="embeddingsState"
    )
    embeddings_reason: str = Field(
        default="Semantic embeddings are not configured. Local keyword search is available.",
        alias="embeddingsReason",
    )
    pdf_available: bool = Field(alias="pdfAvailable")
    pdf_reason: str | None = Field(default=None, alias="pdfReason")


class KnowledgeImportRequest(KnowledgeContract):
    expected_revision: int = Field(alias="expectedRevision", ge=0, strict=True)
    title: str | None = Field(default=None, min_length=1, max_length=200)
    path: str | None = Field(default=None, max_length=4096)
    text: str | None = Field(default=None, max_length=2_000_000)
    filename: str | None = Field(default=None, max_length=200)
    data_base64: str | None = Field(default=None, alias="dataBase64", max_length=28_000_000)
    collection_id: str | None = Field(default=None, alias="collectionId", max_length=100)


class KnowledgeRevisionRequest(KnowledgeContract):
    expected_revision: int = Field(alias="expectedRevision", ge=0, strict=True)


class KnowledgeUpdateRequest(KnowledgeRevisionRequest):
    title: str | None = Field(default=None, min_length=1, max_length=200)
    text: str | None = Field(default=None, max_length=2_000_000)
    collection_id: str | None = Field(default=None, alias="collectionId", max_length=100)
    approved_for_memory: bool | None = Field(default=None, alias="approvedForMemory")


class KnowledgeCollectionRequest(KnowledgeRevisionRequest):
    title: str = Field(min_length=1, max_length=200)


class KnowledgeNoteRequest(KnowledgeCollectionRequest):
    text: str = Field(min_length=1, max_length=2_000_000)
    collection_id: str | None = Field(default=None, alias="collectionId", max_length=100)


class KnowledgeQueryRequest(KnowledgeContract):
    query: str = Field(min_length=1, max_length=5000)
    limit: int = Field(default=8, ge=1, le=20)
    source_ids: list[str] = Field(default_factory=list, alias="sourceIds", max_length=200)
    collection_id: str | None = Field(default=None, alias="collectionId")
    expected_workspace_root: str | None = Field(
        default=None, alias="expectedWorkspaceRoot", max_length=4096
    )


class KnowledgeCitation(KnowledgeContract):
    source_id: str = Field(alias="sourceId")
    source_revision: int = Field(alias="sourceRevision")
    source_title: str = Field(alias="sourceTitle")
    source_path: str = Field(alias="sourcePath")
    content_hash: str = Field(alias="contentHash")
    # PDF citations count extracted lines within the identified page.
    page: int | None = Field(default=None, ge=1, strict=True)
    line_start: int = Field(alias="lineStart", ge=1)
    line_end: int = Field(alias="lineEnd", ge=1)
    excerpt: str
    score: float
    search_mode: Literal["lexical", "hybrid"] = Field(default="lexical", alias="searchMode")
    trust: Literal["untrusted"] = "untrusted"


class KnowledgeDocument(KnowledgeContract):
    source: KnowledgeSource
    text: str


__all__ = [
    "KnowledgeCitation",
    "KnowledgeCollection",
    "KnowledgeCollectionRequest",
    "KnowledgeContract",
    "KnowledgeDocument",
    "KnowledgeImportRequest",
    "KnowledgeNoteRequest",
    "KnowledgeQueryRequest",
    "KnowledgeRevisionRequest",
    "KnowledgeSnapshot",
    "KnowledgeSource",
    "KnowledgeUpdateRequest",
]
