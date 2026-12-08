"""Recovery and failed atomic writes using only private filesystem fixtures."""

from __future__ import annotations

import errno
import json
import os
import shutil
import stat
from pathlib import Path
from typing import Any

import pytest
from shared_schema.models import Session
from shared_schema.persistence_contracts import TranscriptSnapshot
from shared_schema.task_contracts import TaskCreateRequest
from zocai_gateway.task_board import TaskBoardStore, TaskCorruption
from zocai_gateway.transcripts import (
    TranscriptCorruptionError,
    TranscriptRevisionConflict,
    TranscriptStore,
)


def append(identifier: str) -> dict[str, Any]:
    return {
        "type": "append-message",
        "message": {"id": identifier, "role": "user", "parts": []},
    }


def mutate(store: TranscriptStore, revision: int, identifier: str) -> dict[str, Any]:
    return store.apply_operations(
        "session",
        expected_revision=revision,
        operation_id=identifier,
        operations=[append(identifier)],
    )


def task_request(revision: int) -> TaskCreateRequest:
    return TaskCreateRequest.model_validate(
        {
            "expectedRevision": revision,
            "title": "Review parser",
            "prompt": "Read the parser",
            "workflow": "bugfix",
            "model": {"provider": "local", "modelId": "fixture"},
            "verificationPrompt": "Review parser tests",
        }
    )


@pytest.mark.parametrize("damaged", [b"\xff\xfe", b'{"value": NaN}', b'{"value": 1e999}'])
def test_invalid_json_bytes_restore_complete_backup_without_writing(
    tmp_path: Path, damaged: bytes
) -> None:
    store = TranscriptStore(tmp_path)
    first = store.apply_operations(
        "session",
        expected_revision=0,
        operation_id="first",
        operations=[
            append("m1"),
            {"type": "set-draft", "draft": {"text": "unsent", "attachments": []}},
            {"type": "append-run-event", "event": {"id": "e1", "runId": "r1", "type": "done"}},
            {"type": "set-checkpoint", "checkpoint": {"id": "c1", "runId": "r1"}},
        ],
    )
    mutate(store, 1, "m2")
    path = tmp_path / "session" / "messages.json"
    path.write_bytes(damaged)
    before = {file.name: file.read_bytes() for file in path.parent.glob("backups/*.json")}
    restored = store.snapshot("session")
    assert restored["revision"] == 3
    assert restored["recovery"] == {"backup": "messages.v1.r000000000001.json"}
    for field in ("messages", "draft", "runJournal", "checkpoints"):
        assert restored[field] == first[field]
    assert path.read_bytes() == damaged
    assert {file.name: file.read_bytes() for file in path.parent.glob("backups/*.json")} == before
    with pytest.raises(TranscriptRevisionConflict):
        mutate(store, 2, "stale")
    saved = mutate(store, 3, "m3")
    assert saved["revision"] == 4
    assert [file.read_bytes() for file in path.parent.glob("backups/corrupt-*.json")] == [damaged]


@pytest.mark.parametrize("token", ["NaN", "Infinity", "1e999"])
def test_nonfinite_persisted_values_are_unreadable_and_never_rewritten(
    tmp_path: Path, token: str
) -> None:
    store = TranscriptStore(tmp_path)
    mutate(store, 0, "m1")
    path = tmp_path / "session" / "messages.json"
    damaged = path.read_text().replace('"parts": []', f'"parts": [{{"value": {token}}}]')
    path.write_text(damaged)
    restored = store.snapshot("session")
    assert restored["messages"] == []
    assert "error" in restored["recovery"]
    json.dumps(restored, allow_nan=False)
    with pytest.raises(TranscriptCorruptionError):
        mutate(store, 1, "m2")
    assert path.read_text() == damaged


def test_bad_utf8_metadata_does_not_hide_other_sessions_or_get_overwritten(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path)
    good = Session(title="Readable", workspace_root=str(tmp_path))
    bad = Session(title="Damaged", workspace_root=str(tmp_path))
    store.save_session(good)
    store.save_session(bad)
    path = tmp_path / str(bad.id) / "session.json"
    path.write_bytes(b"\xff\xfe")
    assert [session.id for session in store.load_sessions()] == [good.id]
    with pytest.raises(TranscriptCorruptionError):
        store.update_session(str(bad.id), {"title": "New title"})
    assert path.read_bytes() == b"\xff\xfe"


def test_missing_primary_with_backup_history_recovers_and_rejects_fresh_revision(
    tmp_path: Path,
) -> None:
    store = TranscriptStore(tmp_path)
    first = mutate(store, 0, "m1")
    mutate(store, 1, "m2")
    path = tmp_path / "session" / "messages.json"
    path.unlink()
    recovered = store.snapshot("session")
    assert recovered["messages"] == first["messages"]
    assert recovered["revision"] == 3
    assert recovered["recovery"]["backup"] == "messages.v1.r000000000001.json"
    assert not path.exists()
    with pytest.raises(TranscriptRevisionConflict):
        mutate(store, 0, "fresh")


def test_missing_primary_with_unreadable_backups_refuses_new_conversation(tmp_path: Path) -> None:
    directory = tmp_path / "session" / "backups"
    directory.mkdir(parents=True)
    backup = directory / "messages.v1.r000000000003.json"
    backup.write_bytes(b"\xff\xfe")
    store = TranscriptStore(tmp_path)
    assert "error" in store.snapshot("session")["recovery"]
    with pytest.raises(TranscriptCorruptionError):
        mutate(store, 0, "fresh")
    assert backup.read_bytes() == b"\xff\xfe"
    assert not (directory.parent / "messages.json").exists()


@pytest.mark.parametrize("field", ["draft", "messages"])
def test_structurally_damaged_primary_uses_complete_backup(tmp_path: Path, field: str) -> None:
    store = TranscriptStore(tmp_path)
    first = mutate(store, 0, "m1")
    mutate(store, 1, "m2")
    path = tmp_path / "session" / "messages.json"
    damaged = json.loads(path.read_bytes())
    if field == "draft":
        damaged["draft"] = {"text": ["invalid"]}
    else:
        damaged["messages"].append({"role": "user", "parts": []})
    path.write_text(json.dumps(damaged))
    before = path.read_bytes()
    restored = store.snapshot("session")
    assert restored["messages"] == first["messages"]
    assert "backup" in restored["recovery"]
    TranscriptSnapshot.model_validate(restored)
    assert path.read_bytes() == before


@pytest.mark.parametrize("failure", ["file_fsync", "replace"])
def test_transcript_failed_publish_preserves_primary_and_removes_staging(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    store = TranscriptStore(tmp_path)
    mutate(store, 0, "m1")
    path = tmp_path / "session" / "messages.json"
    before = path.read_bytes()
    original_fsync = os.fsync
    original_replace = os.replace

    def fail_sync(descriptor: int) -> None:
        if stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise OSError(errno.ENOSPC, "fixture disk full")
        original_fsync(descriptor)

    def fail_replace(source: Any, target: Any) -> None:
        if Path(target) == path:
            raise OSError(errno.EIO, "fixture rename failed")
        original_replace(source, target)

    monkeypatch.setattr(
        os,
        "fsync" if failure == "file_fsync" else "replace",
        fail_sync if failure == "file_fsync" else fail_replace,
    )
    with pytest.raises(OSError):
        mutate(store, 1, "m2")
    assert path.read_bytes() == before
    assert store.snapshot("session")["revision"] == 1
    assert not list(path.parent.glob(".messages.json.*"))
    assert not list(path.parent.glob("backups/.messages.*"))


def test_directory_sync_failure_retry_is_idempotent_after_publish(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = TranscriptStore(tmp_path)
    mutate(store, 0, "m1")
    directory = tmp_path / "session"
    original = store._sync_directory

    def fail_sync(path: Path) -> None:
        if path == directory:
            raise OSError(errno.EIO, "fixture directory sync failed")
        original(path)

    monkeypatch.setattr(store, "_sync_directory", fail_sync)
    with pytest.raises(OSError):
        mutate(store, 1, "m2")
    published = (directory / "messages.json").read_bytes()
    retried = mutate(store, 1, "m2")
    assert retried["revision"] == 2
    assert [message["id"] for message in retried["messages"]] == ["m1", "m2"]
    assert (directory / "messages.json").read_bytes() == published


def test_unrecoverable_partial_messages_are_inspectable_but_not_writable(tmp_path: Path) -> None:
    store = TranscriptStore(tmp_path)
    first = mutate(store, 0, "m1")
    path = tmp_path / "session" / "messages.json"
    damaged = json.loads(path.read_bytes())
    damaged["messages"].append({"parts": []})
    path.write_text(json.dumps(damaged))
    before = path.read_bytes()
    restored = store.snapshot("session")
    assert restored["messages"] == first["messages"]
    assert "error" in restored["recovery"]
    with pytest.raises(TranscriptCorruptionError):
        mutate(store, 1, "m2")
    assert path.read_bytes() == before


def test_backup_pruning_failure_does_not_turn_committed_save_into_failure(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = TranscriptStore(tmp_path)
    for revision in range(11):
        mutate(store, revision, f"m{revision}")
    original_unlink = Path.unlink
    oldest = tmp_path / "session" / "backups" / "messages.v1.r000000000001.json"

    def fail_prune(path: Path, missing_ok: bool = False) -> None:
        if path == oldest:
            raise OSError(errno.EACCES, "fixture retention denied")
        original_unlink(path, missing_ok=missing_ok)

    monkeypatch.setattr(Path, "unlink", fail_prune)
    committed = mutate(store, 11, "m11")
    assert committed["revision"] == 12
    assert store.snapshot("session") == committed
    assert oldest.is_file()


@pytest.mark.parametrize("failure", ["file_fsync", "replace"])
def test_task_failed_publish_preserves_current_checkpoint(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    store = TaskBoardStore(tmp_path / "tasks")
    first = store.create(str(tmp_path), "session", task_request(0))
    path = next(store.root.glob("*/board.json"))
    before = path.read_bytes()
    original_fsync = os.fsync
    original_replace = os.replace

    def fail_sync(descriptor: int) -> None:
        if stat.S_ISREG(os.fstat(descriptor).st_mode):
            raise OSError(errno.ENOSPC, "fixture disk full")
        original_fsync(descriptor)

    def fail_replace(source: Any, target: Any) -> None:
        if Path(target) == path:
            raise OSError(errno.EIO, "fixture rename failed")
        original_replace(source, target)

    monkeypatch.setattr(
        os,
        "fsync" if failure == "file_fsync" else "replace",
        fail_sync if failure == "file_fsync" else fail_replace,
    )
    with pytest.raises(OSError):
        store.create(str(tmp_path), "session", task_request(1))
    assert path.read_bytes() == before
    assert store.snapshot(str(tmp_path), "session") == first
    assert not list(path.parent.glob(".board-*"))


def test_missing_task_primary_with_backup_does_not_replay_empty_board(tmp_path: Path) -> None:
    store = TaskBoardStore(tmp_path / "tasks")
    store.create(str(tmp_path), "session", task_request(0))
    store.create(str(tmp_path), "session", task_request(1))
    path = next(store.root.glob("*/board.json"))
    backup = path.with_suffix(".json.bak")
    before = backup.read_bytes()
    path.unlink()
    with pytest.raises(TaskCorruption):
        store.snapshot(str(tmp_path), "session")
    with pytest.raises(TaskCorruption):
        store.create(str(tmp_path), "session", task_request(0))
    assert backup.read_bytes() == before
    assert not path.exists()


def test_task_backup_disk_full_preserves_both_prior_files_and_cleans_staging(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store = TaskBoardStore(tmp_path / "tasks")
    store.create(str(tmp_path), "session", task_request(0))
    store.create(str(tmp_path), "session", task_request(1))
    path = next(store.root.glob("*/board.json"))
    backup = path.with_suffix(".json.bak")
    before = path.read_bytes(), backup.read_bytes()

    def fail_copy(source: Any, target: Any) -> None:
        Path(target).write_bytes(Path(source).read_bytes()[:16])
        raise OSError(errno.ENOSPC, "fixture disk full")

    monkeypatch.setattr(shutil, "copyfile", fail_copy)
    with pytest.raises(OSError):
        store.create(str(tmp_path), "session", task_request(2))
    assert (path.read_bytes(), backup.read_bytes()) == before
    assert not list(path.parent.glob(".board-*"))
