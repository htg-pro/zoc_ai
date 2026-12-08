"""Continuation storage contracts with synthetic references and real temporary files."""

from __future__ import annotations

import json
from pathlib import Path
from typing import Literal

import pytest
from shared_schema.task_contracts import (
    TaskAttempt,
    TaskContinuationEligibility,
    TaskCreateRequest,
    TaskEffectRef,
    TaskModel,
    TaskRecord,
    TaskResultEvidence,
    TaskResultReceipt,
    TaskRunCheckpointRef,
    TaskUsage,
    TaskVerificationReceipt,
    TaskWorkspaceRef,
)
from zocai_gateway.task_board import TaskBoardStore, TaskConflict, TaskCorruption


def workspace_ref(root: str, owner: str) -> TaskWorkspaceRef:
    return TaskWorkspaceRef(
        owner_run_id=owner,
        root=str(Path(root) / ".zoc/worktrees" / owner),
        branch=f"zoc/{owner}",
        base="main",
        device="1",
        inode="20",
        common_git_dir=str(Path(root) / ".git"),
        head_commit="a" * 40,
    )


def reservation(iterations: int) -> TaskUsage:
    return TaskUsage(
        iterations=iterations,
        steps=6,
        input_tokens=500,
        output_tokens=250,
        elapsed_ms=1000,
        tokens_known=False,
    )


def checkpoint(run_id: str) -> TaskRunCheckpointRef:
    return TaskRunCheckpointRef(
        run_id=run_id,
        assistant_message_id=f"msg_{run_id}",
        last_seq=10,
        transcript_revision=5,
        parts_hash="sha256:" + "b" * 64,
        effects=[
            TaskEffectRef(
                tool_call_id="write-call",
                tool_name="workspace_apply_hunks",
                part_index=3,
                input_hash="sha256:" + "c" * 64,
                receipt_hash="sha256:" + "d" * 64,
                state="completed",
            )
        ],
    )


def save(store: TaskBoardStore, root: str, task: TaskRecord) -> TaskRecord:
    return store.checkpoint(root, "session", task.revision, task).tasks[0]


@pytest.fixture
def stopped(tmp_path: Path) -> tuple[TaskBoardStore, str, TaskRecord]:
    root = tmp_path / "workspace"
    root.mkdir()
    store = TaskBoardStore(tmp_path / "tasks")
    task = store.create(
        str(root),
        "session",
        TaskCreateRequest(
            expected_revision=0,
            title="Fix parser",
            prompt="Implement the parser fix",
            workflow="bugfix",
            access="write",
            model=TaskModel(provider="local", model_id="test"),
            verification_prompt="Run parser tests",
        ),
    ).tasks[0]
    task.attempts.append(
        TaskAttempt(
            run_id="run_first",
            parent_run_id=task.id,
            phase="execute",
            state="running",
            started_at="2026-11-24T00:00:00Z",
            workspace_owner_run_id="run_first",
            reservation=reservation(1),
            usage=TaskUsage(iterations=1, tokens_known=False),
        )
    )
    task.status = "running"
    task = save(store, str(root), task)
    task.attempts[0].workspace = workspace_ref(str(root), "run_first")
    task = save(store, str(root), task)
    task.attempts[0].state = "interrupted"
    task.attempts[0].ended_at = "2026-11-24T00:00:01Z"
    task.attempts[0].usage = TaskUsage(iterations=1, steps=2, input_tokens=100, tokens_known=False)
    task.usage = reservation(1)
    task.status = "paused"
    return store, str(root), save(store, str(root), task)


def continuation(task: TaskRecord, root: str, run_id: str = "run_next") -> TaskAttempt:
    predecessor = next(
        row for row in reversed(task.attempts) if row.phase in {"execute", "continue"}
    )
    origin = next(row for row in task.attempts if row.phase == "execute")
    return TaskAttempt(
        run_id=run_id,
        parent_run_id=task.id,
        phase="continue",
        state="running",
        started_at="2026-11-24T00:00:02Z",
        predecessor_run_id=predecessor.run_id,
        workspace_owner_run_id=origin.workspace_owner_run_id or origin.run_id,
        workspace=(predecessor.workspace or workspace_ref(root, origin.run_id)).model_copy(
            deep=True
        ),
        checkpoint=(
            predecessor.checkpoint.model_copy(deep=True)
            if predecessor.preparation == "failed" and predecessor.checkpoint is not None
            else checkpoint(predecessor.run_id)
        ),
        reservation=reservation(0),
        usage=TaskUsage(tokens_known=False),
    )


def start_next(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> tuple[TaskBoardStore, str, TaskRecord]:
    store, root, task = stopped
    task = task.model_copy(deep=True)
    task.attempts.append(continuation(task, root))
    task.status = "running"
    return store, root, save(store, root, task)


def test_continuation_appends_fresh_segment_and_preserves_stopped_predecessor(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, original = stopped
    _, _, running = start_next(stopped)
    reopened = TaskBoardStore(store.root).snapshot(root, "session").tasks[0]
    assert reopened == running
    assert reopened.attempts[0] == original.attempts[0]
    assert reopened.attempts[1].predecessor_run_id == "run_first"
    assert reopened.attempts[1].workspace_owner_run_id == "run_first"
    assert reopened.attempts[1].usage.iterations == 0
    assert reopened.usage == original.usage


@pytest.mark.parametrize("field", ["root", "branch", "device", "inode", "common_git_dir"])
def test_continuation_cannot_switch_retained_worktree_identity(
    stopped: tuple[TaskBoardStore, str, TaskRecord], field: str
) -> None:
    store, root, task = stopped
    attempt = continuation(task, root)
    assert attempt.workspace is not None
    changed = str(Path(root) / "different") if field in {"root", "common_git_dir"} else "2"
    attempt.workspace = attempt.workspace.model_copy(update={field: changed})
    task.attempts.append(attempt)
    task.status = "running"
    with pytest.raises(ValueError, match="worktree identity"):
        save(store, root, task)
    assert store.snapshot(root, "session").tasks[0].attempts == stopped[2].attempts[:1]


def test_fresh_native_head_and_base_capture_is_allowed_between_segments(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = stopped
    attempt = continuation(task, root)
    assert attempt.workspace is not None
    attempt.workspace.head_commit = "e" * 40
    attempt.workspace.base = "updated-base"
    task.attempts.append(attempt)
    task.status = "running"
    saved = save(store, root, task)
    assert saved.attempts[-1].workspace == attempt.workspace


@pytest.mark.parametrize(
    "damage",
    [
        "missing-predecessor",
        "wrong-predecessor",
        "wrong-owner",
        "main-root",
        "missing-workspace",
        "missing-checkpoint",
        "wrong-checkpoint",
        "missing-reservation",
        "extra-iteration",
        "settled-admission",
    ],
)
def test_invalid_continuation_cannot_publish_or_change_previous_records(
    stopped: tuple[TaskBoardStore, str, TaskRecord], damage: str
) -> None:
    store, root, task = stopped
    before = next(store.root.glob("*/board.json")).read_bytes()
    attempt = continuation(task, root)
    if damage == "missing-predecessor":
        attempt.predecessor_run_id = None
    elif damage == "wrong-predecessor":
        attempt.predecessor_run_id = "other"
    elif damage == "wrong-owner":
        attempt.workspace_owner_run_id = "other"
    elif damage == "main-root":
        assert attempt.workspace is not None
        attempt.workspace.root = root
    elif damage == "missing-workspace":
        attempt.workspace = None
    elif damage == "missing-checkpoint":
        attempt.checkpoint = None
    elif damage == "wrong-checkpoint":
        assert attempt.checkpoint is not None
        attempt.checkpoint.run_id = "other"
    elif damage == "missing-reservation":
        attempt.reservation = None
    elif damage == "extra-iteration":
        attempt.usage.iterations = 1
    else:
        attempt.state = "completed"
    task.attempts.append(attempt)
    task.status = "running"
    with pytest.raises(ValueError):
        save(store, root, task)
    assert next(store.root.glob("*/board.json")).read_bytes() == before


@pytest.mark.parametrize(
    "field",
    ["predecessor_run_id", "workspace_owner_run_id", "workspace", "checkpoint", "reservation"],
)
def test_admitted_lineage_workspace_checkpoint_and_reservation_are_immutable(
    stopped: tuple[TaskBoardStore, str, TaskRecord], field: str
) -> None:
    store, root, task = start_next(stopped)
    before = task.model_copy(deep=True)
    attempt = task.attempts[-1]
    if field in {"workspace", "checkpoint", "reservation"}:
        setattr(attempt, field, None)
    else:
        setattr(attempt, field, "other")
    with pytest.raises(ValueError):
        save(store, root, task)
    assert store.snapshot(root, "session").tasks[0] == before


def test_stopped_history_cannot_be_rewritten_when_new_segment_is_appended(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = stopped
    task.attempts[0].summary = "relabelled old work"
    task.attempts.append(continuation(task, root))
    task.status = "running"
    with pytest.raises(ValueError, match="settled"):
        save(store, root, task)


@pytest.mark.parametrize("field", ["head", "checkpoint", "reservation"])
def test_valid_but_changed_admission_references_cannot_replace_saved_refs(
    stopped: tuple[TaskBoardStore, str, TaskRecord], field: str
) -> None:
    store, root, task = start_next(stopped)
    attempt = task.attempts[-1]
    if field == "head":
        assert attempt.workspace is not None
        attempt.workspace.head_commit = "e" * 40
    elif field == "checkpoint":
        assert attempt.checkpoint is not None
        attempt.checkpoint.last_seq += 1
    else:
        assert attempt.reservation is not None
        attempt.reservation.steps -= 1
    with pytest.raises(ValueError):
        save(store, root, task)


def test_multiple_continuation_admissions_cannot_be_fabricated_in_one_checkpoint(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = stopped
    first = continuation(task, root)
    first.state = "completed"
    task.attempts.append(first)
    task.attempts.append(continuation(task, root, "run_third"))
    task.status = "running"
    with pytest.raises(ValueError, match="only one fresh"):
        save(store, root, task)


def test_running_predecessor_must_be_durably_stopped_before_append(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = start_next(stopped)
    task.attempts[-1].state = "interrupted"
    task.attempts.append(continuation(task, root, "run_third"))
    with pytest.raises(ValueError, match="stored running"):
        save(store, root, task)


@pytest.mark.parametrize("state", ["running", "interrupted", "completed"])
def test_legacy_reserved_usage_may_decrease_only_at_normal_settlement(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
    state: Literal["running", "interrupted", "completed"],
) -> None:
    store, root, _ = stopped
    path = next(store.root.glob("*/board.json"))
    payload = json.loads(path.read_text())
    attempt = payload["tasks"][0]["attempts"][0]
    attempt["state"] = "running"
    attempt["endedAt"] = None
    attempt["reservation"] = None
    attempt["usage"] = reservation(1).model_dump(by_alias=True)
    payload["tasks"][0]["status"] = "running"
    path.write_text(json.dumps(payload))
    task = store.snapshot(root, "session").tasks[0]
    task.attempts[0].usage.steps = 1
    task.attempts[0].state = state
    if state == "completed":
        assert save(store, root, task).attempts[0].usage.steps == 1
    else:
        with pytest.raises(ValueError, match="usage cannot decrease"):
            save(store, root, task)


def pending_next(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> tuple[TaskBoardStore, str, TaskRecord]:
    store, root, task = stopped
    task = task.model_copy(deep=True)
    attempt = continuation(task, root)
    attempt.preparation = "pending"
    task.attempts.append(attempt)
    task.status = "running"
    return store, root, save(store, root, task)


def failed_preparation(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> tuple[TaskBoardStore, str, TaskRecord]:
    store, root, task = pending_next(stopped)
    task.attempts[-1].state = "failed"
    task.attempts[-1].preparation = "failed"
    task.attempts[-1].usage.elapsed_ms = 10
    task.status = "failed"
    return store, root, save(store, root, task)


def test_pending_preparation_becomes_ready_once_before_open(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = pending_next(stopped)
    task.attempts[-1].preparation = "ready"
    task = save(store, root, task)
    assert task.attempts[-1].preparation == "ready"
    task.attempts[-1].preparation = None
    with pytest.raises(ValueError, match="Preparation"):
        save(store, root, task)


def test_pausing_during_preparation_cannot_publish_ready(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = pending_next(stopped)
    task.status = "paused"
    task = save(store, root, task)
    task.attempts[-1].preparation = "ready"
    with pytest.raises(ValueError, match="Preparation"):
        save(store, root, task)


@pytest.mark.parametrize("intent", ["paused", "cancelled"])
def test_orphan_pending_preparation_can_fail_without_losing_pause_or_cancel_intent(
    stopped: tuple[TaskBoardStore, str, TaskRecord], intent: Literal["paused", "cancelled"]
) -> None:
    store, root, task = pending_next(stopped)
    task.status = intent
    task = save(store, root, task)
    task.attempts[-1].state = "interrupted"
    task.attempts[-1].preparation = "failed"
    saved = save(store, root, task)
    assert saved.status == intent
    assert saved.attempts[-1].preparation == "failed"
    assert saved.attempts[-1].usage.input_tokens == 0


def test_failed_before_open_retry_retains_exact_inherited_checkpoint_and_fresh_lineage(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = failed_preparation(stopped)
    inherited = task.attempts[-1].checkpoint
    next_segment = continuation(task, root, "retry")
    next_segment.preparation = "pending"
    assert next_segment.predecessor_run_id == "run_next"
    assert next_segment.checkpoint == inherited
    assert next_segment.checkpoint is not None and next_segment.checkpoint.run_id == "run_first"
    task.attempts.append(next_segment)
    task.status = "running"
    saved = save(store, root, task)
    assert saved.attempts[-1].checkpoint == inherited


def test_failed_preparation_cannot_refresh_or_replace_inherited_checkpoint(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = failed_preparation(stopped)
    next_segment = continuation(task, root, "retry")
    assert next_segment.checkpoint is not None
    next_segment.checkpoint.transcript_revision += 1
    task.attempts.append(next_segment)
    task.status = "running"
    with pytest.raises(ValueError, match="exact failed preparation checkpoint"):
        save(store, root, task)


@pytest.mark.parametrize("proof", [None, "ready"])
def test_zero_usage_without_failed_preparation_proof_cannot_fall_back_to_older_run(
    stopped: tuple[TaskBoardStore, str, TaskRecord], proof: Literal["ready"] | None
) -> None:
    store, root, task = pending_next(stopped)
    if proof == "ready":
        task.attempts[-1].preparation = "ready"
        task = save(store, root, task)
    task.attempts[-1].state = "cancelled"
    task.status = "paused"
    task = save(store, root, task)
    next_segment = continuation(task, root, "retry")
    next_segment.checkpoint = checkpoint("run_first")
    task.attempts.append(next_segment)
    task.status = "running"
    with pytest.raises(ValueError, match="another predecessor"):
        save(store, root, task)


@pytest.mark.parametrize(
    "evidence",
    ["steps", "input", "output", "text", "tests", "truncated", "read", "declared", "passed"],
)
@pytest.mark.parametrize("stage", ["pending", "failed"])
def test_unopened_preparation_cannot_fabricate_provider_or_tool_execution_evidence(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
    evidence: str,
    stage: Literal["pending", "failed"],
) -> None:
    store, root, task = pending_next(stopped)
    attempt = task.attempts[-1]
    attempt.preparation = stage
    attempt.state = "failed" if stage == "failed" else "running"
    if evidence == "steps":
        attempt.usage.steps = 1
    elif evidence == "input":
        attempt.usage.input_tokens = 1
    elif evidence == "output":
        attempt.usage.output_tokens = 1
    elif evidence == "text":
        attempt.summary = "model reply"
    elif evidence == "tests":
        attempt.verification_receipts = [
            TaskVerificationReceipt(
                tool_call_id="test", tool_name="workspace_run_tests", command="pytest", passed=True
            )
        ]
    elif evidence == "truncated":
        attempt.verification_receipts_truncated = True
    elif evidence == "read":
        attempt.result_evidence = TaskResultEvidence(
            receipts=[
                TaskResultReceipt(
                    tool_call_id="read",
                    tool_name="workspace_read",
                    kind="read",
                    target="parser.py",
                    passed=True,
                )
            ]
        )
    elif evidence == "declared":
        attempt.result_evidence = TaskResultEvidence(declared_complete=True)
    else:
        attempt.verification = "passed"
    task.status = "failed" if stage == "failed" else "running"
    with pytest.raises(ValueError, match="execution evidence"):
        save(store, root, task)


def test_verification_receipt_loss_survives_restart_and_cannot_be_cleared(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = start_next(stopped)
    task.attempts[-1].verification_receipts_truncated = True
    task = save(store, root, task)
    task = TaskBoardStore(store.root).snapshot(root, "session").tasks[0]
    assert task.attempts[-1].verification_receipts_truncated is True
    task.attempts[-1].verification_receipts_truncated = False
    with pytest.raises(ValueError, match="incomplete verification"):
        save(store, root, task)


def test_ready_preparation_cannot_be_relabelled_failed_even_with_zero_usage(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = pending_next(stopped)
    task.attempts[-1].preparation = "ready"
    task = save(store, root, task)
    task.attempts[-1].preparation = "failed"
    task.attempts[-1].state = "failed"
    task.status = "failed"
    with pytest.raises(ValueError, match="Preparation"):
        save(store, root, task)


def test_fresh_admission_cannot_skip_the_persisted_pending_marker(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = stopped
    next_segment = continuation(task, root)
    next_segment.preparation = "ready"
    task.attempts.append(next_segment)
    task.status = "running"
    with pytest.raises(ValueError, match="pending preparation"):
        save(store, root, task)


def test_continuation_links_latest_writing_segment_after_readonly_verification(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = start_next(stopped)
    task.attempts[-1].state = "completed"
    task.status = "needs-review"
    task = save(store, root, task)
    task.attempts.append(
        TaskAttempt(run_id="verify", phase="verify", state="completed", started_at="later")
    )
    task = save(store, root, task)
    next_segment = continuation(task, root, "run_third")
    assert next_segment.predecessor_run_id == "run_next"
    task.attempts.append(next_segment)
    task.status = "running"
    assert save(store, root, task).attempts[-1].predecessor_run_id == "run_next"


def test_checkpoint_effect_refs_keep_exact_uncertainty_and_part_identity(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = stopped
    attempt = continuation(task, root)
    assert attempt.checkpoint is not None
    uncertain = attempt.checkpoint.effects[0].model_copy(
        update={"state": "uncertain", "receipt_hash": None}
    )
    attempt.checkpoint.effects = [uncertain]
    attempt.checkpoint.uncertain_effects = [uncertain.model_copy(deep=True)]
    task.attempts.append(attempt)
    task.status = "running"
    saved = save(store, root, task)
    assert saved.attempts[-1].checkpoint == attempt.checkpoint


@pytest.mark.parametrize(
    "damage",
    ["omitted-uncertainty", "duplicate-part", "missing-settled-receipt", "uncertain-receipt"],
)
def test_checkpoint_cannot_erase_uncertainty_or_fabricate_effect_settlement(
    stopped: tuple[TaskBoardStore, str, TaskRecord], damage: str
) -> None:
    store, root, task = stopped
    attempt = continuation(task, root)
    assert attempt.checkpoint is not None
    effect = attempt.checkpoint.effects[0]
    if damage == "omitted-uncertainty":
        effect.state = "uncertain"
        effect.receipt_hash = None
    elif damage == "duplicate-part":
        attempt.checkpoint.effects.append(effect.model_copy(update={"tool_call_id": "other"}))
    elif damage == "missing-settled-receipt":
        effect.receipt_hash = None
    else:
        effect.state = "uncertain"
        attempt.checkpoint.uncertain_effects = [effect.model_copy(deep=True)]
    task.attempts.append(attempt)
    task.status = "running"
    with pytest.raises(ValueError):
        save(store, root, task)


def test_new_segment_cannot_reset_usage_or_exceed_remaining_reservation(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = stopped
    attempt = continuation(task, root)
    assert attempt.reservation is not None
    attempt.reservation.steps = task.budget.max_steps
    task.attempts.append(attempt)
    task.status = "running"
    with pytest.raises(ValueError, match="remaining"):
        save(store, root, task)
    attempt.reservation.steps = 6
    task.usage.steps = 0
    with pytest.raises(ValueError, match="usage cannot decrease"):
        save(store, root, task)


def test_live_usage_and_receipts_cannot_regress(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = start_next(stopped)
    attempt = task.attempts[-1]
    attempt.usage.steps = 2
    attempt.verification_receipts = [
        TaskVerificationReceipt(
            tool_call_id="test",
            tool_name="workspace_run_tests",
            command="pytest",
            exit_code=0,
            passed=True,
        )
    ]
    attempt.result_evidence = TaskResultEvidence(
        receipts=[
            TaskResultReceipt(
                tool_call_id="read",
                tool_name="workspace_read",
                kind="read",
                target="parser.py",
                passed=True,
            )
        ]
    )
    task = save(store, root, task)
    for damage in ("usage", "verification", "result"):
        changed = task.model_copy(deep=True)
        if damage == "usage":
            changed.attempts[-1].usage.steps = 1
        elif damage == "verification":
            changed.attempts[-1].verification_receipts.clear()
        else:
            changed.attempts[-1].result_evidence = None
        with pytest.raises(ValueError):
            save(store, root, changed)


def test_legacy_missing_fields_load_without_rewrite_and_allow_validated_continuation(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, _ = stopped
    path = next(store.root.glob("*/board.json"))
    payload = json.loads(path.read_text())
    payload["tasks"][0].pop("continuation", None)
    for field in (
        "predecessorRunId",
        "workspaceOwnerRunId",
        "workspace",
        "checkpoint",
        "reservation",
    ):
        payload["tasks"][0]["attempts"][0].pop(field, None)
    path.write_text(json.dumps(payload))
    raw = path.read_bytes()
    task = store.snapshot(root, "session").tasks[0]
    assert task.attempts[0].reservation is None and task.attempts[0].workspace is None
    assert path.read_bytes() == raw
    task.attempts.append(continuation(task, root))
    task.status = "running"
    saved = save(store, root, task)
    assert saved.attempts[0].workspace is None
    assert saved.attempts[-1].workspace_owner_run_id == "run_first"


def test_derived_continuation_is_never_stored_or_used_as_authority(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, task = stopped
    task.continuation = TaskContinuationEligibility(
        available=True, code="ready", reason="untrusted derived view"
    )
    saved = save(store, root, task)
    assert saved.continuation is None
    path = next(store.root.glob("*/board.json"))
    payload = json.loads(path.read_text())
    assert payload["tasks"][0]["continuation"] is None
    payload["tasks"][0]["continuation"] = task.continuation.model_dump(by_alias=True)
    path.write_text(json.dumps(payload))
    raw = path.read_bytes()
    assert store.snapshot(root, "session").tasks[0].continuation is None
    assert path.read_bytes() == raw


def test_invalid_persisted_continuation_is_corrupt_and_preserved(
    stopped: tuple[TaskBoardStore, str, TaskRecord],
) -> None:
    store, root, _ = start_next(stopped)
    path = next(store.root.glob("*/board.json"))
    payload = json.loads(path.read_text())
    payload["tasks"][0]["attempts"][-1]["predecessorRunId"] = "missing"
    path.write_text(json.dumps(payload))
    before = path.read_bytes()
    with pytest.raises(TaskCorruption):
        store.snapshot(root, "session")
    assert path.read_bytes() == before


@pytest.mark.parametrize("access", ["read", "write"])
def test_closed_tasks_and_read_tasks_do_not_gain_coding_continuation(
    stopped: tuple[TaskBoardStore, str, TaskRecord], access: Literal["read", "write"]
) -> None:
    store, root, task = stopped
    if access == "read":
        path = next(store.root.glob("*/board.json"))
        payload = json.loads(path.read_text())
        payload["tasks"][0]["access"] = "read"
        payload["tasks"][0]["attempts"][0]["workspace"] = None
        payload["tasks"][0]["attempts"][0]["workspaceOwnerRunId"] = None
        path.write_text(json.dumps(payload))
        task = store.snapshot(root, "session").tasks[0]
    else:
        task.status = "cancelled"
        task = save(store, root, task)
    task.attempts.append(continuation(task, root))
    task.status = "running"
    with pytest.raises((ValueError, TaskConflict)):
        save(store, root, task)
