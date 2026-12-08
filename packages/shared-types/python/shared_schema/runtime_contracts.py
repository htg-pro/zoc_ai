"""Canonical runtime admission, context, sampling and steering wire contracts.

Optional additions preserve older clients. Identity is scoped to a session and
workspace generation; credentials never belong in an admission request.
"""

from __future__ import annotations

from typing import Any, Literal, Self

from pydantic import BaseModel, ConfigDict, Field, model_validator

from shared_schema.message_parts import InferenceReceipt, RunState

RuntimeReasoningEffort = Literal["low", "medium", "high", "xhigh"]
RuntimeContextKind = Literal[
    "file",
    "selection",
    "attachment",
    "rule",
    "skill",
    "summary",
    "knowledge",
    "diagnostics",
    "terminal",
]
RuntimeSteeringStatus = Literal["queued", "applied"]


class RuntimeContract(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


class RuntimeRunInferenceResponse(RuntimeContract):
    """Read-only observations for one admitted run in the current workspace."""

    schema_version: Literal[1] = Field(default=1, alias="schemaVersion")
    workspace_root: str = Field(alias="workspaceRoot", min_length=1, max_length=4096)
    run_id: str = Field(alias="runId", min_length=1, max_length=256)
    session_id: str = Field(alias="sessionId", min_length=1, max_length=256)
    state: RunState
    inference_receipts: list[InferenceReceipt] = Field(
        default_factory=list, alias="inferenceReceipts", max_length=4096
    )


class CanonicalRuntimeDescriptor(RuntimeContract):
    """Launch-private discovery wire; credentials may exist only in ready state."""

    version: Literal[1]
    state: Literal["ready", "unavailable"]
    generation: int = Field(strict=True, gt=0)
    workspace_root: str = Field(alias="workspaceRoot", max_length=4096)
    base_url: str | None = Field(default=None, alias="baseUrl", min_length=1, max_length=2048)
    token: str | None = Field(default=None, min_length=1, max_length=4096, repr=False)

    @model_validator(mode="after")
    def readiness(self) -> Self:
        if self.state == "ready" and (
            self.base_url is None
            or self.token is None
            or not self.token.strip()
            or not self.workspace_root.strip()
        ):
            raise ValueError("Ready runtime discovery requires workspace, endpoint and credential")
        if self.state == "unavailable" and (self.base_url is not None or self.token is not None):
            raise ValueError(
                "Unavailable runtime discovery must not retain a credential or endpoint"
            )
        return self


class RuntimeContextRange(RuntimeContract):
    start_line: int = Field(alias="startLine", ge=1)
    end_line: int = Field(alias="endLine", ge=1)
    start_column: int | None = Field(default=None, alias="startColumn", ge=1)
    end_column: int | None = Field(default=None, alias="endColumn", ge=1)

    @model_validator(mode="after")
    def ordered_range(self) -> Self:
        if (self.start_column is None) != (self.end_column is None):
            raise ValueError("Selection columns must be supplied together")
        if (
            self.end_line == self.start_line
            and self.start_column is not None
            and self.end_column is not None
            and self.end_column < self.start_column
        ):
            raise ValueError("endColumn must not precede startColumn")
        if self.end_line < self.start_line:
            raise ValueError("endLine must not precede startLine")
        return self


class RuntimeContextEntry(RuntimeContract):
    path: str = Field(min_length=1, max_length=4096)
    hash: str = Field(pattern=r"^sha256:[0-9a-f]{64}$")
    ranges: list[RuntimeContextRange] | None = Field(default=None, max_length=100)
    kind: RuntimeContextKind
    estimated_tokens: int = Field(alias="estimatedTokens", ge=0, le=1_000_000)
    truncated: bool
    destination_model: str | None = Field(default=None, alias="destinationModel", max_length=384)
    required: bool | None = None
    dirty: bool | None = None
    source_id: str | None = Field(default=None, alias="sourceId", min_length=1, max_length=200)
    source_revision: int | None = Field(default=None, alias="sourceRevision", ge=1)
    source_hash: str | None = Field(
        default=None, alias="sourceHash", pattern=r"^sha256:[0-9a-f]{64}$"
    )
    excerpt: str | None = Field(default=None, min_length=1, max_length=4096)
    workspace_root: str | None = Field(
        default=None, alias="workspaceRoot", min_length=1, max_length=4096
    )

    @model_validator(mode="after")
    def knowledge_provenance(self) -> Self:
        if self.kind == "knowledge" and (
            self.source_id is None or self.source_revision is None or self.source_hash is None
        ):
            raise ValueError("Knowledge context must identify its source revision and hash")
        if self.kind in {"diagnostics", "terminal"} and (
            self.excerpt is None or self.workspace_root is None or self.destination_model is None
        ):
            raise ValueError(
                "Workspace snapshots must identify their excerpt, workspace and destination"
            )
        if self.kind not in {"diagnostics", "terminal"} and (
            self.excerpt is not None or self.workspace_root is not None
        ):
            raise ValueError("Only workspace snapshots may carry a workspace excerpt")
        return self


class RuntimeContextManifest(RuntimeContract):
    entries: list[RuntimeContextEntry] = Field(max_length=200)


class RuntimeSampling(RuntimeContract):
    temperature: float | None = Field(default=None, ge=0, le=2)
    top_p: float | None = Field(default=None, alias="topP", gt=0, le=1)
    top_k: int | None = Field(default=None, alias="topK", ge=1, le=100_000)
    repeat_penalty: float | None = Field(default=None, alias="repeatPenalty", gt=0, le=10)
    max_tokens: int | None = Field(default=None, alias="maxTokens", ge=1, le=1_000_000)


class RuntimeBudgets(RuntimeContract):
    max_steps: int | None = Field(default=None, alias="maxSteps", ge=1, le=100)
    max_output_tokens: int | None = Field(default=None, alias="maxOutputTokens", ge=1, le=1_000_000)
    max_duration_ms: int | None = Field(default=None, alias="maxDurationMs", ge=100, le=3_600_000)
    max_context_tokens: int | None = Field(
        default=None, alias="maxContextTokens", ge=1, le=1_000_000
    )


class RuntimeKnowledgeReference(RuntimeContract):
    source_id: str = Field(alias="sourceId", min_length=1, max_length=200)
    source_revision: int = Field(alias="sourceRevision", ge=1)
    content_hash: str = Field(alias="contentHash", pattern=r"^(sha256:)?[0-9a-f]{64}$")


class RuntimeKnowledgeQuery(RuntimeContract):
    query: str = Field(min_length=1, max_length=5000)
    source_ids: list[str] | None = Field(default=None, alias="sourceIds", max_length=200)
    collection_id: str | None = Field(
        default=None, alias="collectionId", min_length=1, max_length=100
    )
    references: list[RuntimeKnowledgeReference] | None = Field(default=None, max_length=200)


class RuntimeRunOptions(RuntimeContract):
    """Identity and execution controls added to the existing run body."""

    session_id: str = Field(alias="sessionId", min_length=1, max_length=256)
    user_message_id: str | None = Field(
        default=None, alias="userMessageId", min_length=1, max_length=256
    )
    idempotency_key: str | None = Field(
        default=None, alias="idempotencyKey", min_length=1, max_length=256
    )
    workspace_root: str | None = Field(
        default=None, alias="workspaceRoot", min_length=1, max_length=4096
    )
    workspace_generation: str | None = Field(
        default=None, alias="workspaceGeneration", min_length=1, max_length=256
    )
    context_manifest: RuntimeContextManifest | None = Field(default=None, alias="contextManifest")
    sampling: RuntimeSampling | None = None
    reasoning_effort: RuntimeReasoningEffort | None = Field(default=None, alias="reasoningEffort")
    budgets: RuntimeBudgets | None = None
    knowledge: RuntimeKnowledgeQuery | None = None


class RuntimeAdmission(RuntimeContract):
    run_id: str = Field(alias="runId")
    stream_url: str = Field(alias="streamUrl")
    queue_position: int | None = Field(default=None, alias="queuePosition", ge=1)


class RuntimeCommandInput(RuntimeContract):
    command: str = Field(min_length=1, max_length=32768)
    args: list[str] = Field(max_length=256)
    cwd: str | None = Field(default=None, min_length=1, max_length=4096)
    timeout_ms: int | None = Field(default=None, alias="timeoutMs", ge=1, le=900_000)

    @model_validator(mode="after")
    def argv_only(self) -> Self:
        if not self.command.strip() or any(
            "\0" in item or len(item) > 32768 for item in [self.command, *self.args]
        ):
            raise ValueError("Commands require an executable and bounded NUL-free argv")
        if self.cwd is not None and "\0" in self.cwd:
            raise ValueError("Command cwd must be NUL-free")
        return self


class RuntimeCommandPolicy(RuntimeContract):
    trust: Literal["trusted", "restricted"]
    run_mode: Literal["ask", "allowlist", "sandboxed", "all"] = Field(alias="runMode")
    command_allowlist: list[str] = Field(alias="commandAllowlist", max_length=500)
    mcp_allowlist: list[str] = Field(alias="mcpAllowlist", max_length=500)
    network_allowlist: list[str] = Field(alias="networkAllowlist", max_length=500)
    protect_deletions: bool = Field(alias="protectDeletions")
    protect_dotfiles: bool = Field(alias="protectDotfiles")
    protect_external: bool = Field(alias="protectExternal")


class RuntimeCommandRequest(RuntimeCommandInput):
    policy: RuntimeCommandPolicy
    session_id: str = Field(alias="sessionId", min_length=1, max_length=256)
    user_message_id: str = Field(alias="userMessageId", min_length=1, max_length=256)
    idempotency_key: str = Field(alias="idempotencyKey", min_length=1, max_length=256)
    workspace_root: str = Field(alias="workspaceRoot", min_length=1, max_length=4096)
    workspace_generation: str = Field(alias="workspaceGeneration", min_length=1, max_length=256)
    plugin_id: str = Field(alias="pluginId", min_length=1, max_length=256)


class RuntimeCommandCapability(RuntimeContract):
    schema_version: Literal[1] = Field(alias="schemaVersion")
    workspace_root: str = Field(alias="workspaceRoot")
    workspace_generation: str = Field(alias="workspaceGeneration")
    supported: bool
    reason: str | None = None
    strict_argv: Literal[True] = Field(alias="strictArgv")
    isolation_required: Literal[True] = Field(alias="isolationRequired")
    approval_scope: Literal["call"] = Field(alias="approvalScope")


class RuntimeCommandResult(RuntimeContract):
    exit_code: int | None = Field(alias="exitCode")
    stdout: str
    stderr: str
    timed_out: bool = Field(alias="timedOut")


class RuntimeSteeringRequest(RuntimeContract):
    steering_id: str = Field(alias="steeringId", min_length=1, max_length=256)
    text: str = Field(min_length=1, max_length=20_000)


class RuntimeSteeringResponse(RuntimeContract):
    steering_id: str = Field(alias="steeringId")
    status: RuntimeSteeringStatus


class RuntimeActiveRun(RuntimeContract):
    run_id: str = Field(alias="runId")
    session_id: str = Field(alias="sessionId")
    message_id: str = Field(alias="messageId")
    stream_url: str = Field(alias="streamUrl")
    state: str
    last_seq: int = Field(alias="lastSeq", ge=0)
    snapshot: dict[str, Any] | None = None


class RuntimeActiveRuns(RuntimeContract):
    schema_version: Literal[1] = Field(default=1, alias="schemaVersion")
    workspace_root: str = Field(alias="workspaceRoot")
    session_id: str = Field(alias="sessionId")
    runs: list[RuntimeActiveRun] = Field(default_factory=list, max_length=64)


__all__ = [
    "CanonicalRuntimeDescriptor",
    "RuntimeActiveRun",
    "RuntimeActiveRuns",
    "RuntimeAdmission",
    "RuntimeBudgets",
    "RuntimeCommandCapability",
    "RuntimeCommandInput",
    "RuntimeCommandPolicy",
    "RuntimeCommandRequest",
    "RuntimeCommandResult",
    "RuntimeContextEntry",
    "RuntimeContextKind",
    "RuntimeContextManifest",
    "RuntimeContextRange",
    "RuntimeContract",
    "RuntimeKnowledgeQuery",
    "RuntimeKnowledgeReference",
    "RuntimeReasoningEffort",
    "RuntimeRunInferenceResponse",
    "RuntimeRunOptions",
    "RuntimeSampling",
    "RuntimeSteeringRequest",
    "RuntimeSteeringResponse",
    "RuntimeSteeringStatus",
]
