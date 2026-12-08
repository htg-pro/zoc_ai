"""Task durability and conflict guards, without listening on sockets."""

import asyncio
import os
from collections.abc import Callable
from concurrent.futures import ThreadPoolExecutor
from datetime import UTC, datetime, timedelta
from pathlib import Path
from typing import Any
from uuid import UUID

import pytest
from fastapi import HTTPException
from shared_schema.models import Session, SessionStatus
from shared_schema.task_contracts import (
    TaskAttempt,
    TaskCreateRequest,
    TaskModel,
    TaskResultEvidence,
    TaskResultReceipt,
    TaskUsage,
)
from zocai_gateway.routes.tasks import create_task_router
from zocai_gateway.task_board import TaskBoardStore, TaskConflict, TaskCorruption


@pytest.fixture
def board(tmp_path: Path) -> tuple[TaskBoardStore, str]:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    return TaskBoardStore(tmp_path / "tasks"), str(workspace)


def request(**fields: object) -> TaskCreateRequest:
    return TaskCreateRequest.model_validate(
        {
            "expectedRevision": 0,
            "title": "Fix parser",
            "prompt": "Inspect and fix the parser",
            "workflow": "bugfix",
            "model": {"provider": "local", "modelId": "test"},
            "verificationPrompt": "Run parser tests",
            **fields,
        }
    )


def test_task_is_durable_scoped_and_preserves_workflow(
    board: tuple[TaskBoardStore, str], tmp_path: Path
) -> None:
    store, root = board
    created = store.create(root, "session", request())
    task = created.tasks[0]
    assert task.workflow == "bugfix" and task.status == "planned"
    assert TaskBoardStore(store.root).snapshot(root, "session") == created
    assert store.snapshot(root, "other").tasks == []
    other = tmp_path / "other"
    other.mkdir()
    assert store.snapshot(str(other), "session").tasks == []


def test_concurrent_creates_have_one_atomic_winner(board: tuple[TaskBoardStore, str]) -> None:
    store, root = board

    def create() -> str:
        try:
            TaskBoardStore(store.root).create(root, "session", request())
            return "saved"
        except TaskConflict:
            return "conflict"

    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(lambda _: create(), range(2)))
    assert sorted(results) == ["conflict", "saved"]
    assert store.snapshot(root, "session").revision == 1


def test_checkpoint_guards_identity_definition_usage_and_settled_attempts(
    board: tuple[TaskBoardStore, str],
) -> None:
    store, root = board
    task = store.create(root, "session", request()).tasks[0]
    altered = task.model_copy(deep=True)
    altered.model = TaskModel(provider="cloud", model_id="different")
    with pytest.raises(ValueError, match="definition"):
        store.checkpoint(root, "session", 0, altered)
    task.attempts.append(
        TaskAttempt(
            run_id="run_1",
            parent_run_id=task.id,
            phase="execute",
            state="running",
            started_at="2026-01-01T00:00:00Z",
        )
    )
    task.status = "running"
    task = store.checkpoint(root, "session", 0, task).tasks[0]
    with pytest.raises(TaskConflict):
        store.checkpoint(root, "session", 0, task)
    task.attempts[0].state = "completed"
    task.usage = TaskUsage(iterations=1, steps=4, input_tokens=50, output_tokens=20)
    task.status = "needs-review"
    task = store.checkpoint(root, "session", task.revision, task).tasks[0]
    changed = task.model_copy(deep=True)
    changed.attempts[0].summary = "rewritten"
    with pytest.raises(ValueError, match="settled"):
        store.checkpoint(root, "session", changed.revision, changed)
    task.usage.input_tokens = 0
    with pytest.raises(ValueError, match="decrease"):
        store.checkpoint(root, "session", task.revision, task)


def test_writing_task_never_repeats_write_attempt(board: tuple[TaskBoardStore, str]) -> None:
    store, root = board
    task = store.create(root, "session", request(access="write")).tasks[0]
    task.attempts = [
        TaskAttempt(run_id=f"r_{i}", phase="execute", state="completed", started_at="now")
        for i in range(2)
    ]
    with pytest.raises(ValueError, match="repeat"):
        store.checkpoint(root, "session", 0, task)


def test_staged_task_guards_order_and_preserves_legacy_definition(
    board: tuple[TaskBoardStore, str],
) -> None:
    store, root = board
    legacy = store.create(root, "legacy", request(access="write")).tasks[0]
    assert "staged" not in legacy.model_dump(by_alias=True)
    with pytest.raises(ValueError, match="writing task with at least four steps"):
        request(access="read", staged=True)
    with pytest.raises(ValueError, match="writing task with at least four steps"):
        request(access="write", staged=True, budget={"maxSteps": 3})
    task = store.create(root, "session", request(access="write", staged=True)).tasks[0]
    assert task.staged is True
    changed = task.model_copy(update={"staged": None})
    with pytest.raises(ValueError, match="definition"):
        store.checkpoint(root, "session", 0, changed)

    reservation = TaskUsage(steps=2, input_tokens=4000, output_tokens=500, elapsed_ms=5000)
    plan = TaskAttempt(
        run_id="planner",
        parent_run_id=task.id,
        phase="plan",
        state="running",
        started_at="now",
        reservation=reservation,
    )
    task.status = "running"
    task.attempts = [plan.model_copy(update={"phase": "research"})]
    with pytest.raises(ValueError, match="saved workflow order"):
        store.checkpoint(root, "session", 0, task)
    task.attempts = [plan.model_copy(update={"phase": "execute"})]
    with pytest.raises(ValueError, match="completed planning stages"):
        store.checkpoint(root, "session", 0, task)
    task.attempts = [plan]
    task = store.checkpoint(root, "session", 0, task).tasks[0]
    task.attempts[0].state = "completed"
    task.attempts[0].summary = "Check the parser entry points."
    task.attempts[0].result_evidence = TaskResultEvidence(declared_complete=True)
    task.status = "paused"
    task = store.checkpoint(root, "session", task.revision, task).tasks[0]

    research = plan.model_copy(update={"run_id": "researcher", "phase": "research"})
    task.status = "running"
    task.attempts.append(research)
    saved = store.checkpoint(root, "session", task.revision, task)
    assert TaskBoardStore(store.root).snapshot(root, "session") == saved


def test_actual_read_evidence_survives_reopen_and_is_bounded(
    board: tuple[TaskBoardStore, str],
) -> None:
    store, root = board
    task = store.create(root, "session", request()).tasks[0]
    receipt = TaskResultReceipt(
        tool_call_id="read-1",
        tool_name="workspace_read",
        kind="read",
        target="parser.py",
        source_hash="digest",
        passed=True,
    )
    task.attempts.append(
        TaskAttempt(
            run_id="read-run",
            phase="execute",
            state="completed",
            started_at="now",
            summary="Reviewed parser source",
            result_evidence=TaskResultEvidence(declared_complete=True, receipts=[receipt]),
        )
    )
    task.status = "needs-review"
    saved = store.checkpoint(root, "session", 0, task)
    reopened = TaskBoardStore(store.root).snapshot(root, "session")
    assert reopened == saved
    evidence = reopened.tasks[0].attempts[0].result_evidence
    assert evidence is not None and evidence.declared_complete
    assert evidence.receipts[0].source_hash == "digest"
    with pytest.raises(ValueError):
        TaskResultEvidence(receipts=[receipt] * 101)
    with pytest.raises(ValueError):
        TaskResultEvidence.model_validate({"declaredComplete": True, "approved": True})


def test_cancelled_task_can_only_finish_existing_attempt(board: tuple[TaskBoardStore, str]) -> None:
    store, root = board
    task = store.create(root, "session", request()).tasks[0]
    task.attempts.append(
        TaskAttempt(run_id="r", phase="execute", state="running", started_at="now")
    )
    task.status = "cancelled"
    task = store.checkpoint(root, "session", 0, task).tasks[0]
    task.attempts[0].state = "cancelled"
    task = store.checkpoint(root, "session", task.revision, task).tasks[0]
    task.status = "running"
    with pytest.raises(TaskConflict, match="finished"):
        store.checkpoint(root, "session", task.revision, task)


def test_schedules_are_future_zoned_and_cannot_replay(board: tuple[TaskBoardStore, str]) -> None:
    store, root = board
    for due in ["not a time", "2020-01-01T00:00:00Z", "2099-01-01T00:00:00"]:
        with pytest.raises(ValueError, match="future"):
            store.create(root, "session", request(dueAt=due))
    due = (datetime.now(UTC) + timedelta(days=1)).isoformat()
    task = store.create(root, "session", request(dueAt=due)).tasks[0]
    assert task.schedule and task.schedule.execution == "application-only"
    task.schedule.status = "missed"
    task = store.checkpoint(root, "session", 0, task).tasks[0]
    assert task.schedule
    task.schedule.status = "pending"
    with pytest.raises(ValueError, match="replay"):
        store.checkpoint(root, "session", task.revision, task)


def test_due_sessions_restore_persisted_work_and_skip_corrupt_or_missing_boards(
    board: tuple[TaskBoardStore, str], tmp_path: Path
) -> None:
    store, root = board
    now = datetime.now(UTC)
    due = (now + timedelta(minutes=1)).isoformat()
    future = (now + timedelta(days=1)).isoformat()
    for session, time in [("due", due), ("future", future), ("broken", due)]:
        store.create(root, session, request(dueAt=time))
    with store.transaction(root, "broken") as path:
        path.write_bytes(b"bad board")
    paths = set(store.root.iterdir())
    reopened = TaskBoardStore(store.root)
    assert reopened.due_sessions(
        root, ["missing", "broken", "future", "due"], now + timedelta(minutes=2)
    ) == ["due"]
    assert set(store.root.iterdir()) == paths
    with store.transaction(root, "broken") as path:
        assert path.read_bytes() == b"bad board"
    other = tmp_path / "other"
    other.mkdir()
    assert reopened.due_sessions(str(other), ["due"], now + timedelta(minutes=2)) == []


@pytest.mark.skipif(not hasattr(os, "mkfifo"), reason="POSIX FIFO")
def test_schedule_discovery_refuses_special_board_without_waiting(
    board: tuple[TaskBoardStore, str],
) -> None:
    store, root = board
    with store.transaction(root, "invalid") as path:
        os.mkfifo(path)
    assert store.due_sessions(root, ["invalid"], datetime.now(UTC)) == []
    with pytest.raises(TaskCorruption, match="unreadable"):
        store.snapshot(root, "invalid")


def test_due_route_pages_only_open_sessions_in_the_selected_workspace(
    board: tuple[TaskBoardStore, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    store, root = board
    sessions = [
        Session(id=UUID(int=index), title="Fixture", workspace_root=root) for index in range(1, 35)
    ]
    sessions[0].status = SessionStatus.closed
    sessions[1].workspace_root = "/other"
    sessions.append(Session(id=UUID(int=35), title="Next page", workspace_root=root))
    observed: list[list[str]] = []

    def due(workspace: str, ids: list[str], now: datetime) -> list[str]:
        assert workspace == root and now.tzinfo is not None
        observed.append(ids)
        return ids

    async def inline(function: Callable[..., Any], *args: Any) -> Any:
        return function(*args)

    monkeypatch.setattr(store, "due_sessions", due)
    monkeypatch.setattr(asyncio, "to_thread", inline)
    router = create_task_router(store, lambda _: None, lambda: sessions, lambda: root)
    endpoint = next(
        route.endpoint for route in router.routes if route.path == "/v1/tasks/due-sessions"
    )

    def call(workspace: str, cursor: UUID | None = None) -> Any:
        coro = endpoint(workspace, cursor)
        with pytest.raises(StopIteration) as completed:
            coro.send(None)
        return completed.value.value

    with pytest.raises(HTTPException) as foreign:
        call("/other")
    assert foreign.value.status_code == 409 and not observed
    assert call(root) == {
        "sessions": [str(s.id) for s in sessions[2:34]],
        "next": str(UUID(int=34)),
    }
    assert call(root, UUID(int=34)) == {"sessions": [str(UUID(int=35))], "next": None}


def test_corrupt_or_symlink_storage_is_preserved(
    board: tuple[TaskBoardStore, str], tmp_path: Path
) -> None:
    store, root = board
    store.create(root, "session", request())
    path = next(store.root.glob("*/board.json"))
    path.write_text('{"schemaVersion": 999}')
    before = path.read_bytes()
    with pytest.raises(TaskCorruption):
        store.create(root, "session", request(expectedRevision=1))
    assert path.read_bytes() == before
    path.unlink()
    external = tmp_path / "external.json"
    external.write_text("private")
    path.symlink_to(external)
    with pytest.raises(TaskCorruption):
        store.snapshot(root, "session")
    assert external.read_text() == "private"


def test_closed_schema_rejects_authority_and_excessive_budgets() -> None:
    with pytest.raises(ValueError):
        request(approved=True)
    for budget in [
        {"maxSteps": 101},
        {"maxIterations": 9},
        {"maxTokens": 200001},
        {"maxElapsedMs": 3600001},
    ]:
        with pytest.raises(ValueError):
            request(budget=budget)
