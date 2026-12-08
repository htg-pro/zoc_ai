"""Durable task definitions and checkpoints scoped to an admitted session."""

import asyncio
from collections.abc import Callable
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import UUID

from fastapi import APIRouter, Depends, HTTPException
from shared_schema.models import Session, SessionStatus
from shared_schema.task_contracts import TaskBoard, TaskCheckpointRequest, TaskCreateRequest

from zocai_gateway.auth import require_admission
from zocai_gateway.task_board import TaskBoardStore, TaskConflict, TaskCorruption


def create_task_router(
    store: TaskBoardStore,
    resolve_session: Callable[[str], Session | None],
    list_sessions: Callable[[], list[Session]],
    active_root: Callable[[], str | None],
) -> APIRouter:
    router = APIRouter(dependencies=[Depends(require_admission)])
    tasks = "/v1/sessions/{session_id}/tasks"

    def root(session_id: str, expected: str | None = None) -> str:
        session = resolve_session(session_id)
        if session is None:
            raise HTTPException(
                404, detail={"code": "unknown_session", "message": "The session no longer exists."}
            )
        current = active_root()
        session_root = Path(session.workspace_root).resolve()
        if current != str(session_root) or (
            expected is not None and session_root != Path(expected).resolve()
        ):
            raise HTTPException(
                409,
                detail={
                    "code": "task_scope_mismatch",
                    "message": "The session belongs to a different workspace.",
                },
            )
        return str(session_root)

    async def call(function: Callable[..., Any], *args: Any) -> Any:
        try:
            return await asyncio.to_thread(function, *args)
        except TaskConflict as exc:
            raise HTTPException(
                409, detail={"code": "task_revision_conflict", "message": str(exc)}
            ) from exc
        except KeyError as exc:
            raise HTTPException(
                404, detail={"code": "task_not_found", "message": str(exc.args[0])}
            ) from exc
        except ValueError as exc:
            raise HTTPException(422, detail={"code": "invalid_task", "message": str(exc)}) from exc
        except (TaskCorruption, OSError) as exc:
            raise HTTPException(
                503, detail={"code": "task_storage_unavailable", "message": str(exc)}
            ) from exc

    @router.get("/v1/tasks/due-sessions")
    async def due_sessions(
        expectedWorkspaceRoot: str, after: UUID | None = None
    ) -> dict[str, list[str] | str | None]:
        workspace = active_root()
        if workspace is None or workspace != expectedWorkspaceRoot:
            raise HTTPException(
                409,
                detail={
                    "code": "task_scope_mismatch",
                    "message": "The active workspace changed before scanning schedules.",
                },
            )
        cursor = str(after) if after is not None else ""
        candidates = sorted(
            str(session.id)
            for session in list_sessions()
            if session.workspace_root == workspace
            and session.status != SessionStatus.closed
            and str(session.id) > cursor
        )
        page = candidates[:32]
        return {
            "sessions": await call(store.due_sessions, workspace, page, datetime.now(UTC)),
            "next": page[-1] if len(candidates) > len(page) else None,
        }

    @router.get(tasks, response_model=TaskBoard)
    async def snapshot(session_id: str, expectedWorkspaceRoot: str | None = None) -> Any:
        return await call(store.snapshot, root(session_id, expectedWorkspaceRoot), session_id)

    @router.post(tasks, response_model=TaskBoard)
    async def create(
        session_id: str, request: TaskCreateRequest, expectedWorkspaceRoot: str | None = None
    ) -> Any:
        return await call(
            store.create, root(session_id, expectedWorkspaceRoot), session_id, request
        )

    @router.post(f"{tasks}/checkpoints", response_model=TaskBoard)
    async def checkpoint(
        session_id: str, request: TaskCheckpointRequest, expectedWorkspaceRoot: str | None = None
    ) -> Any:
        return await call(
            store.checkpoint,
            root(session_id, expectedWorkspaceRoot),
            session_id,
            request.expected_revision,
            request.task,
        )

    return router
