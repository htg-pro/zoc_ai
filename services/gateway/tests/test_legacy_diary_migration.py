"""Feature: zoc-agent-chat-rebuild — historical copies cannot admit or replay effects."""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import stat
import threading
from collections.abc import Callable, Coroutine
from pathlib import Path
from typing import Any, TypeVar
from uuid import UUID

import pytest
from fastapi import HTTPException
from fastapi.routing import APIRoute
from shared_schema.models import CreateSessionRequest, Session, UpdateSessionRequest
from shared_schema.persistence_contracts import LegacyDiaryMigrationRequest
from zocai_gateway import legacy_diary_backup as backup_module
from zocai_gateway.app import create_app
from zocai_gateway.legacy_diary import LegacyDiaryMigrationError, migrate_legacy_diary
from zocai_gateway.transcripts import TranscriptStore, TranscriptVersionError
from zocai_gateway.workspace_binder import WorkspaceBinder

T = TypeVar("T")


def run_migration_loop(call: Coroutine[Any, Any, T]) -> T:
    """Drive thread callbacks by timer even when the test sandbox denies socket wakeups."""

    async def drive() -> T:
        task = asyncio.create_task(call)
        async with asyncio.timeout(8):
            while not task.done():
                await asyncio.sleep(0.005)
        return task.result()

    loop = asyncio.new_event_loop()
    try:
        return loop.run_until_complete(drive())
    finally:
        loop.close()


async def wait_for_thread(event: threading.Event) -> None:
    while not event.is_set():
        await asyncio.sleep(0.005)


def event(seq: int, run: str, kind: str, **payload: Any) -> dict[str, Any]:
    return {
        "seq": seq,
        "runId": run,
        "type": kind,
        "ts": "2026-11-22T12:00:00Z",
        "payload": {"runId": run, "type": kind, **payload},
    }


def diary(root: Path, records: list[dict[str, Any]], *, rotated: bool = False) -> Path:
    parent = root / ".zocai"
    parent.mkdir(parents=True, exist_ok=True)
    path = parent / ("session_diary.jsonl.1" if rotated else "session_diary.jsonl")
    path.write_bytes(b"".join(json.dumps(record).encode() + b"\n" for record in records))
    return path


def files(root: Path) -> dict[str, bytes]:
    return {
        str(path.relative_to(root)): path.read_bytes() for path in root.rglob("*") if path.is_file()
    }


def originals(root: Path) -> dict[str, bytes]:
    return {
        name: data
        for name, data in files(root).items()
        if name.startswith(".zocai/session_diary.jsonl")
    }


def backups(root: Path) -> dict[str, bytes]:
    return files(root / ".zocai" / backup_module.BACKUP_DIRECTORY)


def test_multi_turn_import_keeps_fifo_identity_raw_records_and_original_bytes(
    tmp_path: Path,
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    first = [
        event(1, "r1", "user-message", sessionId="conversation", text="First prompt"),
        event(2, "r1", "summary", text="First answer"),
        event(3, "r1", "done", ok=True),
    ]
    second = [
        {
            **event(4, "r2", "user-message", sessionId="conversation", text="Second prompt"),
            "ts": "2020-01-01T00:00:00Z",
        },
        event(5, "r2", "command", command="pnpm test", outputTail="actual output", exitCode=0),
        event(6, "r2", "approval", decision=None, paths=["a.ts"]),
    ]
    diary(root, first, rotated=True)
    diary(root, second)
    original = files(root)
    report = migrate_legacy_diary(root, store)
    assert len(report["sessions"]) == 1 and report["sessions"][0]["outcome"] == "created"
    identifier = report["sessions"][0]["sessionId"]
    messages = TranscriptStore(store.root).snapshot(identifier)["messages"]
    assert [message["role"] for message in messages] == ["user", "assistant", "user", "assistant"]
    assert [message["parts"][0]["text"] for message in messages if message["role"] == "user"] == [
        "First prompt",
        "Second prompt",
    ]
    assert messages[1]["metadata"]["userMessageId"] == messages[0]["id"]
    assert messages[3]["metadata"]["userMessageId"] == messages[2]["id"]
    assert messages[1]["parts"][-1]["data"]["state"] == "completed"
    assert messages[3]["parts"][-1]["data"]["state"] == "interrupted"
    assert {part["type"] for message in messages for part in message["parts"]} <= {
        "text",
        "reasoning",
        "data-zoc-run",
    }
    assert store.snapshot(identifier)["runJournal"] == []
    provenance = json.loads((store.root / identifier / "legacy-diary.v1.json").read_bytes())
    assert provenance["records"] == first + second
    assert originals(root) == original
    archive = backups(root)
    receipt = provenance["sourceArchive"]
    manifest_bytes = (root / receipt["manifest"]).read_bytes()
    assert hashlib.sha256(manifest_bytes).hexdigest() == receipt["sha256"]
    manifest = json.loads(manifest_bytes)
    assert [source["source"] for source in manifest["sources"]] == [
        ".zocai/session_diary.jsonl.1",
        ".zocai/session_diary.jsonl",
    ]
    for source in manifest["sources"]:
        assert archive[source["blob"]] == original[source["source"]]
    migrated = files(store.root)
    assert (
        migrate_legacy_diary(root, TranscriptStore(store.root))["sessions"][0]["outcome"]
        == "already-imported"
    )
    assert files(store.root) == migrated and originals(root) == original
    assert backups(root) == archive


def test_duplicate_events_are_not_replayed_and_ambiguous_sequences_are_refused(
    tmp_path: Path,
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    repeated = event(1, "safe", "summary", text="One copy")
    diary(root, [repeated], rotated=True)
    diary(
        root,
        [
            repeated,
            event(2, "unsafe", "summary", text="one"),
            event(2, "unsafe", "summary", text="different"),
        ],
    )
    report = migrate_legacy_diary(root, store)
    assert report["conflictingRuns"] == ["unsafe"]
    messages = store.snapshot(report["sessions"][0]["sessionId"])["messages"]
    assert (
        sum(
            part.get("text", "").count("One copy")
            for message in messages
            for part in message["parts"]
        )
        == 1
    )
    assert len(store.load_sessions()) == 1


def test_unknown_session_identity_never_stitches_unrelated_runs_or_fabricates_prompts(
    tmp_path: Path,
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    diary(
        root,
        [
            event(1, "r1", "intent", text="Agent restatement"),
            event(2, "r2", "summary", text="Answer"),
        ],
    )
    report = migrate_legacy_diary(root, store)
    assert len(report["sessions"]) == 2
    for row in report["sessions"]:
        assert [message["role"] for message in store.snapshot(row["sessionId"])["messages"]] == [
            "assistant"
        ]


def test_deleted_imports_are_not_resurrected_and_new_source_does_not_erase_history(
    tmp_path: Path,
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    original = event(1, "r1", "summary", text="saved")
    diary(root, [original])
    identifier = migrate_legacy_diary(root, store)["sessions"][0]["sessionId"]
    before = files(store.root)
    diary(root, [original, event(2, "r1", "summary", text="later")])
    assert migrate_legacy_diary(root, store)["sessions"][0]["outcome"] == "source-changed"
    assert files(store.root) == before
    diary(root, [original])
    assert store.delete_session(identifier)
    assert migrate_legacy_diary(root, store)["sessions"][0]["outcome"] == "already-imported"
    assert store.load_sessions() == []


def test_existing_session_and_future_migration_ledgers_are_preserved(tmp_path: Path) -> None:
    root = tmp_path / "workspace"
    diary(root, [event(1, "r1", "summary", text="legacy")])
    identifier = migrate_legacy_diary(root, TranscriptStore(tmp_path / "scratch"))["sessions"][0][
        "sessionId"
    ]
    store = TranscriptStore(tmp_path / "sessions")
    store.save_session(Session(id=UUID(identifier), title="Existing", workspace_root=str(root)))
    original = files(store.root)
    assert migrate_legacy_diary(root, store)["sessions"][0]["outcome"] == "identity-conflict"
    assert files(store.root) == original
    ledger = store.root / ".legacy-diary-migrations.v1.json"
    ledger.write_text('{"schemaVersion":2,"sessions":{}}')
    before = ledger.read_bytes()
    with pytest.raises(TranscriptVersionError):
        migrate_legacy_diary(root, store)
    assert ledger.read_bytes() == before


def test_failed_staging_is_invisible_and_retry_creates_a_complete_session(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    diary(root, [event(1, "r1", "summary", text="history")])
    write = store._write_json

    def fail_metadata(path: Path, payload: Any) -> None:
        if path.name == "session.json":
            raise OSError("disk full")
        write(path, payload)

    monkeypatch.setattr(store, "_write_json", fail_metadata)
    with pytest.raises(OSError, match="disk full"):
        migrate_legacy_diary(root, store)
    assert store.load_sessions() == []
    assert not list(store.root.glob(".legacy-diary-stage-*"))
    monkeypatch.setattr(store, "_write_json", write)
    assert migrate_legacy_diary(root, store)["sessions"][0]["outcome"] == "created"


def test_torn_records_and_cancelled_runs_remain_inspectable_with_bounded_sources(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    path = diary(
        root, [event(1, "r1", "command", command="<stage:error_closed>", errorTag="cancelled")]
    )
    with path.open("ab") as handle:
        handle.write(b'{"torn":')
    report = migrate_legacy_diary(root, store)
    assert report["skippedRecords"] == 1
    message = store.snapshot(report["sessions"][0]["sessionId"])["messages"][0]
    assert message["parts"][-1]["data"]["state"] == "cancelled"
    monkeypatch.setattr("zocai_gateway.legacy_diary.MAX_SOURCE_BYTES", 32)
    with pytest.raises(LegacyDiaryMigrationError, match="migration limit"):
        migrate_legacy_diary(root, store)


def test_display_shortening_and_extreme_cursors_are_disclosed_without_losing_raw_records(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    # A summary exactly fills the allowance; the next record still needs a disclosure.
    prefix = "Imported legacy history.\nThe original user prompt was not recorded.\n"
    monkeypatch.setattr("zocai_gateway.legacy_diary.MAX_DISPLAY_CHARS", len(prefix) + 6)
    records = [
        event(2**53 - 2, "r1", "summary", text="12345"),
        event(1, "r1", "summary", text="omitted from display"),
        event(2**53 - 1, "unsafe", "summary", text="unrepresentable terminal cursor"),
    ]
    diary(root, records)
    report = migrate_legacy_diary(root, store)
    assert report["skippedRecords"] == 1
    identifier = report["sessions"][0]["sessionId"]
    message = store.snapshot(identifier)["messages"][0]
    text = "".join(part.get("text", "") for part in message["parts"])
    assert "shortened" in text and "omitted from display" not in text
    assert message["parts"][-1]["data"]["seq"] == 2**53 - 1
    provenance = json.loads((store.root / identifier / "legacy-diary.v1.json").read_bytes())
    assert provenance["records"] == records[:2]


def test_invalid_record_flood_and_special_files_are_refused_without_importing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    path = diary(root, [])
    path.write_bytes(b"invalid\n\ninvalid\n")
    monkeypatch.setattr("zocai_gateway.legacy_diary.MAX_RECORDS", 2)
    with pytest.raises(LegacyDiaryMigrationError, match="records"):
        migrate_legacy_diary(root, store)
    assert store.load_sessions() == []
    if hasattr(os, "mkfifo"):
        path.unlink()
        os.mkfifo(path)
        with pytest.raises(LegacyDiaryMigrationError, match="regular file"):
            migrate_legacy_diary(root, store)


def test_generation_replaced_after_read_is_refused_before_any_session_is_published(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    rotated = diary(root, [event(1, "r1", "summary", text="old")], rotated=True)
    diary(root, [event(2, "r1", "summary", text="current")])
    calls = 0

    source_names = backup_module._source_names

    def replace_generation(parent: int) -> list[str]:
        nonlocal calls
        calls += 1
        if calls == 2:
            rotated.write_text("{}\n")
        return source_names(parent)

    monkeypatch.setattr(backup_module, "_source_names", replace_generation)
    with pytest.raises(LegacyDiaryMigrationError, match="changed"):
        migrate_legacy_diary(root, store)
    assert store.load_sessions() == []


def test_partial_publication_failure_refreshes_sessions_and_retry_recovers_receipt(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    original = diary(root, [event(1, "r1", "summary", text="saved")]).read_bytes()
    app = create_app(workspace_root=root, transcripts=store, start_mcp=False)
    route = next(
        route.endpoint
        for route in app.routes
        if isinstance(route, APIRoute) and route.path == "/v1/sessions/migrate-legacy-diary"
    )
    write = store._write_json

    def fail_receipt(path: Path, payload: Any) -> None:
        if path.name == ".legacy-diary-migrations.v1.json":
            raise OSError("receipt unavailable")
        write(path, payload)

    monkeypatch.setattr(store, "_write_json", fail_receipt)
    with pytest.raises(HTTPException) as failure:
        run_migration_loop(route(LegacyDiaryMigrationRequest(workspace_root=str(root))))
    assert failure.value.status_code == 409
    listed = app.state.session_registry.list()
    assert len(listed) == 1
    identifier = str(listed[0].id)
    committed = files(store.root / identifier)
    monkeypatch.setattr(store, "_write_json", write)
    recovered = run_migration_loop(
        route(LegacyDiaryMigrationRequest(workspace_root=str(root)))
    ).model_dump(mode="json", by_alias=True)
    assert recovered["sessions"] == [{"sessionId": identifier, "outcome": "already-imported"}]
    assert files(store.root / identifier) == committed
    assert (root / ".zocai" / "session_diary.jsonl").read_bytes() == original
    assert app.state.run_registry.count() == 0


def test_mounted_migration_and_legacy_reads_follow_current_workspace_without_execution(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    first, second = tmp_path / "first", tmp_path / "second"
    diary(first, [event(1, "first", "summary", text="first")])
    diary(second, [event(1, "second", "summary", text="second")])
    store = TranscriptStore(tmp_path / "sessions")
    app = create_app(workspace_root=first, transcripts=store, start_mcp=False)
    original_resolve = WorkspaceBinder.resolve

    def current_workspace(binder: WorkspaceBinder) -> Any:
        return original_resolve(WorkspaceBinder(override=second))

    monkeypatch.setattr(WorkspaceBinder, "resolve", current_workspace)
    routes = {
        route.path: route.endpoint
        for route in app.routes
        if isinstance(route, APIRoute)
        and route.path in {"/v1/sessions/migrate-legacy-diary", "/v1/agent/diary", "/v1/agent/runs"}
    }
    with pytest.raises(HTTPException) as denied:
        asyncio.run(
            routes["/v1/sessions/migrate-legacy-diary"](
                LegacyDiaryMigrationRequest(workspace_root=str(first))
            )
        )
    assert denied.value.status_code == 409
    report = run_migration_loop(
        routes["/v1/sessions/migrate-legacy-diary"](
            LegacyDiaryMigrationRequest(workspace_root=str(second))
        )
    ).model_dump(mode="json", by_alias=True)
    assert len(report["sessions"]) == 1
    assert [
        entry["runId"] for entry in asyncio.run(routes["/v1/agent/diary"](run_id="second"))
    ] == ["second"]
    assert [entry["runId"] for entry in asyncio.run(routes["/v1/agent/runs"](limit=20))] == [
        "second"
    ]
    assert app.state.run_registry.count() == 0
    assert app.state.session_registry.get(report["sessions"][0]["sessionId"]) is not None


def test_migration_coalesces_after_cancellation_and_keeps_canonical_rows_live(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    diary(root, [event(1, "legacy", "summary", text="import me")])
    saved = Session(title="Saved", workspace_root=str(root))
    deleted = Session(title="Delete me", workspace_root=str(root))
    store.save_session(saved)
    store.save_session(deleted)
    app = create_app(workspace_root=root, transcripts=store, start_mcp=False)
    registry = app.state.session_registry
    routes = {
        route.path: route.endpoint
        for route in app.routes
        if isinstance(route, APIRoute)
        and (
            route.path == "/v1/sessions/migrate-legacy-diary"
            or (route.path == "/v1/sessions" and "GET" in route.methods)
        )
    }
    request = LegacyDiaryMigrationRequest(workspace_root=str(root))
    start, release = threading.Event(), threading.Event()
    scanning, publish = threading.Event(), threading.Event()
    calls: list[Path] = []
    load = store.load_sessions

    def delayed_migration(workspace: Path, store: TranscriptStore, **options: Any) -> Any:
        calls.append(workspace)
        start.set()
        assert release.wait(3)
        return migrate_legacy_diary(workspace, store, **options)

    def delayed_scan() -> list[Session]:
        rows = load()
        scanning.set()
        assert publish.wait(3)
        return rows

    monkeypatch.setattr("zocai_gateway.app.migrate_legacy_diary", delayed_migration)
    monkeypatch.setattr(store, "load_sessions", delayed_scan)

    async def check() -> None:
        migrate = routes["/v1/sessions/migrate-legacy-diary"]
        list_sessions = routes["/v1/sessions"]
        disconnected = asyncio.create_task(migrate(request))
        await wait_for_thread(start)
        assert {row.title for row in await list_sessions()} == {"Saved", "Delete me"}
        disconnected.cancel()
        with pytest.raises(asyncio.CancelledError):
            await disconnected
        first = asyncio.create_task(migrate(request))
        second = asyncio.create_task(migrate(request))
        await asyncio.sleep(0)
        release.set()
        await wait_for_thread(scanning)
        assert {row.title for row in await list_sessions()} == {"Saved", "Delete me"}
        registry.update(str(saved.id), UpdateSessionRequest(title="Renamed"))
        registry.delete(str(deleted.id))
        registry.create(
            CreateSessionRequest(title="New", workspace_root=str(root)),
            binder=WorkspaceBinder(override=root),
        )
        publish.set()
        first_report, second_report = await asyncio.gather(first, second)
        assert first_report == second_report
        assert len(first_report.sessions) == 1
        assert {row.title for row in await list_sessions()} == {
            "Imported legacy session",
            "Renamed",
            "New",
        }

    try:
        run_migration_loop(check())
    finally:
        release.set()
        publish.set()
    assert calls == [root]


def test_workspace_switch_rejects_previous_report_and_admits_only_the_new_root(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    first, second = tmp_path / "first", tmp_path / "second"
    diary(first, [event(1, "first", "summary", text="first")])
    diary(second, [event(1, "second", "summary", text="second")])
    store = TranscriptStore(tmp_path / "sessions")
    app = create_app(workspace_root=first, transcripts=store, start_mcp=False)
    route = next(
        route.endpoint
        for route in app.routes
        if isinstance(route, APIRoute) and route.path == "/v1/sessions/migrate-legacy-diary"
    )
    root = first
    resolve = WorkspaceBinder.resolve
    monkeypatch.setattr(
        WorkspaceBinder, "resolve", lambda _: resolve(WorkspaceBinder(override=root))
    )
    start, release = threading.Event(), threading.Event()
    calls: list[Path] = []

    def gated(workspace: Path, store: TranscriptStore, **options: Any) -> Any:
        calls.append(workspace)
        if workspace == first:
            start.set()
            assert release.wait(3)
        return migrate_legacy_diary(workspace, store, **options)

    monkeypatch.setattr("zocai_gateway.app.migrate_legacy_diary", gated)

    async def check() -> None:
        nonlocal root
        old = asyncio.create_task(route(LegacyDiaryMigrationRequest(workspace_root=str(first))))
        await wait_for_thread(start)
        root = second
        new = asyncio.create_task(route(LegacyDiaryMigrationRequest(workspace_root=str(second))))
        await asyncio.sleep(0)
        assert not new.done()
        assert calls == [first]
        release.set()
        with pytest.raises(HTTPException, match="workspace changed while importing"):
            await old
        report = await new
        assert len(report.sessions) == 1
        identifier = str(report.sessions[0].session_id)
        assert app.state.session_registry.get(identifier).workspace_root == str(second)

    try:
        run_migration_loop(check())
    finally:
        release.set()
    assert calls == [first, second]
    assert {session.workspace_root for session in store.load_sessions()} == {
        str(first),
        str(second),
    }


def test_migration_rejects_workspace_redirected_before_worker_starts(tmp_path: Path) -> None:
    selected, other = tmp_path / "selected", tmp_path / "other"
    diary(other, [event(1, "other", "summary", text="other")])
    selected.symlink_to(other, target_is_directory=True)
    store = TranscriptStore(tmp_path / "sessions")

    with pytest.raises(LegacyDiaryMigrationError, match="workspace directory changed"):
        migrate_legacy_diary(selected, store, expected_workspace=selected)

    assert store.load_sessions() == []
    assert backups(other) == {}


def test_complete_bytes_survive_invalid_duplicate_conflicting_and_rotated_sources(
    tmp_path: Path,
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    accepted = event(1, "safe", "summary", text="accepted")
    repeated = json.dumps(accepted).encode()
    first = diary(root, [], rotated=True)
    first.write_bytes(b"\r\n\xff\xfe\n" + repeated + b"\r\n")
    live = diary(root, [])
    live.write_bytes(
        repeated
        + b"\n"
        + json.dumps(event(2, "conflict", "summary", text="one")).encode()
        + b"\n"
        + json.dumps(event(2, "conflict", "summary", text="two")).encode()
        + b"\n"
        + b'{"seq":false}\n{"torn":'
    )
    original = originals(root)
    source_stats = {name: (root / name).stat() for name in original}
    report = migrate_legacy_diary(root, store)
    assert report["skippedRecords"] == 3 and report["conflictingRuns"] == ["conflict"]
    assert len(report["sessions"]) == 1
    identifier = report["sessions"][0]["sessionId"]
    provenance = json.loads((store.root / identifier / "legacy-diary.v1.json").read_bytes())
    assert provenance["records"] == [accepted]
    manifest_path = root / provenance["sourceArchive"]["manifest"]
    manifest = json.loads(manifest_path.read_bytes())
    assert manifest["schemaVersion"] == 1 and manifest["workspaceRoot"] == str(root)
    assert [source["source"] for source in manifest["sources"]] == [
        ".zocai/session_diary.jsonl.1",
        ".zocai/session_diary.jsonl",
    ]
    archive_root = manifest_path.parent
    for source in manifest["sources"]:
        blob = archive_root / source["blob"]
        data = original[source["source"]]
        record = source_stats[source["source"]]
        assert blob.read_bytes() == data
        assert source["sha256"] == hashlib.sha256(data).hexdigest()
        assert source["bytes"] == len(data)
        assert source["sourceIdentity"] == {
            "device": record.st_dev,
            "inode": record.st_ino,
            "bytes": record.st_size,
            "mtimeNs": record.st_mtime_ns,
            "ctimeNs": record.st_ctime_ns,
        }
        assert stat.S_IMODE(blob.stat().st_mode) == 0o400
    saved = backups(root)
    assert originals(root) == original
    first.unlink()
    live.replace(first)
    diary(root, [event(1, "later", "summary", text="new generation")])
    migrate_legacy_diary(root, store)
    for name, data in saved.items():
        assert (archive_root / name).read_bytes() == data
    assert json.loads((store.root / identifier / "legacy-diary.v1.json").read_bytes()) == provenance


@pytest.mark.parametrize("data", [b"", b'\r\n\xff\n{"torn":'])
def test_zero_importable_records_still_archive_exact_generation_bytes(
    tmp_path: Path, data: bytes
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    source = diary(root, [])
    source.write_bytes(data)
    report = migrate_legacy_diary(root, store)
    assert report["sessions"] == [] and store.load_sessions() == []
    archive_root = root / ".zocai" / backup_module.BACKUP_DIRECTORY
    manifest = json.loads(next(archive_root.glob("generation-*.v1.json")).read_bytes())
    assert (archive_root / manifest["sources"][0]["blob"]).read_bytes() == data
    saved = backups(root)
    migrate_legacy_diary(root, store)
    assert backups(root) == saved and source.read_bytes() == data


def test_workspace_without_diaries_does_not_create_archives(tmp_path: Path) -> None:
    root = tmp_path / "workspace"
    root.mkdir()
    store = TranscriptStore(tmp_path / "sessions")
    assert migrate_legacy_diary(root, store)["sessions"] == []
    assert not (root / ".zocai").exists()
    (root / ".zocai").mkdir()
    assert migrate_legacy_diary(root, store)["sessions"] == []
    assert not (root / ".zocai" / backup_module.BACKUP_DIRECTORY).exists()


@pytest.mark.parametrize("target", ["blob", "manifest"])
def test_corrupt_existing_archives_fail_before_import_and_are_never_overwritten(
    tmp_path: Path, target: str
) -> None:
    root = tmp_path / "workspace"
    diary(root, [event(1, "r1", "summary", text="saved")])
    migrate_legacy_diary(root, TranscriptStore(tmp_path / "first"))
    archive_root = root / ".zocai" / backup_module.BACKUP_DIRECTORY
    path = next(archive_root.glob("raw-*" if target == "blob" else "generation-*"))
    path.chmod(0o600)
    data = path.read_bytes()
    damaged = bytes([data[0] ^ 1]) + data[1:]
    path.write_bytes(damaged)
    before = backups(root)
    store = TranscriptStore(tmp_path / "fresh")
    with pytest.raises(LegacyDiaryMigrationError, match="backup"):
        migrate_legacy_diary(root, store)
    assert backups(root) == before and path.read_bytes() == damaged
    assert store.load_sessions() == []
    assert not (store.root / ".legacy-diary-migrations.v1.json").exists()


@pytest.mark.parametrize("target", ["parent", "directory", "source", "blob", "manifest"])
def test_symlink_sources_and_archives_cannot_write_outside_workspace(
    tmp_path: Path, target: str
) -> None:
    root = tmp_path / "workspace"
    source = diary(root, [event(1, "r1", "summary", text="saved")])
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "sentinel").write_bytes(b"unchanged")
    if target in {"blob", "manifest"}:
        migrate_legacy_diary(root, TranscriptStore(tmp_path / "first"))
        archive_root = root / ".zocai" / backup_module.BACKUP_DIRECTORY
        path = next(archive_root.glob("raw-*" if target == "blob" else "generation-*"))
        external = outside / path.name
        external.write_bytes(path.read_bytes())
        path.unlink()
        path.symlink_to(external)
    elif target == "source":
        external = outside / source.name
        external.write_bytes(source.read_bytes())
        source.unlink()
        source.symlink_to(external)
    elif target == "directory":
        (root / ".zocai" / backup_module.BACKUP_DIRECTORY).symlink_to(
            outside, target_is_directory=True
        )
    else:
        source.parent.rename(root / ".original-zocai")
        (root / ".zocai").symlink_to(outside, target_is_directory=True)
    unchanged = files(outside)
    store = TranscriptStore(tmp_path / "fresh")
    with pytest.raises(LegacyDiaryMigrationError):
        migrate_legacy_diary(root, store)
    assert files(outside) == unchanged and store.load_sessions() == []


@pytest.mark.parametrize("mutation", ["source", "blob", "manifest", "parent", "ancestor"])
def test_mutation_during_session_staging_is_refused_before_canonical_publication(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mutation: str
) -> None:
    root = tmp_path / "container" / "workspace"
    source = diary(root, [event(1, "r1", "summary", text="saved")])
    store = TranscriptStore(tmp_path / "sessions")
    original = source.read_bytes()
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "sentinel").write_bytes(b"unchanged")
    write = store._write_json
    mutated = False

    def change_after_staging(path: Path, payload: Any) -> None:
        nonlocal mutated
        write(path, payload)
        if path.name != "session.json" or mutated:
            return
        mutated = True
        if mutation == "source":
            before = source.stat()
            source.write_bytes(original.replace(b"saved", b"other"))
            os.utime(source, ns=(before.st_atime_ns, before.st_mtime_ns))
        elif mutation in {"blob", "manifest"}:
            archive_root = root / ".zocai" / backup_module.BACKUP_DIRECTORY
            archive_path = next(
                archive_root.glob("raw-*" if mutation == "blob" else "generation-*")
            )
            before = archive_path.stat()
            archive_path.chmod(0o600)
            data = archive_path.read_bytes()
            archive_path.write_bytes(bytes([data[0] ^ 1]) + data[1:])
            os.utime(archive_path, ns=(before.st_atime_ns, before.st_mtime_ns))
        elif mutation == "parent":
            source.parent.rename(root / ".original-zocai")
            (root / ".zocai").symlink_to(outside, target_is_directory=True)
        else:
            root.parent.rename(tmp_path / "original-container")
            (tmp_path / "container").symlink_to(outside, target_is_directory=True)

    monkeypatch.setattr(store, "_write_json", change_after_staging)
    unchanged = files(outside)
    with pytest.raises(LegacyDiaryMigrationError):
        migrate_legacy_diary(root, store)
    assert mutated and store.load_sessions() == [] and files(outside) == unchanged
    assert not list(store.root.glob(".legacy-diary-stage-*"))
    assert not (store.root / ".legacy-diary-migrations.v1.json").exists()


@pytest.mark.parametrize("bound", ["source", "record", "cr-record", "line-count"])
def test_bounds_refuse_before_creating_backups_or_importing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, bound: str
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    source = diary(root, [])
    if bound == "source":
        source.write_bytes(b"unbounded")
        monkeypatch.setattr("zocai_gateway.legacy_diary.MAX_SOURCE_BYTES", 8)
    elif bound in {"record", "cr-record"}:
        source.write_bytes(b" " * 9 + b"\r\n" if bound == "record" else b"\r" * 64 + b"\n")
        monkeypatch.setattr("zocai_gateway.legacy_diary.MAX_RECORD_BYTES", 8)
    else:
        source.write_bytes(b"\ninvalid\n\n")
        monkeypatch.setattr("zocai_gateway.legacy_diary.MAX_RECORDS", 2)
    unchanged = source.read_bytes()
    with pytest.raises(LegacyDiaryMigrationError):
        migrate_legacy_diary(root, store)
    assert source.read_bytes() == unchanged and store.load_sessions() == []
    assert not (root / ".zocai" / backup_module.BACKUP_DIRECTORY).exists()


@pytest.mark.parametrize(
    "phase",
    [
        "blob-write",
        "blob-short-write",
        "blob-fsync",
        "blob-link",
        "blob-directory-fsync",
        "manifest-write",
        "manifest-fsync",
        "manifest-link",
        "manifest-directory-fsync",
    ],
)
def test_archive_failure_prevents_import_and_retry_verifies_complete_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, phase: str
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    source = diary(root, [event(1, "r1", "summary", text="history")])
    original = source.read_bytes()
    original_publish = backup_module._publish_file
    original_fdopen, original_fsync, original_link = os.fdopen, os.fsync, os.link
    current: str | None = None
    failed = False

    def publish(
        directory: int, name: str, data: bytes, guard: Callable[[], None]
    ) -> tuple[int, int, int, int, int]:
        nonlocal current
        current = "blob" if name.startswith("raw-") else "manifest"
        try:
            return original_publish(directory, name, data, guard)
        finally:
            current = None

    class FaultyWrite:
        def __init__(self, handle: Any) -> None:
            self.handle = handle

        def __enter__(self) -> FaultyWrite:
            return self

        def __exit__(self, *args: Any) -> None:
            self.handle.close()

        def __getattr__(self, name: str) -> Any:
            return getattr(self.handle, name)

        def write(self, data: bytes) -> int:
            nonlocal failed
            failed = True
            if phase.endswith("short-write"):
                return int(self.handle.write(data)) - 1
            raise OSError("injected backup write failure")

    def fdopen(fd: int, mode: str, *args: Any, **kwargs: Any) -> Any:
        handle = original_fdopen(fd, mode, *args, **kwargs)
        if mode == "wb" and phase in {f"{current}-write", f"{current}-short-write"}:
            return FaultyWrite(handle)
        return handle

    def fsync(fd: int) -> None:
        nonlocal failed
        is_directory = stat.S_ISDIR(os.fstat(fd).st_mode)
        if phase == f"{current}-{'directory-fsync' if is_directory else 'fsync'}":
            failed = True
            raise OSError("injected backup fsync failure")
        original_fsync(fd)

    def link(*args: Any, **kwargs: Any) -> None:
        nonlocal failed
        if phase == f"{current}-link":
            failed = True
            raise OSError("injected backup link failure")
        original_link(*args, **kwargs)

    monkeypatch.setattr(backup_module, "_publish_file", publish)
    monkeypatch.setattr(os, "fdopen", fdopen)
    monkeypatch.setattr(os, "fsync", fsync)
    monkeypatch.setattr(os, "link", link)
    with pytest.raises(LegacyDiaryMigrationError):
        migrate_legacy_diary(root, store)
    assert failed and store.load_sessions() == [] and source.read_bytes() == original
    archive_root = root / ".zocai" / backup_module.BACKUP_DIRECTORY
    assert not list(archive_root.glob(".stage-*"))
    assert not (store.root / ".legacy-diary-migrations.v1.json").exists()
    monkeypatch.undo()
    assert migrate_legacy_diary(root, store)["sessions"][0]["outcome"] == "created"
    manifest = json.loads(next(archive_root.glob("generation-*.v1.json")).read_bytes())
    assert (archive_root / manifest["sources"][0]["blob"]).read_bytes() == original


def test_replaced_staging_entry_is_preserved_and_cannot_be_published(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    diary(root, [event(1, "r1", "summary", text="history")])
    original_fsync = os.fsync
    replaced: Path | None = None

    def replace_staging(fd: int) -> None:
        nonlocal replaced
        path = Path(os.readlink(f"/proc/self/fd/{fd}"))
        if replaced is None and path.name.startswith(".stage-"):
            path.rename(path.with_name("preserved-owned-stage"))
            path.write_bytes(b"unowned replacement must survive cleanup")
            replaced = path
        original_fsync(fd)

    monkeypatch.setattr(os, "fsync", replace_staging)
    with pytest.raises(LegacyDiaryMigrationError, match="staging entry changed"):
        migrate_legacy_diary(root, store)
    assert (
        replaced is not None
        and replaced.read_bytes() == b"unowned replacement must survive cleanup"
    )
    assert store.load_sessions() == []
    assert not list(replaced.parent.glob("raw-*"))
    assert not list(replaced.parent.glob("generation-*"))


def test_archive_hash_reads_are_bounded_once_per_generation_and_retry(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    diary(root, [event(1, f"r{index}", "summary", text="history") for index in range(20)])
    verify_file = backup_module._verify_file
    verified: list[str] = []

    def record_verification(
        directory: int, name: str, data: bytes
    ) -> tuple[int, int, int, int, int]:
        verified.append(name)
        return verify_file(directory, name, data)

    monkeypatch.setattr(backup_module, "_verify_file", record_verification)
    assert len(migrate_legacy_diary(root, store)["sessions"]) == 20
    assert len(verified) == 2 and sum(name.startswith("raw-") for name in verified) == 1
    saved = backups(root)
    assert {row["outcome"] for row in migrate_legacy_diary(root, store)["sessions"]} == {
        "already-imported"
    }
    assert len(verified) == 4 and backups(root) == saved


def test_mounted_backup_failure_is_visible_and_cannot_admit_runtime_execution(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    diary(root, [event(1, "r1", "approval", decision=None)])
    app = create_app(workspace_root=root, transcripts=store, start_mcp=False)
    route = next(
        route.endpoint
        for route in app.routes
        if isinstance(route, APIRoute) and route.path == "/v1/sessions/migrate-legacy-diary"
    )

    def unavailable(*args: Any, **kwargs: Any) -> Any:
        raise backup_module.LegacyDiaryBackupError("backup unavailable")

    monkeypatch.setattr("zocai_gateway.legacy_diary.archive_source_snapshot", unavailable)
    with pytest.raises(HTTPException) as failure:
        run_migration_loop(route(LegacyDiaryMigrationRequest(workspace_root=str(root))))
    assert failure.value.status_code == 409 and "backup unavailable" in str(failure.value.detail)
    assert app.state.run_registry.count() == 0 and app.state.session_registry.list() == []
    assert store.load_sessions() == []


def test_parsed_only_previous_migration_provenance_is_preserved_on_retry(tmp_path: Path) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    diary(root, [event(1, "r1", "summary", text="saved")])
    identifier = migrate_legacy_diary(root, store)["sessions"][0]["sessionId"]
    marker = store.root / identifier / "legacy-diary.v1.json"
    provenance = json.loads(marker.read_bytes())
    del provenance["sourceArchive"]
    marker.write_bytes(json.dumps(provenance).encode())
    before = files(store.root)
    report = migrate_legacy_diary(root, TranscriptStore(store.root))
    assert report["sessions"] == [{"sessionId": identifier, "outcome": "already-imported"}]
    assert files(store.root) == before
    # A session published before its receipt is recovered without rewriting the old marker.
    (store.root / ".legacy-diary-migrations.v1.json").unlink()
    marker_bytes = marker.read_bytes()
    assert migrate_legacy_diary(root, store)["sessions"][0]["outcome"] == "already-imported"
    assert marker.read_bytes() == marker_bytes


@pytest.mark.parametrize("mutation", ["source", "backup-directory", "parent-directory"])
def test_mutation_during_archive_is_refused_without_outside_writes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, mutation: str
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    source = diary(root, [event(1, "r1", "summary", text="saved")])
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "sentinel").write_bytes(b"unchanged")
    original_publish = backup_module._publish_file
    changed = False

    def mutate(
        directory: int, name: str, data: bytes, guard: Callable[[], None]
    ) -> tuple[int, int, int, int, int]:
        nonlocal changed
        if not changed:
            changed = True
            if mutation == "source":
                source.write_bytes(source.read_bytes().replace(b"saved", b"other"))
            elif mutation == "backup-directory":
                path = source.parent / backup_module.BACKUP_DIRECTORY
                path.rename(source.parent / "preserved-backup-directory")
                path.symlink_to(outside, target_is_directory=True)
            else:
                source.parent.rename(root / "preserved-diary-directory")
                (root / ".zocai").symlink_to(outside, target_is_directory=True)
        return original_publish(directory, name, data, guard)

    monkeypatch.setattr(backup_module, "_publish_file", mutate)
    unchanged = files(outside)
    with pytest.raises(LegacyDiaryMigrationError):
        migrate_legacy_diary(root, store)
    assert changed and store.load_sessions() == [] and files(outside) == unchanged
    assert not list(root.rglob("raw-*")) and not list(root.rglob("generation-*"))


def test_verified_blob_mutation_blocks_manifest_even_with_no_importable_records(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, store = tmp_path / "workspace", TranscriptStore(tmp_path / "sessions")
    source = diary(root, [])
    source.write_bytes(b"invalid source bytes\n")
    publish = backup_module._publish_file
    mutated = False

    def change_verified_blob(
        directory: int, name: str, data: bytes, guard: Callable[[], None]
    ) -> tuple[int, int, int, int, int]:
        nonlocal mutated
        if name.startswith("generation-"):
            blob = next((source.parent / backup_module.BACKUP_DIRECTORY).glob("raw-*"))
            blob.chmod(0o600)
            blob.write_bytes(b"different same length" + b"\n")
            mutated = True
        return publish(directory, name, data, guard)

    monkeypatch.setattr(backup_module, "_publish_file", change_verified_blob)
    with pytest.raises(LegacyDiaryMigrationError, match="backup changed"):
        migrate_legacy_diary(root, store)
    assert mutated and store.load_sessions() == []
    assert not list((source.parent / backup_module.BACKUP_DIRECTORY).glob("generation-*"))
