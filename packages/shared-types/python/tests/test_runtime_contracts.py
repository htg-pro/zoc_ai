import sys
from pathlib import Path

import pytest
from pydantic import ValidationError

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))

from shared_schema.runtime_contracts import (
    RuntimeContextEntry,
    RuntimeContextRange,
    RuntimeRunOptions,
)


def test_optional_controls_preserve_legacy_run_identity() -> None:
    request = RuntimeRunOptions.model_validate({"sessionId": "s1"})
    assert request.session_id == "s1"
    assert request.idempotency_key is None


def test_invalid_context_ranges_and_credentials_are_rejected() -> None:
    with pytest.raises(ValidationError):
        RuntimeContextRange.model_validate({"startLine": 3, "endLine": 2})
    with pytest.raises(ValidationError):
        RuntimeRunOptions.model_validate({"sessionId": "s1", "api_key": "forbidden"})


def test_nested_operation_union_is_generated_as_a_typed_array() -> None:
    source = Path(__file__).resolve().parents[2] / "typescript/src/persistence-contracts.ts"
    assert "operations: TranscriptOperation[];" in source.read_text()


def test_knowledge_queries_are_optional_bounded_and_credential_free() -> None:
    request = RuntimeRunOptions.model_validate({"sessionId": "s", "knowledge": {"query": "local terms", "sourceIds": ["src1"]}})
    assert request.knowledge is not None and request.knowledge.source_ids == ["src1"]
    with pytest.raises(ValidationError):
        RuntimeRunOptions.model_validate({"sessionId": "s", "knowledge": {"query": "terms", "approved": True}})
    with pytest.raises(ValidationError):
        RuntimeRunOptions.model_validate({"sessionId": "s", "knowledge": {"query": "x" * 5001}})


def test_knowledge_manifest_identifies_excerpt_and_full_source_hashes() -> None:
    entry = {"path": "knowledge:src1:2-3", "hash": "sha256:" + "a" * 64, "kind": "knowledge", "estimatedTokens": 8, "truncated": False}
    with pytest.raises(ValidationError):
        RuntimeContextEntry.model_validate(entry)
    receipt = RuntimeContextEntry.model_validate({**entry, "sourceId": "src1", "sourceRevision": 2, "sourceHash": "sha256:" + "b" * 64})
    assert receipt.source_hash != receipt.hash
