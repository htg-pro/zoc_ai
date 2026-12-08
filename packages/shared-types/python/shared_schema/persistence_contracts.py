"""Versioned durable transcript snapshots and atomic mutation wire contracts."""

from __future__ import annotations

from typing import Annotated, Any, Literal
from uuid import UUID

from pydantic import BaseModel, ConfigDict, Field


class PersistenceContract(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class TranscriptDraft(PersistenceContract):
    text: str = Field(max_length=100_000)
    attachments: list[dict[str, Any]] = Field(default_factory=list, max_length=200)


class TranscriptSnapshot(PersistenceContract):
    schema_version: Literal[1] = Field(default=1, alias="schemaVersion")
    revision: int = Field(ge=0, strict=True)
    messages: list[dict[str, Any]] = Field(default_factory=list)
    draft: TranscriptDraft | None = None
    run_journal: list[dict[str, Any]] = Field(default_factory=list, alias="runJournal")
    checkpoints: list[dict[str, Any]] = Field(default_factory=list)
    updated_at: str | None = Field(default=None, alias="updatedAt")
    recovery: dict[str, str] | None = None


class TranscriptAppendMessage(PersistenceContract):
    type: Literal["append-message"]
    message: dict[str, Any]


class TranscriptUpdateMessage(PersistenceContract):
    type: Literal["update-message"]
    message_id: str = Field(alias="messageId", min_length=1, max_length=256)
    patch: dict[str, Any]


class TranscriptSetDraft(PersistenceContract):
    type: Literal["set-draft"]
    draft: TranscriptDraft | None


class TranscriptAppendRunEvent(PersistenceContract):
    type: Literal["append-run-event"]
    event: dict[str, Any]


class TranscriptSetCheckpoint(PersistenceContract):
    type: Literal["set-checkpoint"]
    checkpoint: dict[str, Any]


TranscriptOperation = Annotated[
    TranscriptAppendMessage
    | TranscriptUpdateMessage
    | TranscriptSetDraft
    | TranscriptAppendRunEvent
    | TranscriptSetCheckpoint,
    Field(discriminator="type"),
]


class TranscriptOperationsRequest(PersistenceContract):
    expected_revision: int = Field(alias="expectedRevision", ge=0, strict=True)
    operation_id: str = Field(alias="operationId", min_length=1, max_length=200)
    operations: list[TranscriptOperation] = Field(min_length=1, max_length=100)


class LegacyDiaryMigrationRequest(PersistenceContract):
    workspace_root: str = Field(alias="workspaceRoot", strict=True, min_length=1, max_length=4096)


class LegacyDiaryMigrationSessionOutcome(PersistenceContract):
    session_id: UUID = Field(alias="sessionId")
    outcome: Literal["created", "already-imported", "source-changed", "identity-conflict"]


class LegacyDiaryMigrationReport(PersistenceContract):
    schema_version: Literal[1] = Field(default=1, alias="schemaVersion")
    sessions: list[LegacyDiaryMigrationSessionOutcome] = Field(max_length=20_000)
    skipped_records: int = Field(alias="skippedRecords", strict=True, ge=0, le=20_000)
    conflicting_runs: list[Annotated[str, Field(strict=True, min_length=1, max_length=256)]] = Field(
        alias="conflictingRuns", max_length=20_000
    )


__all__ = [
    "LegacyDiaryMigrationReport",
    "LegacyDiaryMigrationRequest",
    "LegacyDiaryMigrationSessionOutcome",
    "PersistenceContract",
    "TranscriptAppendMessage",
    "TranscriptAppendRunEvent",
    "TranscriptDraft",
    "TranscriptOperation",
    "TranscriptOperationsRequest",
    "TranscriptSetCheckpoint",
    "TranscriptSetDraft",
    "TranscriptSnapshot",
    "TranscriptUpdateMessage",
]
