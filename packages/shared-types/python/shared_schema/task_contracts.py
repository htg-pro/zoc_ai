"""Bounded, durable application tasks. Checkpoints never grant tool permissions."""

from typing import Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator


class TaskContract(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class TaskCommandResources(TaskContract):
    cpu_percent: int = Field(alias="cpuPercent", ge=1, le=800, strict=True)
    memory_mib: int = Field(alias="memoryMiB", ge=64, le=65536, strict=True)
    max_processes: int = Field(alias="maxProcesses", ge=8, le=512, strict=True)


class TaskBudget(TaskContract):
    max_iterations: int = Field(default=1, alias="maxIterations", ge=1, le=8, strict=True)
    max_steps: int = Field(default=24, alias="maxSteps", ge=1, le=100, strict=True)
    max_tokens: int = Field(default=32000, alias="maxTokens", ge=128, le=200000, strict=True)
    max_elapsed_ms: int = Field(
        default=600000, alias="maxElapsedMs", ge=1000, le=3600000, strict=True
    )
    command_resources: TaskCommandResources | None = Field(
        default=None, alias="commandResources", exclude_if=lambda value: value is None
    )


class TaskUsage(TaskContract):
    iterations: int = Field(default=0, ge=0, strict=True)
    steps: int = Field(default=0, ge=0, strict=True)
    input_tokens: int = Field(default=0, alias="inputTokens", ge=0, strict=True)
    output_tokens: int = Field(default=0, alias="outputTokens", ge=0, strict=True)
    elapsed_ms: int = Field(default=0, alias="elapsedMs", ge=0, strict=True)
    tokens_known: bool = Field(default=True, alias="tokensKnown")


class TaskModel(TaskContract):
    provider: str = Field(min_length=1, max_length=128)
    model_id: str = Field(alias="modelId", min_length=1, max_length=256)
    base_url: str | None = Field(default=None, alias="baseUrl", max_length=2048)


class TaskVerificationReceipt(TaskContract):
    tool_call_id: str = Field(alias="toolCallId", max_length=256)
    tool_name: str = Field(alias="toolName", max_length=128)
    command: str = Field(max_length=2000)
    invocation_hash: str | None = Field(
        default=None, alias="invocationHash", pattern=r"^sha256:[0-9a-f]{64}$"
    )
    exit_code: int | None = Field(default=None, alias="exitCode")
    passed: bool


class TaskResultReceipt(TaskContract):
    tool_call_id: str = Field(alias="toolCallId", max_length=256)
    tool_name: str = Field(alias="toolName", max_length=128)
    kind: Literal["read", "research"]
    target: str = Field(max_length=4096)
    source_hash: str | None = Field(default=None, alias="sourceHash", max_length=256)
    passed: bool
    truncated: bool = False


class TaskResultEvidence(TaskContract):
    declared_complete: bool = Field(default=False, alias="declaredComplete")
    receipts: list[TaskResultReceipt] = Field(default_factory=list, max_length=100)


class TaskCompletionEligibility(TaskContract):
    eligible: bool
    code: Literal[
        "eligible",
        "review-required",
        "checks-failed",
        "tests-required",
        "read-evidence-required",
        "declaration-required",
    ]
    reason: str = Field(max_length=2000)


class TaskWorkspaceRef(TaskContract):
    """Native-validated retained worktree; a saved path is never an access grant."""

    owner_run_id: str = Field(alias="ownerRunId", min_length=1, max_length=256)
    root: str = Field(min_length=1, max_length=4096)
    branch: str = Field(min_length=1, max_length=256)
    base: str | None = Field(default=None, max_length=256)
    device: str = Field(pattern=r"^(0|[1-9][0-9]*)$", max_length=30)
    inode: str = Field(pattern=r"^(0|[1-9][0-9]*)$", max_length=30)
    common_git_dir: str = Field(alias="commonGitDir", min_length=1, max_length=4096)
    head_commit: str = Field(alias="headCommit", pattern=r"^[0-9a-f]{40}(?:[0-9a-f]{24})?$")


class TaskEffectRef(TaskContract):
    """One exact saved tool part, scoped by run/checkpoint and part position."""

    tool_call_id: str = Field(alias="toolCallId", min_length=1, max_length=256)
    tool_name: str = Field(alias="toolName", min_length=1, max_length=128)
    part_index: int = Field(alias="partIndex", ge=0, le=10000, strict=True)
    input_hash: str = Field(alias="inputHash", pattern=r"^sha256:[0-9a-f]{64}$")
    receipt_hash: str | None = Field(
        default=None, alias="receiptHash", pattern=r"^sha256:[0-9a-f]{64}$"
    )
    state: Literal["completed", "failed", "denied", "uncertain"]


class TaskRunCheckpointRef(TaskContract):
    run_id: str = Field(alias="runId", min_length=1, max_length=256)
    assistant_message_id: str = Field(alias="assistantMessageId", min_length=1, max_length=256)
    last_seq: int = Field(alias="lastSeq", ge=1, strict=True)
    transcript_revision: int = Field(alias="transcriptRevision", ge=0, strict=True)
    parts_hash: str = Field(alias="partsHash", pattern=r"^sha256:[0-9a-f]{64}$")
    effects: list[TaskEffectRef] = Field(default_factory=list, max_length=100)
    uncertain_effects: list[TaskEffectRef] = Field(
        default_factory=list, alias="uncertainEffects", max_length=100
    )


class TaskContinuationEligibility(TaskContract):
    """Derived runtime view; acknowledgement cannot grant a tool permission."""

    available: bool
    code: Literal[
        "ready",
        "task-active",
        "not-writable",
        "task-closed",
        "budget-exhausted",
        "checkpoint-unavailable",
        "isolation-unavailable",
        "effects-uncertain",
    ]
    reason: str = Field(max_length=2000)
    checkpoint: TaskRunCheckpointRef | None = None
    workspace: TaskWorkspaceRef | None = None
    requires_acknowledgement: bool = Field(default=False, alias="requiresAcknowledgement")


class TaskAttempt(TaskContract):
    run_id: str = Field(alias="runId", min_length=1, max_length=256)
    parent_run_id: str | None = Field(default=None, alias="parentRunId", max_length=256)
    phase: Literal["plan", "research", "execute", "continue", "verify"]
    state: Literal["running", "completed", "failed", "cancelled", "interrupted"]
    started_at: str = Field(alias="startedAt")
    ended_at: str | None = Field(default=None, alias="endedAt")
    usage: TaskUsage = Field(default_factory=TaskUsage)
    summary: str = Field(default="", max_length=16000)
    verification: Literal["pending", "passed", "failed", "unverified"] = "pending"
    verification_receipts: list[TaskVerificationReceipt] = Field(
        default_factory=list, alias="verificationReceipts", max_length=100
    )
    verification_receipts_truncated: bool | None = Field(
        default=None, alias="verificationReceiptsTruncated"
    )
    result_evidence: TaskResultEvidence | None = Field(default=None, alias="resultEvidence")
    predecessor_run_id: str | None = Field(default=None, alias="predecessorRunId", max_length=256)
    workspace_owner_run_id: str | None = Field(
        default=None, alias="workspaceOwnerRunId", max_length=256
    )
    workspace: TaskWorkspaceRef | None = None
    checkpoint: TaskRunCheckpointRef | None = None
    # Legacy running records put the admitted maximums in usage; retain that
    # compatibility path while new segments keep reservation and consumption apart.
    reservation: TaskUsage | None = None
    # Only runtime preparation may publish failed. It proves provider/tools
    # never opened and permits retrying this exact inherited checkpoint.
    preparation: Literal["pending", "ready", "failed"] | None = None


class TaskSchedule(TaskContract):
    due_at: str = Field(alias="dueAt")
    status: Literal["pending", "missed", "consumed", "cancelled"] = "pending"
    reason: str | None = Field(default=None, max_length=2000)
    execution: Literal["application-only"] = "application-only"


class TaskRecord(TaskContract):
    id: str
    session_id: str = Field(alias="sessionId")
    title: str = Field(min_length=1, max_length=200)
    prompt: str = Field(min_length=1, max_length=20000)
    workflow: Literal["bugfix", "refactor", "docs", "testing", "research"]
    access: Literal["read", "write"] = "read"
    staged: bool | None = Field(default=None, strict=True, exclude_if=lambda value: not value)
    model: TaskModel
    budget: TaskBudget = Field(default_factory=TaskBudget)
    verification_prompt: str = Field(alias="verificationPrompt", min_length=1, max_length=8000)
    status: Literal[
        "planned",
        "scheduled",
        "running",
        "paused",
        "interrupted",
        "needs-review",
        "completed",
        "failed",
        "cancelled",
        "budget-exhausted",
    ] = "planned"
    revision: int = Field(default=0, ge=0, strict=True)
    attempts: list[TaskAttempt] = Field(default_factory=list, max_length=16)
    usage: TaskUsage = Field(default_factory=TaskUsage)
    schedule: TaskSchedule | None = None
    checkpoint: str = Field(default="Task saved. Start it when ready.", max_length=16000)
    created_at: str = Field(alias="createdAt")
    updated_at: str = Field(alias="updatedAt")
    # A runtime-derived view. Persisted values never grant completion authority.
    completion: TaskCompletionEligibility | None = None
    continuation: TaskContinuationEligibility | None = None

    @model_validator(mode="after")
    def validate_execution_options(self) -> Self:
        if self.access != "write" and self.budget.command_resources is not None:
            raise ValueError("Command resource limits require a writing task")
        if self.staged and (self.access != "write" or self.budget.max_steps < 4):
            raise ValueError("Staged execution requires a writing task with at least four steps")
        return self


class TaskBoard(TaskContract):
    schema_version: Literal[1] = Field(default=1, alias="schemaVersion")
    workspace_root: str = Field(alias="workspaceRoot")
    session_id: str = Field(alias="sessionId")
    revision: int = Field(default=0, ge=0, strict=True)
    tasks: list[TaskRecord] = Field(default_factory=list, max_length=100)


class TaskCreateRequest(TaskContract):
    expected_revision: int = Field(alias="expectedRevision", ge=0, strict=True)
    title: str = Field(min_length=1, max_length=200)
    prompt: str = Field(min_length=1, max_length=20000)
    workflow: Literal["bugfix", "refactor", "docs", "testing", "research"]
    access: Literal["read", "write"] = "read"
    staged: bool | None = Field(default=None, strict=True, exclude_if=lambda value: not value)
    model: TaskModel
    budget: TaskBudget = Field(default_factory=TaskBudget)
    verification_prompt: str = Field(alias="verificationPrompt", min_length=1, max_length=8000)
    due_at: str | None = Field(default=None, alias="dueAt")

    @model_validator(mode="after")
    def validate_execution_options(self) -> Self:
        if self.access != "write" and self.budget.command_resources is not None:
            raise ValueError("Command resource limits require a writing task")
        if self.staged and (self.access != "write" or self.budget.max_steps < 4):
            raise ValueError("Staged execution requires a writing task with at least four steps")
        return self


class TaskCheckpointRequest(TaskContract):
    expected_revision: int = Field(alias="expectedRevision", ge=0, strict=True)
    task: TaskRecord


class TaskActionRequest(TaskContract):
    expected_revision: int = Field(alias="expectedRevision", ge=0, strict=True)
    action: Literal["start", "resume", "continue", "pause", "cancel", "complete"]
    expected_checkpoint_hash: str | None = Field(
        default=None, alias="expectedCheckpointHash", pattern=r"^sha256:[0-9a-f]{64}$"
    )
    acknowledged_checkpoint_hash: str | None = Field(
        default=None, alias="acknowledgedCheckpointHash", pattern=r"^sha256:[0-9a-f]{64}$"
    )

    @model_validator(mode="after")
    def checkpoint_intent_is_explicit(self) -> Self:
        if self.action == "continue" and self.expected_checkpoint_hash is None:
            raise ValueError("Coding continuation requires the selected checkpoint hash")
        if self.action != "continue" and (
            self.expected_checkpoint_hash is not None
            or self.acknowledged_checkpoint_hash is not None
        ):
            raise ValueError("Checkpoint acknowledgement is only valid for coding continuation")
        if self.acknowledged_checkpoint_hash is not None and (
            self.acknowledged_checkpoint_hash != self.expected_checkpoint_hash
        ):
            raise ValueError("Acknowledgement must identify the selected checkpoint")
        return self


__all__ = [
    "TaskActionRequest",
    "TaskAttempt",
    "TaskBoard",
    "TaskBudget",
    "TaskCheckpointRequest",
    "TaskCommandResources",
    "TaskCompletionEligibility",
    "TaskContinuationEligibility",
    "TaskContract",
    "TaskCreateRequest",
    "TaskEffectRef",
    "TaskModel",
    "TaskRecord",
    "TaskResultEvidence",
    "TaskResultReceipt",
    "TaskRunCheckpointRef",
    "TaskSchedule",
    "TaskUsage",
    "TaskVerificationReceipt",
    "TaskWorkspaceRef",
]
