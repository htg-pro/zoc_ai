"""Revision-guarded task checkpoints, persisted outside the working checkout."""

from __future__ import annotations

import hashlib
import logging
import os
import shutil
import stat
import sys
import tempfile
import threading
import uuid
from collections.abc import Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path

from pydantic import ValidationError
from shared_schema.task_contracts import (
    TaskAttempt,
    TaskBoard,
    TaskCreateRequest,
    TaskRecord,
    TaskRunCheckpointRef,
    TaskSchedule,
    TaskWorkspaceRef,
)

USAGE_FIELDS = ("iterations", "steps", "input_tokens", "output_tokens", "elapsed_ms")
MAX_BOARD_BYTES = 8_000_000
logger = logging.getLogger(__name__)


def workspace_identity(reference: TaskWorkspaceRef, owner: str, main_root: str) -> tuple[str, ...]:
    if reference.owner_run_id != owner:
        raise ValueError("The retained workspace belongs to another run.")
    for value in (reference.root, reference.common_git_dir):
        path = Path(value)
        if not path.is_absolute() or ".." in path.parts:
            raise ValueError("A retained workspace requires absolute native paths.")
    root = os.path.normcase(os.path.normpath(reference.root))
    if root == os.path.normcase(os.path.normpath(main_root)):
        raise ValueError("A writing continuation cannot use the main checkout.")
    # HEAD/base may advance between native captures. The physical worktree and
    # its registered branch must keep the same identity across the chain.
    return (
        reference.owner_run_id,
        root,
        reference.branch,
        reference.device,
        reference.inode,
        os.path.normcase(os.path.normpath(reference.common_git_dir)),
    )


def validate_checkpoint(reference: TaskRunCheckpointRef, run_id: str) -> None:
    if reference.run_id != run_id:
        raise ValueError("The saved checkpoint belongs to another predecessor run.")
    if len({effect.part_index for effect in reference.effects}) != len(reference.effects):
        raise ValueError("A checkpoint cannot duplicate a saved effect part.")
    for effect in reference.effects:
        if (effect.state == "uncertain") != (effect.receipt_hash is None):
            raise ValueError("Effect settlement and receipt evidence must agree.")
    uncertain = [effect for effect in reference.effects if effect.state == "uncertain"]
    if reference.uncertain_effects != uncertain:
        raise ValueError("A checkpoint cannot omit or replace uncertain effects.")


def validate_preparation(attempt: TaskAttempt, access: str) -> None:
    if attempt.preparation is None:
        return
    if attempt.reservation is None:
        raise ValueError("A typed preparation requires its immutable reservation.")
    if attempt.preparation == "pending" and attempt.state == "completed":
        raise ValueError("A completed attempt must have finished preparation.")
    if attempt.preparation == "ready" and access == "write" and attempt.workspace is None:
        raise ValueError("Ready writing preparation requires its captured workspace.")
    execution_evidence = (
        attempt.summary != ""
        or attempt.verification not in {"pending", "unverified"}
        or attempt.verification_receipts
        or attempt.verification_receipts_truncated
        or attempt.usage.steps != 0
        or attempt.usage.input_tokens != 0
        or attempt.usage.output_tokens != 0
        or (
            attempt.result_evidence is not None
            and (attempt.result_evidence.declared_complete or attempt.result_evidence.receipts)
        )
    )
    if attempt.preparation in {"pending", "failed"} and execution_evidence:
        raise ValueError("Unopened preparation cannot claim provider or tool execution evidence.")
    if (
        attempt.preparation in {"pending", "failed"}
        and attempt.phase == "execute"
        and attempt.checkpoint is not None
    ):
        raise ValueError("An unopened first execute has no provider checkpoint.")
    if attempt.preparation != "failed":
        return
    if attempt.state not in {"failed", "cancelled", "interrupted"}:
        raise ValueError("Failed preparation must settle without opening provider execution.")
    if attempt.phase != "execute" and (
        attempt.predecessor_run_id is None
        or attempt.workspace_owner_run_id is None
        or attempt.workspace is None
        or attempt.checkpoint is None
    ):
        raise ValueError("Failed preparation must retain its exact inherited continuation context.")


def validate_attempts(task: TaskRecord, main_root: str) -> None:
    run_ids = [attempt.run_id for attempt in task.attempts]
    if len(set(run_ids)) != len(run_ids):
        raise ValueError("Each attempt must have a distinct run identity.")
    if sum(attempt.state == "running" for attempt in task.attempts) > 1:
        raise ValueError("A task may have only one active attempt.")
    if task.access == "write" and sum(row.phase == "execute" for row in task.attempts) > 1:
        raise ValueError(
            "A writing task cannot repeat its writing attempt. Create a new task after review."
        )
    origin: TaskAttempt | None = None
    predecessor: TaskAttempt | None = None
    retained_identity: tuple[str, ...] | None = None
    pending_stage = "plan" if task.staged else "execute"
    for attempt in task.attempts:
        validate_preparation(attempt, task.access)
        if attempt.phase in {"plan", "research"}:
            if (
                pending_stage != attempt.phase
                or attempt.parent_run_id != task.id
                or attempt.predecessor_run_id is not None
                or attempt.workspace_owner_run_id is not None
                or attempt.workspace is not None
                or attempt.checkpoint is not None
                or attempt.preparation is not None
                or attempt.reservation is None
                or attempt.verification_receipts
                or attempt.verification_receipts_truncated
            ):
                raise ValueError("A read-only task stage must follow its saved workflow order.")
            evidence = attempt.result_evidence
            if (
                attempt.state == "completed"
                and evidence
                and evidence.declared_complete
                and attempt.summary.strip()
                and not any(not receipt.passed for receipt in evidence.receipts)
                and (
                    attempt.phase == "plan" or any(receipt.passed for receipt in evidence.receipts)
                )
            ):
                pending_stage = "research" if attempt.phase == "plan" else "execute"
        elif pending_stage != "execute":
            raise ValueError("Implementation and review require the completed planning stages.")
        if attempt.reservation is not None:
            iterations = 1 if attempt.phase == "execute" else 0
            if (
                attempt.reservation.iterations != iterations
                or attempt.usage.iterations != iterations
                or attempt.reservation.steps == 0
                or attempt.reservation.input_tokens + attempt.reservation.output_tokens == 0
                or attempt.reservation.elapsed_ms == 0
            ):
                raise ValueError(
                    "An admitted reservation must retain its logical iteration and limits."
                )
        if attempt.phase == "execute":
            if attempt.predecessor_run_id is not None:
                raise ValueError("An ordinary execute attempt cannot replace a continuation.")
            if task.access == "write":
                origin = attempt
                if attempt.workspace_owner_run_id not in (None, attempt.run_id):
                    raise ValueError("The first writing attempt must own its workspace.")
        elif attempt.phase == "continue":
            if task.access != "write":
                raise ValueError("Coding continuation requires a writing task.")
            if (
                origin is None
                or predecessor is None
                or predecessor.state == "running"
                or attempt.predecessor_run_id != predecessor.run_id
                or attempt.parent_run_id != task.id
                or attempt.workspace_owner_run_id
                != (origin.workspace_owner_run_id or origin.run_id)
                or attempt.workspace is None
                or attempt.checkpoint is None
                or attempt.reservation is None
                or attempt.usage.iterations != 0
            ):
                raise ValueError(
                    "A continuation must link the last stopped writing segment and workspace."
                )
        if attempt.predecessor_run_id is not None:
            if predecessor is None or attempt.predecessor_run_id != predecessor.run_id:
                raise ValueError("An attempt must reference the latest writing predecessor.")
            if predecessor.state == "running":
                raise ValueError("A predecessor must stop before another segment is admitted.")
        if attempt.checkpoint is not None:
            expected = attempt.run_id if attempt.phase == "execute" else attempt.predecessor_run_id
            if attempt.phase != "execute" and predecessor and predecessor.preparation == "failed":
                if predecessor.checkpoint is None or attempt.checkpoint != predecessor.checkpoint:
                    raise ValueError("A retry must retain the exact failed preparation checkpoint.")
                expected = predecessor.checkpoint.run_id
            if expected is None:
                raise ValueError("A saved checkpoint requires its predecessor identity.")
            validate_checkpoint(attempt.checkpoint, expected)
        if attempt.workspace is not None:
            if task.access != "write":
                raise ValueError("A read task cannot claim an isolated writing workspace.")
            owner = attempt.workspace_owner_run_id or (origin.run_id if origin else None)
            if owner is None:
                raise ValueError("A retained workspace requires its owning attempt.")
            if origin is not None and owner != (origin.workspace_owner_run_id or origin.run_id):
                raise ValueError("An attempt cannot borrow another task's workspace owner.")
            identity = workspace_identity(attempt.workspace, owner, main_root)
            if retained_identity is not None and identity != retained_identity:
                raise ValueError("A continuation cannot replace its retained worktree identity.")
            retained_identity = identity
        if attempt.phase in {"execute", "continue"}:
            predecessor = attempt


def guard_attempt_update(old: TaskAttempt, new: TaskAttempt, status: str) -> None:
    for field in (
        "run_id",
        "phase",
        "started_at",
        "parent_run_id",
        "predecessor_run_id",
        "reservation",
    ):
        if getattr(old, field) != getattr(new, field):
            raise ValueError(
                "A checkpoint cannot replace an earlier run identity, lineage or reservation."
            )
    if old.state != "running" and old != new:
        raise ValueError("A settled attempt cannot be rewritten.")
    if old.preparation != new.preparation and (
        old.preparation != "pending"
        or new.preparation not in {"ready", "failed"}
        or (new.preparation == "ready" and (new.state != "running" or status != "running"))
        or (new.preparation == "failed" and new.state not in {"failed", "cancelled", "interrupted"})
    ):
        raise ValueError("Preparation may settle once from pending before provider execution.")
    for field in ("workspace_owner_run_id", "workspace", "checkpoint"):
        before, after = getattr(old, field), getattr(new, field)
        if before == after:
            continue
        if before is not None or old.state != "running" or old.phase != "execute" or after is None:
            raise ValueError("A saved workspace or checkpoint reference cannot be replaced.")
        if field == "workspace_owner_run_id" and after != old.run_id:
            raise ValueError("The first writing attempt must own its workspace.")
    decreased = any(getattr(new.usage, field) < getattr(old.usage, field) for field in USAGE_FIELDS)
    if decreased and (old.reservation is not None or new.state in {"running", "interrupted"}):
        raise ValueError("Observed attempt usage cannot decrease.")
    if new.verification_receipts[: len(old.verification_receipts)] != old.verification_receipts:
        raise ValueError("Stored verification receipts cannot be removed or changed.")
    if (
        old.verification_receipts_truncated is True
        and new.verification_receipts_truncated is not True
    ):
        raise ValueError(
            "A checkpoint cannot discard the warning about incomplete verification receipts."
        )
    if old.verification_receipts_truncated is False and new.verification_receipts_truncated is None:
        raise ValueError("A checkpoint cannot discard its verification receipt tracking.")
    if old.result_evidence is not None:
        if new.result_evidence is None or (
            new.result_evidence.receipts[: len(old.result_evidence.receipts)]
            != old.result_evidence.receipts
        ):
            raise ValueError("Stored result receipts cannot be removed or changed.")
        if old.result_evidence.declared_complete and not new.result_evidence.declared_complete:
            raise ValueError("A recorded completion declaration cannot be removed.")


def guard_append(prior: TaskRecord, task: TaskRecord) -> None:
    added = task.attempts[len(prior.attempts) :]
    if len(added) > 1:
        raise ValueError("A checkpoint may append only one fresh attempt.")
    if not added:
        return
    attempt = added[0]
    if attempt.preparation is not None and attempt.preparation != "pending":
        raise ValueError("A fresh attempt must persist pending preparation before starting.")
    if attempt.phase == "continue" and (attempt.state != "running" or task.status != "running"):
        raise ValueError("A coding continuation must be durably admitted before it runs.")
    if prior.status in {"completed", "cancelled", "budget-exhausted"}:
        raise TaskConflict("A finished task cannot be reopened. Create a new task.")
    if any(row.state == "running" for row in prior.attempts):
        raise ValueError("A stored running attempt must settle before another is appended.")
    reservation = attempt.reservation
    if reservation is not None and (
        reservation.iterations > task.budget.max_iterations - prior.usage.iterations
        or reservation.steps > task.budget.max_steps - prior.usage.steps
        or reservation.input_tokens + reservation.output_tokens
        > task.budget.max_tokens - prior.usage.input_tokens - prior.usage.output_tokens
        or reservation.elapsed_ms > task.budget.max_elapsed_ms - prior.usage.elapsed_ms
    ):
        raise ValueError("A new attempt cannot reserve more than the remaining task budget.")


class TaskConflict(ValueError):
    """The caller must reread the current task before acting."""


class TaskCorruption(RuntimeError):
    """Preserve unreadable storage instead of replacing it with an empty board."""


def stamp() -> str:
    return datetime.now(UTC).isoformat()


class TaskBoardStore:
    def __init__(self, root: Path | str | None = None) -> None:
        home = Path(os.environ.get("ZOC_STUDIO_HOME", str(Path.home())))
        self.root = Path(root) if root is not None else home / ".zoc-studio" / "tasks"
        self._lock = threading.RLock()

    def board_path(self, workspace: str, session_id: str) -> Path:
        root = Path(workspace).expanduser().resolve()
        if not root.is_dir():
            raise ValueError("Open an existing workspace before managing tasks.")
        key = hashlib.sha256(f"{root}\0{session_id}".encode()).hexdigest()
        directory = self.root / key
        path = directory / "board.json"
        if any(item.is_symlink() for item in (self.root, directory, path)):
            raise TaskCorruption("Task storage must not be a symbolic link.")
        return path

    @contextmanager
    def transaction(self, workspace: str, session_id: str) -> Iterator[Path]:
        with self._lock:
            path = self.board_path(workspace, session_id)
            lock = path.with_name(".lock")
            if lock.is_symlink():
                raise TaskCorruption("Task storage must not be a symbolic link.")
            path.parent.mkdir(parents=True, exist_ok=True)
            with lock.open("a+b") as handle:
                if sys.platform == "win32":
                    import msvcrt

                    handle.seek(0)
                    if not handle.read(1):
                        handle.write(b"\0")
                        handle.flush()
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
                else:
                    import fcntl

                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
                try:
                    yield path
                finally:
                    if sys.platform == "win32":
                        handle.seek(0)
                        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                    else:
                        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)

    @staticmethod
    def load(path: Path, workspace: str, session_id: str) -> TaskBoard:
        root = str(Path(workspace).expanduser().resolve())
        flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        try:
            descriptor = os.open(path, flags)
        except FileNotFoundError as exc:
            backup = path.with_suffix(".json.bak")
            if backup.exists() or backup.is_symlink():
                raise TaskCorruption(
                    "The task board is missing. Preserve its backup and restore it before acting."
                ) from exc
            return TaskBoard(workspace_root=root, session_id=session_id)
        try:
            with os.fdopen(descriptor, "rb") as handle:
                before = os.fstat(handle.fileno())
                if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_BOARD_BYTES:
                    raise ValueError("Task storage must be a bounded regular file.")
                payload = handle.read(MAX_BOARD_BYTES + 1)
                after = os.fstat(handle.fileno())
                if (
                    len(payload) > MAX_BOARD_BYTES
                    or before.st_size != len(payload)
                    or before.st_mtime_ns != after.st_mtime_ns
                ):
                    raise ValueError("Task storage is oversized or changed while reading.")
            board = TaskBoard.model_validate_json(payload)
            if board.workspace_root != root or board.session_id != session_id:
                raise ValueError("Task storage scope mismatch.")
            if len({row.id for row in board.tasks}) != len(board.tasks):
                raise ValueError("Duplicate task identities.")
            if any(row.session_id != session_id for row in board.tasks):
                raise ValueError("Task session mismatch.")
            for task in board.tasks:
                task.continuation = None
                validate_attempts(task, root)
            return board
        except (ValueError, ValidationError, UnicodeError) as exc:
            raise TaskCorruption(
                "The task board is unreadable. Preserve it and restore a backup."
            ) from exc

    @staticmethod
    def save(path: Path, board: TaskBoard) -> None:
        board = board.model_copy(deep=True)
        for task in board.tasks:
            task.continuation = None
        payload = board.model_dump_json(by_alias=True)
        if len(payload.encode()) > MAX_BOARD_BYTES:
            raise ValueError(
                "Task storage exceeds its bound. Archive old tasks before adding more."
            )
        descriptor, temporary = tempfile.mkstemp(prefix=".board-", dir=path.parent)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            backup = path.with_suffix(".json.bak")
            if backup.is_symlink():
                raise TaskCorruption("The task backup must not be a symbolic link.")
            if path.exists():
                # Copy into separate staging so disk-full/failed copies cannot
                # truncate the last backup while leaving an uncertain checkpoint.
                backup_descriptor, backup_temporary = tempfile.mkstemp(
                    prefix=".board-backup-", dir=path.parent
                )
                os.close(backup_descriptor)
                try:
                    shutil.copyfile(path, backup_temporary)
                    with open(backup_temporary, "rb") as handle:
                        os.fsync(handle.fileno())
                    os.replace(backup_temporary, backup)
                finally:
                    if os.path.exists(backup_temporary):
                        os.unlink(backup_temporary)
            os.replace(temporary, path)
            if os.name != "nt":
                directory = os.open(path.parent, os.O_RDONLY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

    def snapshot(self, workspace: str, session_id: str) -> TaskBoard:
        with self.transaction(workspace, session_id) as path:
            return self.load(path, workspace, session_id)

    def due_sessions(self, workspace: str, sessions: list[str], now: datetime) -> list[str]:
        due = []
        for session_id in sessions:
            try:
                # Atomic replacement publishes complete snapshots. The runtime
                # later reloads and claims a due task with its expected revision.
                board = self.load(self.board_path(workspace, session_id), workspace, session_id)
                if any(
                    task.status == "scheduled"
                    and task.schedule is not None
                    and task.schedule.status == "pending"
                    and datetime.fromisoformat(task.schedule.due_at) <= now
                    for task in board.tasks
                ):
                    due.append(session_id)
            except (OSError, TaskCorruption, ValueError, TypeError):
                # A damaged board is still inspectable through its own route.
                # It must not prevent due work from other sessions being found.
                logger.warning("Could not inspect a saved task schedule for session %s", session_id)
        return due

    def create(self, workspace: str, session_id: str, request: TaskCreateRequest) -> TaskBoard:
        with self.transaction(workspace, session_id) as path:
            board = self.load(path, workspace, session_id)
            if board.revision != request.expected_revision:
                raise TaskConflict("Tasks changed in another window. Refresh before saving.")
            if len(board.tasks) >= 100:
                raise ValueError("This board has reached its 100 task limit.")
            if (
                not request.title.strip()
                or not request.prompt.strip()
                or not request.verification_prompt.strip()
            ):
                raise ValueError("Task title, instructions and verification must contain text.")
            schedule = None
            if request.due_at is not None:
                try:
                    due = datetime.fromisoformat(request.due_at.replace("Z", "+00:00"))
                    if due.tzinfo is None or due <= datetime.now(UTC):
                        raise ValueError("Schedule time must be a future time with a timezone.")
                except ValueError as exc:
                    raise ValueError(
                        "Schedule time must be a future time with a timezone."
                    ) from exc
                schedule = TaskSchedule(due_at=due.astimezone(UTC).isoformat())
            now = stamp()
            task = TaskRecord(
                id=f"task_{uuid.uuid4()}",
                session_id=session_id,
                title=request.title.strip(),
                prompt=request.prompt.strip(),
                workflow=request.workflow,
                access=request.access,
                staged=True if request.staged else None,
                model=request.model,
                budget=request.budget,
                verification_prompt=request.verification_prompt.strip(),
                schedule=schedule,
                status="scheduled" if schedule else "planned",
                created_at=now,
                updated_at=now,
            )
            board.tasks.append(task)
            board.revision += 1
            self.save(path, board)
            return board

    def checkpoint(
        self, workspace: str, session_id: str, expected: int, task: TaskRecord
    ) -> TaskBoard:
        with self.transaction(workspace, session_id) as path:
            board = self.load(path, workspace, session_id)
            task = task.model_copy(deep=True)
            task.continuation = None
            index = next((i for i, row in enumerate(board.tasks) if row.id == task.id), None)
            if index is None:
                raise KeyError("The task no longer exists.")
            prior = board.tasks[index]
            if prior.revision != expected or task.revision != expected:
                raise TaskConflict("The task changed. Refresh its checkpoint before acting.")
            immutable = (
                "id",
                "session_id",
                "title",
                "prompt",
                "workflow",
                "access",
                "staged",
                "model",
                "budget",
                "verification_prompt",
                "created_at",
            )
            if any(getattr(prior, field) != getattr(task, field) for field in immutable):
                raise ValueError("A checkpoint cannot change the saved task definition.")
            if (
                prior.status == "completed"
                or (
                    prior.status == "cancelled"
                    and (task.status != "cancelled" or len(task.attempts) != len(prior.attempts))
                )
            ) and task != prior:
                raise TaskConflict("A finished task cannot be reopened. Create a new task.")
            if len(task.attempts) < len(prior.attempts):
                raise ValueError("A checkpoint cannot remove earlier attempts.")
            validate_attempts(task, board.workspace_root)
            for old, new in zip(prior.attempts, task.attempts, strict=False):
                guard_attempt_update(old, new, task.status)
            guard_append(prior, task)
            for field in USAGE_FIELDS:
                if getattr(task.usage, field) < getattr(prior.usage, field):
                    raise ValueError("Task usage cannot decrease.")
            if prior.schedule is None and task.schedule is not None:
                raise ValueError("A checkpoint cannot add a schedule.")
            if prior.schedule is not None and (
                task.schedule is None
                or task.schedule.due_at != prior.schedule.due_at
                or (
                    prior.schedule.status != "pending"
                    and task.schedule.status != prior.schedule.status
                )
            ):
                raise ValueError("A checkpoint cannot replace or replay a schedule.")
            task = task.model_copy(deep=True)
            task.revision += 1
            task.updated_at = stamp()
            board.tasks[index] = task
            board.revision += 1
            self.save(path, board)
            return board
