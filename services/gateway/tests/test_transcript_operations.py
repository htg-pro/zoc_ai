"""Revision conflicts, recovery, drafts and runtime records without network sockets."""

from __future__ import annotations

import json
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest
from fastapi import HTTPException
from shared_schema.models import CreateSessionRequest, SessionStatus, UpdateSessionRequest
from shared_schema.persistence_contracts import TranscriptOperationsRequest
from zocai_gateway.app import (
    SessionRegistry,
    TranscriptAppendRequest,
    TranscriptReplaceRequest,
    create_app,
)
from zocai_gateway.transcripts import (
    TranscriptCorruptionError,
    TranscriptMessageConflict,
    TranscriptOperationConflict,
    TranscriptRecordError,
    TranscriptRevisionConflict,
    TranscriptStore,
    TranscriptVersionError,
)
from zocai_gateway.workspace_binder import WorkspaceBinder


def message(identifier: str, text: str = "hello") -> dict[str, Any]:
    return {"id": identifier, "role": "user", "parts": [{"type": "text", "text": text}]}


def append(identifier: str, text: str = "hello") -> dict[str, Any]:
    return {"type": "append-message", "message": message(identifier, text)}


def mutate(
    store: TranscriptStore, revision: int, key: str, *operations: dict[str, Any]
) -> dict[str, Any]:
    return store.apply_operations(
        "s1", expected_revision=revision, operation_id=key, operations=list(operations)
    )


def test_stale_run_finish_cannot_erase_a_later_user_turn(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path)
    first = mutate(store, 0, "turn1", append("m1"))
    mutate(store, first["revision"], "turn2", append("m2"))
    before = (tmp_path / "s1" / "messages.json").read_bytes()

    with pytest.raises(TranscriptRevisionConflict) as conflict:
        store.replace_messages_at_revision("s1", [message("m1")], expected_revision=1)
    assert conflict.value.actual == 2
    assert (tmp_path / "s1" / "messages.json").read_bytes() == before
    assert [record["id"] for record in store.list_messages("s1")] == ["m1", "m2"]


def test_overlapping_store_instances_admit_only_one_revision_owner(tmp_path: Path) -> None:
    barrier = threading.Barrier(2)

    def submit(identifier: str) -> str:
        store = TranscriptStore(tmp_path)
        barrier.wait(timeout=5)
        try:
            mutate(store, 0, identifier, append(identifier))
            return "saved"
        except TranscriptRevisionConflict:
            return "conflict"

    with ThreadPoolExecutor(max_workers=2) as executor:
        outcomes = list(executor.map(submit, ["m1", "m2"]))
    assert sorted(outcomes) == ["conflict", "saved"]
    assert TranscriptStore(tmp_path).snapshot("s1")["revision"] == 1
    assert len(TranscriptStore(tmp_path).list_messages("s1")) == 1


def test_retry_of_committed_operation_does_not_duplicate_or_advance_revision(
    tmp_path: Path,
) -> None:
    store = TranscriptStore(tmp_path)
    first = mutate(store, 0, "request1", append("m1"))
    mutate(store, 1, "request2", append("m2"))
    retried = mutate(store, 0, "request1", append("m1"))
    assert first["revision"] == 1
    assert retried["revision"] == 2
    assert [record["id"] for record in retried["messages"]] == ["m1", "m2"]


def test_idempotency_key_cannot_be_reused_for_different_content(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path)
    mutate(store, 0, "request1", append("m1"))
    with pytest.raises(TranscriptOperationConflict):
        mutate(store, 1, "request1", append("m2"))
    assert len(store.list_messages("s1")) == 1


def test_conflicting_request_does_not_reserve_its_idempotency_key(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path)
    mutate(store, 0, "request1", append("m1"))
    with pytest.raises(TranscriptRevisionConflict):
        mutate(store, 0, "request2", append("m2"))
    assert mutate(store, 1, "request2", append("m2"))["revision"] == 2


def test_update_preserves_position_identity_and_original_creation_time(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path)
    original = mutate(store, 0, "first", append("m1"), append("m2"))
    updated = mutate(
        store,
        1,
        "edit",
        {
            "type": "update-message",
            "messageId": "m1",
            "patch": {"parts": [{"type": "text", "text": "edited"}]},
        },
    )
    assert [record["id"] for record in updated["messages"]] == ["m1", "m2"]
    assert updated["messages"][0]["createdAt"] == original["messages"][0]["createdAt"]
    with pytest.raises(TranscriptRecordError):
        mutate(
            store,
            2,
            "change-role",
            {"type": "update-message", "messageId": "m1", "patch": {"role": "assistant"}},
        )


def test_batch_validation_failure_rolls_back_every_operation(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path)
    mutate(store, 0, "first", append("m1"))
    before = (tmp_path / "s1" / "messages.json").read_bytes()
    with pytest.raises(TranscriptRecordError):
        mutate(
            store,
            1,
            "bad-batch",
            append("m2"),
            {"type": "update-message", "messageId": "missing", "patch": {"parts": []}},
        )
    assert (tmp_path / "s1" / "messages.json").read_bytes() == before


def assistant(sequence: int, state: str = "running", text: str = "answer") -> dict[str, Any]:
    return {
        "id": "a1",
        "role": "assistant",
        "metadata": {"runId": "r1", "lastSeq": sequence, "receipt": {"requestId": "p1"}},
        "parts": [
            {"type": "text", "text": text},
            {
                "type": "data-zoc-run",
                "id": "r1",
                "data": {"type": "run-lifecycle", "seq": sequence, "runId": "r1", "state": state},
            },
        ],
    }


def test_assistant_update_rejects_stale_cursor_even_after_transcript_revision_refresh(
    tmp_path: Path,
) -> None:
    store = TranscriptStore(tmp_path)
    mutate(store, 0, "partial", {"type": "append-message", "message": assistant(4)})
    mutate(
        store,
        1,
        "finish",
        {"type": "update-message", "messageId": "a1", "patch": assistant(10, "completed")},
    )
    with pytest.raises(TranscriptMessageConflict):
        mutate(
            store,
            2,
            "stale-autosave",
            {
                "type": "update-message",
                "messageId": "a1",
                "patch": assistant(5, "running", "partial"),
            },
        )
    assert store.list_messages("s1")[0]["metadata"]["lastSeq"] == 10


def test_terminal_lifecycle_cannot_regress_even_with_a_higher_cursor(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path)
    mutate(store, 0, "finish", {"type": "append-message", "message": assistant(10, "completed")})
    with pytest.raises(TranscriptMessageConflict):
        mutate(
            store,
            1,
            "regress",
            {"type": "update-message", "messageId": "a1", "patch": assistant(11, "running")},
        )
    assert store.snapshot("s1")["revision"] == 1


def test_completed_tool_receipts_cannot_be_erased_and_metadata_is_merged(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path)
    original = assistant(4)
    original["parts"].append(
        {
            "type": "tool-write_file",
            "toolCallId": "t1",
            "state": "output-available",
            "output": {"written": "src/a.ts"},
        }
    )
    mutate(store, 0, "tool", {"type": "append-message", "message": original})
    with pytest.raises(TranscriptMessageConflict):
        mutate(
            store,
            1,
            "missing-receipt",
            {"type": "update-message", "messageId": "a1", "patch": assistant(5)},
        )
    updated = mutate(
        store,
        1,
        "metadata",
        {"type": "update-message", "messageId": "a1", "patch": {"metadata": {"outputTokens": 20}}},
    )
    assert updated["messages"][0]["metadata"]["receipt"] == {"requestId": "p1"}
    assert updated["messages"][0]["metadata"]["outputTokens"] == 20


def test_same_sequence_with_different_content_is_disclosed_as_a_conflict(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path)
    mutate(store, 0, "first", {"type": "append-message", "message": assistant(4)})
    with pytest.raises(TranscriptMessageConflict):
        mutate(
            store,
            1,
            "different",
            {
                "type": "update-message",
                "messageId": "a1",
                "patch": assistant(4, text="different answer"),
            },
        )


def test_draft_journal_and_checkpoint_survive_restart_and_keep_unknown_payloads(
    tmp_path: Path,
) -> None:
    store = TranscriptStore(tmp_path)
    mutate(
        store,
        0,
        "run-start",
        append("m1"),
        {
            "type": "set-draft",
            "draft": {
                "text": "next question",
                "attachments": [{"path": "src/app.ts", "hash": "abc"}],
            },
        },
        {
            "type": "append-run-event",
            "event": {
                "id": "e1",
                "runId": "r1",
                "type": "tool-start",
                "future": {"tokens": [1, 2]},
            },
        },
        {
            "type": "set-checkpoint",
            "checkpoint": {
                "id": "c1",
                "runId": "r1",
                "cursor": 4,
                "pendingApproval": {"tool": "write_file"},
            },
        },
    )
    restored = TranscriptStore(tmp_path).snapshot("s1")
    assert restored["draft"]["text"] == "next question"
    assert restored["runJournal"][0]["future"] == {"tokens": [1, 2]}
    assert restored["checkpoints"][0]["pendingApproval"] == {"tool": "write_file"}
    assert mutate(store, 1, "clear-draft", {"type": "set-draft", "draft": None})["draft"] is None


def test_legacy_list_migrates_with_byte_identical_versioned_backup(tmp_path: Path) -> None:
    directory = tmp_path / "s1"
    directory.mkdir()
    legacy = json.dumps([message("m1")], indent=4).encode()
    (directory / "messages.json").write_bytes(legacy)
    store = TranscriptStore(tmp_path)
    assert store.snapshot("s1")["revision"] == 0
    assert (directory / "messages.json").read_bytes() == legacy
    migrated = mutate(store, 0, "migration", append("m2"))
    assert migrated["schemaVersion"] == 1
    assert (directory / "backups" / "messages.v0.r000000000000.json").read_bytes() == legacy


def test_interrupted_save_retains_previous_primary_and_cleans_temporary_files(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = TranscriptStore(tmp_path)
    mutate(store, 0, "first", append("m1"))
    path = tmp_path / "s1" / "messages.json"
    before = path.read_bytes()
    original = store._write_bytes

    def fail_primary(target: Path, payload: bytes) -> None:
        if target == path:
            raise OSError("disk full")
        original(target, payload)

    monkeypatch.setattr(store, "_write_bytes", fail_primary)
    with pytest.raises(OSError):
        mutate(store, 1, "second", append("m2"))
    assert path.read_bytes() == before
    assert store.snapshot("s1")["revision"] == 1
    assert not list(path.parent.glob(".messages.json.*"))


def test_corrupt_primary_recovers_backup_with_a_new_revision_and_disclosure(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path)
    mutate(store, 0, "first", append("m1"))
    mutate(store, 1, "second", append("m2"))
    path = tmp_path / "s1" / "messages.json"
    path.write_text("not json", encoding="utf-8")
    recovered = store.snapshot("s1")
    assert [record["id"] for record in recovered["messages"]] == ["m1"]
    assert recovered["revision"] > 2
    assert recovered["recovery"]["backup"].endswith("r000000000001.json")
    with pytest.raises(TranscriptRevisionConflict):
        mutate(store, 2, "stale", append("m3"))
    saved = mutate(store, recovered["revision"], "repair", append("m3"))
    assert saved["revision"] > recovered["revision"]
    assert list(path.parent.glob("backups/corrupt-*.json"))


def test_unrecoverable_corruption_is_never_overwritten(tmp_path: Path) -> None:
    directory = tmp_path / "s1"
    directory.mkdir()
    path = directory / "messages.json"
    path.write_text("not json", encoding="utf-8")
    with pytest.raises(TranscriptCorruptionError):
        mutate(TranscriptStore(tmp_path), 0, "first", append("m1"))
    assert path.read_text(encoding="utf-8") == "not json"


def test_a_newer_schema_is_not_downgraded_to_an_old_backup(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path)
    mutate(store, 0, "first", append("m1"))
    mutate(store, 1, "second", append("m2"))
    path = tmp_path / "s1" / "messages.json"
    newer = {"schemaVersion": 2, "revision": 3, "future": [1, 2, 3]}
    path.write_text(json.dumps(newer), encoding="utf-8")
    with pytest.raises(TranscriptVersionError):
        mutate(store, 2, "third", append("m3"))
    assert json.loads(path.read_text(encoding="utf-8")) == newer


def call_route(app: Any, method: str, path: str, **arguments: Any) -> Any:
    """Call these synchronous-bodied async routes without creating an event loop/socket."""
    route = next(route for route in app.routes if route.path == path and method in route.methods)
    coroutine = route.endpoint(**arguments)
    try:
        coroutine.send(None)
    except StopIteration as completed:
        return completed.value
    finally:
        coroutine.close()
    raise AssertionError("transcript route unexpectedly performed asynchronous I/O")


def route_fixture(tmp_path: Path) -> tuple[Any, str, TranscriptStore]:
    store = TranscriptStore(tmp_path / "store")
    created = SessionRegistry(store=store).create(
        CreateSessionRequest(title="Test", workspace_root=str(tmp_path)),
        binder=WorkspaceBinder(override=tmp_path),
    )
    app = create_app(workspace_root=tmp_path, transcripts=store)
    return app, str(created.id), store


def test_routes_require_revision_and_expose_conflict_and_success(tmp_path: Path) -> None:
    app, session_id, _ = route_fixture(tmp_path)
    path = "/v1/sessions/{session_id}/messages"
    with pytest.raises(HTTPException) as missing:
        call_route(
            app,
            "PUT",
            path,
            session_id=session_id,
            req=TranscriptReplaceRequest(messages=[message("m1")]),
        )
    assert missing.value.status_code == 428
    request = TranscriptOperationsRequest.model_validate(
        {"expectedRevision": 0, "operationId": "first", "operations": [append("m1")]}
    )
    response = call_route(
        app,
        "POST",
        "/v1/sessions/{session_id}/transcript/operations",
        session_id=session_id,
        req=request,
    )
    assert response.revision == 1
    with pytest.raises(HTTPException) as conflict:
        call_route(
            app,
            "POST",
            path,
            session_id=session_id,
            req=TranscriptAppendRequest.model_validate(
                {"expectedRevision": 0, "message": message("m2")}
            ),
        )
    assert conflict.value.status_code == 409
    assert conflict.value.detail["actualRevision"] == 1
    snapshot = call_route(app, "GET", "/v1/sessions/{session_id}/transcript", session_id=session_id)
    assert [record["id"] for record in snapshot.messages] == ["m1"]


def test_storage_failure_is_explicit_and_previous_data_survives(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, session_id, store = route_fixture(tmp_path)

    def fail(*_args: Any, **_kwargs: Any) -> Any:
        raise OSError("disk full")

    monkeypatch.setattr(store, "apply_operations", fail)
    request = TranscriptOperationsRequest.model_validate(
        {"expectedRevision": 0, "operationId": "first", "operations": [append("m1")]}
    )
    with pytest.raises(HTTPException) as error:
        call_route(
            app,
            "POST",
            "/v1/sessions/{session_id}/transcript/operations",
            session_id=session_id,
            req=request,
        )
    assert error.value.status_code == 503
    assert error.value.detail["code"] == "transcript_storage_unavailable"
    assert store.list_messages(session_id) == []


def test_session_creation_storage_failure_is_explicit_and_leaves_no_cached_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    app, session_id, store = route_fixture(tmp_path)
    before = store.load_sessions()

    def fail(*_args: Any, **_kwargs: Any) -> Any:
        raise OSError("disk full")

    monkeypatch.setattr(store, "save_session", fail)
    with pytest.raises(HTTPException) as error:
        call_route(
            app,
            "POST",
            "/v1/sessions",
            req=CreateSessionRequest(title="Unsaved", workspace_root=str(tmp_path)),
        )
    assert error.value.status_code == 503
    assert store.load_sessions() == before
    sessions = call_route(app, "GET", "/v1/sessions")
    assert [str(session.id) for session in sessions] == [session_id]


def test_metadata_updates_from_independent_registries_preserve_other_changed_fields(
    tmp_path: Path,
) -> None:
    store = TranscriptStore(tmp_path / "store")
    first = SessionRegistry(store=store)
    session = first.create(
        CreateSessionRequest(title="Original", workspace_root=str(tmp_path)),
        binder=WorkspaceBinder(override=tmp_path),
    )
    second = SessionRegistry(store=TranscriptStore(store.root))
    first.update(str(session.id), UpdateSessionRequest(pinned=True))
    renamed = second.update(str(session.id), UpdateSessionRequest(title="  Renamed  "))
    assert renamed is not None and renamed.pinned and renamed.title == "Renamed"
    restarted = SessionRegistry(store=TranscriptStore(store.root))
    assert restarted.get(str(session.id)).pinned


def test_archive_restore_pin_and_export_keep_the_original_transcript_bytes(tmp_path: Path) -> None:
    app, session_id, store = route_fixture(tmp_path)
    store.append_message(session_id, message("m1"))
    path = store.root / session_id / "messages.json"
    before = path.read_bytes()
    archived = call_route(
        app,
        "PATCH",
        "/v1/sessions/{session_id}",
        session_id=session_id,
        req=UpdateSessionRequest(status=SessionStatus.closed, pinned=True),
    )
    assert archived.status is SessionStatus.closed and archived.pinned
    restored = call_route(
        app,
        "PATCH",
        "/v1/sessions/{session_id}",
        session_id=session_id,
        req=UpdateSessionRequest(status=SessionStatus.idle),
    )
    assert restored.status is SessionStatus.idle and restored.pinned
    exported = call_route(app, "GET", "/v1/sessions/{session_id}/export", session_id=session_id)
    assert exported["exportVersion"] == 1
    assert exported["session"]["pinned"] is True
    assert exported["transcript"]["messages"][0]["id"] == "m1"
    assert path.read_bytes() == before


def test_failed_metadata_save_keeps_the_cache_and_disk_unchanged(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = TranscriptStore(tmp_path / "store")
    registry = SessionRegistry(store=store)
    session = registry.create(
        CreateSessionRequest(title="Original", workspace_root=str(tmp_path)),
        binder=WorkspaceBinder(override=tmp_path),
    )
    path = store.root / str(session.id) / "session.json"
    before = path.read_bytes()

    def fail(*_args: Any, **_kwargs: Any) -> Any:
        raise OSError("disk full")

    monkeypatch.setattr(store, "_write_json", fail)
    with pytest.raises(OSError):
        registry.update(str(session.id), UpdateSessionRequest(title="Renamed", pinned=True))
    assert registry.get(str(session.id)).title == "Original"
    assert not registry.get(str(session.id)).pinned
    assert path.read_bytes() == before
