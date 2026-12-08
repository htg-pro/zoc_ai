"""Temporary legacy HTTP facade for the sole production inference runtime.

The Python engine remains an injected test seam. Production requests instead
use the launch-private Node descriptor and durable, generation-bound admission
receipts. An unresolved receipt is deliberately not retried: Node may already
have accepted a write before a transport or process failure.
"""

from __future__ import annotations

import asyncio
import hashlib
import ipaddress
import json
import os
import stat
from collections.abc import AsyncIterator, Callable, Mapping
from contextlib import suppress
from dataclasses import dataclass
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal
from urllib.parse import quote, urlsplit

import httpx
from fastapi import APIRouter, Depends, HTTPException, Query
from fastapi.responses import StreamingResponse
from pydantic import BaseModel, ConfigDict, Field, ValidationError, model_validator
from shared_schema.models import Session
from shared_schema.runtime_contracts import CanonicalRuntimeDescriptor, RuntimeSampling
from sse_starlette.sse import EventSourceResponse

from zocai_gateway.auth import require_admission
from zocai_gateway.mode_router import AgentRunRequest
from zocai_gateway.net_guard import offline_mode_enabled
from zocai_gateway.permissions import config_from_mapping
from zocai_gateway.routes.completions import CompletionRequest
from zocai_gateway.routes.inline import InlineEditRequest
from zocai_gateway.security import validate_user_text
from zocai_gateway.transcripts import (
    TranscriptRecordError,
    TranscriptRevisionConflict,
    TranscriptStore,
)

DESCRIPTOR_ENV = "ZOC_STUDIO_CANONICAL_RUNTIME_PATH"
_PROVIDERS = {
    "openai": "openai",
    "anthropic": "anthropic",
    "groq": "groq",
    "xai": "xai",
    "google": "google-ai-studio",
    "gemini": "google-ai-studio",
    "googleaistudio": "google-ai-studio",
    "google-ai-studio": "google-ai-studio",
    "local": "local-llamacpp",
    "llamacpp": "local-llamacpp",
    "local-llamacpp": "local-llamacpp",
}
_TERMINAL = {"completed", "failed", "cancelled", "interrupted"}


def _fail(code: int, message: str) -> HTTPException:
    return HTTPException(status_code=code, detail=message)


@dataclass(frozen=True, repr=False)
class CanonicalEndpoint:
    base_url: str
    token: str
    workspace_root: str
    generation: str


def read_canonical_endpoint() -> CanonicalEndpoint:
    """Read each time; never cache credentials or accept a workspace file as fallback."""
    raw = os.environ.get(DESCRIPTOR_ENV)
    try:
        if raw is None or not Path(raw).is_absolute():
            raise ValueError("no launch descriptor")
        path = Path(raw)
        metadata = path.lstat()
        parent = path.parent.stat()
        if (
            not stat.S_ISREG(metadata.st_mode)
            or metadata.st_size > 16_384
            or path.parent.is_symlink()
            or (
                os.name == "posix"
                and (
                    metadata.st_uid != os.getuid()
                    or parent.st_uid != os.getuid()
                    or stat.S_IMODE(metadata.st_mode) & 0o077
                    or stat.S_IMODE(parent.st_mode) & 0o077
                )
            )
        ):
            raise ValueError("invalid descriptor file")
        descriptor = CanonicalRuntimeDescriptor.model_validate_json(
            path.read_text(encoding="utf-8")
        )
        if descriptor.state != "ready":
            raise ValueError("runtime is unavailable")
        base_url, token, root = descriptor.base_url, descriptor.token, descriptor.workspace_root
        if base_url is None or token is None:
            raise ValueError("incomplete ready descriptor")
        generation = (
            hashlib.sha256(str(path.resolve()).encode()).hexdigest() + f":{descriptor.generation}"
        )
        parsed = urlsplit(base_url)
        if (
            parsed.scheme != "http"
            or parsed.username is not None
            or parsed.password is not None
            or parsed.query
            or parsed.fragment
            or parsed.path not in {"", "/"}
            or parsed.hostname is None
            or not ipaddress.ip_address(parsed.hostname).is_loopback
            or parsed.port is None
            or not 0 < parsed.port < 65_536
            or not Path(root).is_absolute()
            or len(token) > 4096
            or len(generation) > 256
        ):
            raise ValueError("invalid endpoint")
        return CanonicalEndpoint(base_url.rstrip("/"), token, str(Path(root).resolve()), generation)
    except (OSError, ValueError, TypeError) as exc:
        raise _fail(
            503, "Canonical agent runtime is unavailable. Restart the desktop runtime."
        ) from exc


class CompatibilityRunRequest(AgentRunRequest):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")


class ApprovalSelection(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")
    proposal_id: str | None = Field(default=None, alias="proposalId", pattern=r"^[a-f0-9]{64}$")
    hunk_ids: list[str] = Field(default_factory=list, alias="hunkIds", max_length=512)
    accepted_files: list[str] = Field(default_factory=list, alias="acceptedFiles", max_length=64)


class CompatibilityDecision(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")
    run_id: str = Field(alias="runId", min_length=1, max_length=80)
    kind: Literal["approval", "review", "tool", "plan", "budget-continuation"]
    decision: Literal["approve", "reject", "apply", "discard", "continue", "stop"]
    request_id: str | None = Field(default=None, alias="requestId", min_length=1, max_length=256)
    plan_id: str | None = Field(default=None, alias="planId", min_length=1, max_length=256)
    accepted_paths: list[str] = Field(default_factory=list, alias="acceptedPaths", max_length=64)
    selection: ApprovalSelection | None = None

    @model_validator(mode="after")
    def precise_identity(self) -> CompatibilityDecision:
        if self.accepted_paths:
            raise ValueError(
                "acceptedPaths cannot approve canonical changes; supply a precise selection"
            )
        if (self.request_id is None) == (self.plan_id is None):
            raise ValueError("exactly one requestId or planId is required")
        if self.kind == "budget-continuation" or self.decision in {"continue", "stop"}:
            raise ValueError("canonical runs do not accept legacy budget-continuation decisions")
        if self.kind == "plan" and self.plan_id is None:
            raise ValueError("plan approval requires planId")
        if self.kind in {"tool", "review"} and self.request_id is None:
            raise ValueError("tool approval requires requestId")
        if self.plan_id is not None and self.selection is not None:
            raise ValueError("a plan decision cannot carry a tool selection")
        return self


class CompatibilitySteering(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="forbid")
    run_id: str = Field(alias="runId", min_length=1, max_length=80)
    steering_id: str = Field(alias="steeringId", min_length=1, max_length=256)
    text: str = Field(min_length=1, max_length=10_000)


def _provider(provider: str | None, model: str | None) -> tuple[str, str]:
    canonical = _PROVIDERS.get((provider or "").strip().lower())
    if canonical is None or not model or not model.strip():
        raise _fail(422, "Select a supported provider and model before starting inference.")
    return canonical, model.strip()


def _request_hash(req: AgentRunRequest) -> str:
    encoded = json.dumps(
        req.model_dump(mode="json", by_alias=True), sort_keys=True, allow_nan=False
    )
    return hashlib.sha256(encoded.encode()).hexdigest()


def _text(value: str, field: str) -> str:
    validated = validate_user_text(value, field=field)
    if not validated.ok or not validated.text.strip():
        raise _fail(422, validated.reason or f"{field} must not be empty")
    return validated.text


def translate_request(
    req: AgentRunRequest, session: Session, endpoint: CanonicalEndpoint
) -> dict[str, Any]:
    provider, model = _provider(req.provider or session.provider, req.model or session.model)
    if req.api_key and req.api_key.strip():
        raise _fail(422, "Credentials must be configured in the native credential vault.")
    if req.base_url and provider != "local-llamacpp":
        raise _fail(422, "A custom cloud baseUrl is unsupported by the canonical runtime.")
    if req.review_changes:
        raise _fail(422, "Use canonical per-tool diff approvals for reviewed changes.")
    config = config_from_mapping(req.permission)
    body: dict[str, Any] = {
        "sessionId": str(session.id),
        "userMessageId": f"legacy-user:{req.run_id}",
        "idempotencyKey": f"legacy-run:{req.run_id}",
        "workspaceRoot": endpoint.workspace_root,
        "workspaceGeneration": endpoint.generation,
        "prompt": _text(req.prompt, "prompt"),
        "mode": req.mode.value,
        "permissionMode": "ask",
        "modelRef": {"provider": provider, "modelId": model},
        "policy": {
            "trust": config.trust,
            "runMode": config.run_mode,
            "commandAllowlist": list(config.command_allowlist),
            "mcpAllowlist": list(config.mcp_allowlist),
            "networkAllowlist": list(config.network_allowlist),
            "protectDeletions": config.protect_deletions,
            "protectDotfiles": config.protect_dotfiles,
            "protectExternal": config.protect_external,
        },
        "mentions": [
            {"kind": "file", "ref": item.path, "label": item.token} for item in req.context_files
        ],
    }
    if req.base_url:
        body["modelRef"]["baseUrl"] = req.base_url
    sampling = {
        "temperature": req.temperature,
        "topP": req.top_p,
        "topK": req.top_k,
        "repeatPenalty": req.repeat_penalty,
        "maxTokens": req.max_tokens,
    }
    try:
        body["sampling"] = RuntimeSampling.model_validate(sampling).model_dump(
            by_alias=True, exclude_none=True
        )
    except ValidationError as exc:
        raise _fail(422, "Sampling settings are outside the supported range.") from exc
    if req.reasoning_effort is not None:
        body["reasoningEffort"] = req.reasoning_effort
    if req.context is not None:
        selection = req.context.selection
        if selection:
            path = f"legacy-selection:{req.run_id}"
            body["mentions"].append(
                {"kind": "terminal", "ref": path, "label": "Editor selection", "content": selection}
            )
            body["contextManifest"] = {
                "entries": [
                    {
                        "kind": "summary",
                        "path": path,
                        "hash": "sha256:" + hashlib.sha256(selection.encode()).hexdigest(),
                        "estimatedTokens": (len(selection) + 3) // 4,
                        "truncated": False,
                        "dirty": True,
                        "required": True,
                        "destinationModel": model,
                    }
                ]
            }
        elif req.context.active_file:
            body["mentions"].append({"kind": "file", "ref": req.context.active_file})
    return body


class CanonicalCompatibility:
    def __init__(
        self,
        *,
        store: TranscriptStore,
        get_session: Callable[[str], Session | None],
        create_session: Callable[[AgentRunRequest], Session],
        workspace_root: Callable[[], str | None],
        endpoint_reader: Callable[[], CanonicalEndpoint] = read_canonical_endpoint,
        transport: httpx.AsyncBaseTransport | None = None,
        offline_policy: Callable[[], bool] = offline_mode_enabled,
    ) -> None:
        self.store = store
        self.get_session = get_session
        self.create_session = create_session
        self.workspace_root = workspace_root
        self.endpoint_reader = endpoint_reader
        self.transport = transport
        self.offline_policy = offline_policy
        # This migration path serializes admission, not inference. The durable
        # reservation also protects against a different gateway process.
        self._admission_lock = asyncio.Lock()

    def endpoint(self, binding: Mapping[str, Any] | None = None) -> CanonicalEndpoint:
        endpoint = self.endpoint_reader()
        root = self.workspace_root()
        if root is None or str(Path(root).resolve()) != endpoint.workspace_root:
            raise _fail(
                409, "The canonical runtime belongs to another workspace. Reopen this project."
            )
        if binding is not None and (
            binding.get("generation") != endpoint.generation
            or binding.get("workspaceRoot") != endpoint.workspace_root
        ):
            raise _fail(
                409,
                "This run belongs to an earlier runtime generation and cannot be controlled or replayed.",
            )
        return endpoint

    def _client(self, endpoint: CanonicalEndpoint) -> httpx.AsyncClient:
        return httpx.AsyncClient(
            base_url=endpoint.base_url,
            headers={"Authorization": f"Bearer {endpoint.token}"},
            transport=self.transport,
            trust_env=False,
            follow_redirects=False,
            timeout=httpx.Timeout(10.0),
        )

    async def request(
        self,
        endpoint: CanonicalEndpoint,
        method: str,
        path: str,
        body: dict[str, Any] | None = None,
    ) -> dict[str, Any]:
        try:
            async with self._client(endpoint) as client:
                response = await client.request(method, path, json=body)
            if not 200 <= response.status_code < 300:
                # Do not reflect upstream internals or transport credentials.
                raise _fail(
                    response.status_code if response.status_code < 500 else 503,
                    "Canonical runtime rejected this request.",
                )
            result = response.json()
            if not isinstance(result, dict):
                raise ValueError("expected object")
            return result
        except (httpx.HTTPError, ValueError) as exc:
            raise _fail(
                503,
                "Canonical runtime response is unavailable. No Python inference fallback was started.",
            ) from exc

    def _lookup(self, run_id: str) -> tuple[str, dict[str, Any]] | None:
        found: tuple[str, dict[str, Any]] | None = None
        for session in self.store.load_sessions():
            snapshot = self.store.snapshot(str(session.id))
            if snapshot.get("recovery"):
                raise _fail(
                    500,
                    "Cannot inspect durable run identities because a transcript needs recovery.",
                )
            for event in snapshot["runJournal"]:
                if event.get("runId") != run_id or event.get("type") not in {
                    "compat.requested",
                    "compat.accepted",
                    "compat.rejected",
                }:
                    continue
                if found is not None and found[0] != str(session.id):
                    raise _fail(409, "Legacy run identity is bound to more than one session.")
                found = str(session.id), event
        return found

    def binding(self, run_id: str) -> dict[str, Any]:
        found = self._lookup(run_id)
        if found is None:
            raise _fail(404, "Unknown canonical compatibility run.")
        if found[1].get("type") != "compat.accepted":
            raise _fail(
                409, "Run admission is unresolved or rejected. Start a new turn with a new runId."
            )
        self.endpoint(found[1])
        return found[1]

    def _persist(
        self, session_id: str, operation_id: str, operations: list[dict[str, Any]]
    ) -> None:
        for _ in range(4):
            snapshot = self.store.snapshot(session_id)
            if snapshot.get("recovery"):
                raise TranscriptRecordError("transcript requires recovery")
            try:
                self.store.apply_operations(
                    session_id,
                    expected_revision=snapshot["revision"],
                    operation_id=operation_id,
                    operations=operations,
                )
                return
            except TranscriptRevisionConflict:
                continue
        raise TranscriptRecordError("transcript changed during admission")

    async def submit(self, req: AgentRunRequest) -> dict[str, Any]:
        if req.run_id is None:
            raise _fail(422, "Production legacy requests require a stable runId for safe retries.")
        if req.api_key and req.api_key.strip():
            raise _fail(422, "Credentials must be configured in the native credential vault.")
        try:
            digest = _request_hash(req)
        except ValueError as exc:
            raise _fail(422, "Request settings must contain finite JSON values.") from exc
        async with self._admission_lock:
            endpoint = self.endpoint()
            found = self._lookup(req.run_id)
            if found is not None:
                session_id, prior = found
                if prior.get("requestHash") != digest:
                    raise _fail(409, "runId was already used for another request.")
                self.endpoint(prior)
                if prior.get("type") != "compat.accepted":
                    raise _fail(
                        409,
                        "An earlier admission may have run. It will not be submitted again; use a new runId.",
                    )
                return self._accepted(req.run_id, session_id, prior)
            if (
                req.workspace_root
                and str(Path(req.workspace_root).resolve()) != endpoint.workspace_root
            ):
                raise _fail(409, "Requested workspace does not match the canonical runtime.")
            session = (
                self.get_session(req.session_id) if req.session_id else self.create_session(req)
            )
            if session is None:
                raise _fail(404, "Unknown session.")
            if str(Path(session.workspace_root).resolve()) != endpoint.workspace_root:
                raise _fail(409, "Session belongs to another workspace.")
            session_id = str(session.id)
            body = translate_request(req, session, endpoint)
            if self.offline_policy() and body["modelRef"]["provider"] != "local-llamacpp":
                raise _fail(409, "Offline mode refuses cloud inference.")
            snapshot = self.store.snapshot(session_id)
            operations: list[dict[str, Any]] = []
            if not snapshot["messages"]:
                for index, turn in enumerate(req.history):
                    operations.append(
                        {
                            "type": "append-message",
                            "message": {
                                "id": f"legacy-history:{req.run_id}:{index}",
                                "role": turn.role,
                                "parts": [{"type": "text", "text": _text(turn.content, "history")}],
                            },
                        }
                    )
            reservation: dict[str, Any] = {
                "id": f"compat:{req.run_id}:requested",
                "type": "compat.requested",
                "runId": req.run_id,
                "sessionId": session_id,
                "requestHash": digest,
                "workspaceRoot": endpoint.workspace_root,
                "generation": endpoint.generation,
                "mode": req.mode.value,
            }
            operations.append({"type": "append-run-event", "event": reservation})
            try:
                # A history import and its reservation must share one revision.
                self.store.apply_operations(
                    session_id,
                    expected_revision=snapshot["revision"],
                    operation_id=f"compat:{req.run_id}:requested",
                    operations=operations,
                )
            except (OSError, TranscriptRecordError) as exc:
                raise _fail(
                    500, "Could not persist admission; canonical inference was not started."
                ) from exc
            result = await self.request(endpoint, "POST", "/v1/runs", body)
            canonical_run_id = result.get("runId")
            if (
                not isinstance(canonical_run_id, str)
                or not canonical_run_id
                or len(canonical_run_id) > 256
            ):
                raise _fail(
                    503,
                    "Canonical admission response had no valid run identity. This turn will not be retried.",
                )
            accepted = {
                **reservation,
                "id": f"compat:{req.run_id}:accepted",
                "type": "compat.accepted",
                "canonicalRunId": canonical_run_id,
            }
            try:
                self._persist(
                    session_id, accepted["id"], [{"type": "append-run-event", "event": accepted}]
                )
            except (OSError, TranscriptRecordError) as exc:
                with suppress(HTTPException):
                    await self.request(
                        endpoint, "POST", f"/v1/runs/{quote(canonical_run_id, safe='')}/cancel"
                    )
                raise _fail(
                    500,
                    "Canonical run was accepted but its binding could not be persisted; cancellation was attempted.",
                ) from exc
            return self._accepted(req.run_id, session_id, accepted)

    @staticmethod
    def _accepted(run_id: str, session_id: str, binding: Mapping[str, Any]) -> dict[str, Any]:
        return {
            "runId": run_id,
            "sessionId": session_id,
            "mode": binding["mode"],
            "accepted": True,
            "canonicalRunId": binding["canonicalRunId"],
            "runtimeOwner": "canonical-node",
        }

    async def open_stream(
        self, endpoint: CanonicalEndpoint, path: str, body: dict[str, Any] | None = None
    ) -> tuple[httpx.AsyncClient, httpx.Response]:
        client = self._client(endpoint)
        try:
            response = await client.send(
                client.build_request(
                    "GET" if body is None else "POST",
                    path,
                    json=body,
                    timeout=httpx.Timeout(10.0, read=None),
                ),
                stream=True,
            )
            if response.status_code != 200 or "text/event-stream" not in response.headers.get(
                "content-type", ""
            ):
                await response.aclose()
                raise _fail(
                    response.status_code if response.status_code in {404, 409, 410, 422} else 503,
                    "Canonical event stream is unavailable.",
                )
            return client, response
        except (httpx.HTTPError, HTTPException) as exc:
            await client.aclose()
            if isinstance(exc, HTTPException):
                raise
            raise _fail(503, "Canonical event stream is unavailable.") from exc


async def canonical_frames(
    response: httpx.Response, since: int
) -> AsyncIterator[tuple[int, dict[str, Any]]]:
    """Keep the canonical SSE cursor; never renumber or discard structured frames."""
    cursor = since
    frame_id: str | None = None
    data: list[str] = []
    size = 0
    async for line in response.aiter_lines():
        size += len(line)
        if size > 2_000_000:
            raise ValueError("canonical frame too large")
        if line == "":
            if data:
                if frame_id is None or not frame_id.isascii() or not frame_id.isdecimal():
                    raise ValueError("canonical frame has no valid cursor")
                sequence = int(frame_id)
                chunk = json.loads("\n".join(data))
                if not isinstance(chunk, dict):
                    raise ValueError("canonical frame is not an object")
                if sequence <= cursor or (cursor > 0 and sequence != cursor + 1):
                    raise ValueError("canonical sequence is discontinuous")
                cursor = sequence
                yield sequence, chunk
            frame_id, data, size = None, [], 0
        elif line.startswith("id:"):
            frame_id = line[3:].strip()
        elif line.startswith("data:"):
            data.append(line[5:].lstrip(" "))
    if data:
        raise ValueError("canonical stream ended inside a frame")


def project_frame(
    run_id: str, sequence: int, chunk: dict[str, Any], terminal: str | None = None
) -> dict[str, Any]:
    data = chunk.get("data")
    stamp = data.get("ts") if isinstance(data, dict) else None
    event: dict[str, Any] = {
        "type": "canonical",
        "seq": sequence,
        "runId": run_id,
        "ts": stamp or datetime.now(UTC).isoformat(),
        "canonical": {"chunk": chunk, "seq": sequence},
    }
    if chunk.get("type") == "text-delta" and isinstance(chunk.get("delta"), str):
        event.update(type="token", text=chunk["delta"], done=False)
    if chunk.get("type") == "data-zoc-permission" and isinstance(data, dict):
        event.update(
            type="approval", prompt=data.get("reason") or "Review the canonical approval request."
        )
        for key in ("requestId", "planId", "toolName", "selection", "decision"):
            if key in data:
                event[key] = data[key]
    if terminal is not None:
        event.update(type="done", state=terminal, success=terminal == "completed")
    return event


def _terminal(chunk: dict[str, Any]) -> str | None:
    data = chunk.get("data")
    state = data.get("state") if isinstance(data, dict) else None
    return (
        state
        if chunk.get("type") == "data-zoc-run" and isinstance(state, str) and state in _TERMINAL
        else None
    )


def create_canonical_compat_router(adapter: CanonicalCompatibility) -> APIRouter:
    router = APIRouter(dependencies=[Depends(require_admission)])

    @router.post("/v1/agent/run")
    async def run(req: CompatibilityRunRequest) -> dict[str, Any]:
        return await adapter.submit(req)

    @router.post("/v1/agent/decision")
    async def decision(req: CompatibilityDecision) -> dict[str, Any]:
        binding = adapter.binding(req.run_id)
        body: dict[str, Any] = {
            "kind": "plan" if req.plan_id is not None else "tool",
            "decision": "approve" if req.decision in {"approve", "apply"} else "reject",
        }
        if req.plan_id is not None:
            body["planId"] = req.plan_id
        else:
            body.update(requestId=req.request_id, scope="call")
            if req.selection is not None:
                body["selection"] = req.selection.model_dump(by_alias=True, exclude_none=True)
        await adapter.request(
            adapter.endpoint(binding),
            "POST",
            f"/v1/runs/{quote(binding['canonicalRunId'], safe='')}/approvals",
            body,
        )
        return {"runId": req.run_id, "kind": req.kind, "decision": req.decision}

    @router.post("/v1/agent/interject")
    async def interject(req: CompatibilitySteering) -> dict[str, Any]:
        binding = adapter.binding(req.run_id)
        result = await adapter.request(
            adapter.endpoint(binding),
            "POST",
            f"/v1/runs/{quote(binding['canonicalRunId'], safe='')}/steer",
            {"steeringId": req.steering_id, "text": _text(req.text, "interjection")},
        )
        return {**result, "runId": req.run_id}

    @router.post("/v1/agent/runs/{run_id}/cancel")
    async def cancel(run_id: str) -> dict[str, Any]:
        binding = adapter.binding(run_id)
        result = await adapter.request(
            adapter.endpoint(binding),
            "POST",
            f"/v1/runs/{quote(binding['canonicalRunId'], safe='')}/cancel",
        )
        return {"runId": run_id, "accepted": result.get("accepted") is True, "state": "cancelling"}

    async def events_response(run_id: str | None, since_seq: int | None) -> EventSourceResponse:
        if run_id is None:
            raise _fail(422, "runId is required for canonical telemetry.")
        binding = adapter.binding(run_id)
        since = max(since_seq or 0, 0)
        client, response = await adapter.open_stream(
            adapter.endpoint(binding),
            f"/v1/runs/{quote(binding['canonicalRunId'], safe='')}/stream?fromSeq={since}",
        )

        async def events() -> AsyncIterator[dict[str, str]]:
            pending: tuple[int, dict[str, Any]] | None = None
            terminal = None
            try:
                async for frame in canonical_frames(response, since):
                    terminal = _terminal(frame[1]) or terminal
                    if terminal is None:
                        # A pending approval must reach the client before Node
                        # waits for its decision. Buffer only the terminal tail.
                        yield {
                            "id": str(frame[0]),
                            "data": json.dumps(project_frame(run_id, *frame)),
                        }
                    elif pending is not None:
                        yield {
                            "id": str(pending[0]),
                            "data": json.dumps(project_frame(run_id, *pending)),
                        }
                    if terminal is not None:
                        pending = frame
                if pending is not None:
                    yield {
                        "id": str(pending[0]),
                        "data": json.dumps(project_frame(run_id, *pending, terminal)),
                    }
            finally:
                await response.aclose()
                await client.aclose()

        return EventSourceResponse(events())

    @router.get("/v1/agent/events")
    async def events(
        run_id: str | None = Query(default=None, alias="runId"),
        since_seq: int | None = Query(default=None, ge=-1),
    ) -> EventSourceResponse:
        return await events_response(run_id, since_seq)

    @router.get("/v1/agent/runs/{run_id}/events/replay")
    async def replay(
        run_id: str, since_seq: int | None = Query(default=None, ge=-1)
    ) -> dict[str, Any]:
        binding = adapter.binding(run_id)
        endpoint = adapter.endpoint(binding)
        since = max(since_seq or 0, 0)
        active = await adapter.request(
            endpoint,
            "GET",
            f"/v1/sessions/{quote(binding['sessionId'], safe='')}/runs?expectedWorkspaceRoot={quote(endpoint.workspace_root, safe='')}",
        )
        runs = active.get("runs", [])
        record = (
            next(
                (
                    item
                    for item in runs
                    if isinstance(item, dict) and item.get("runId") == binding["canonicalRunId"]
                ),
                None,
            )
            if isinstance(runs, list)
            else None
        )
        upper = record.get("lastSeq") if record else None
        if upper is not None and (type(upper) is not int or upper < 0):
            raise _fail(503, "Canonical replay cursor is invalid.")
        frames: list[tuple[int, dict[str, Any]]] = []
        if upper is None or upper > since:
            client, response = await adapter.open_stream(
                endpoint,
                f"/v1/runs/{quote(binding['canonicalRunId'], safe='')}/stream?fromSeq={since}",
            )
            try:
                async for frame in canonical_frames(response, since):
                    frames.append(frame)
                    if len(frames) > 4096:
                        raise _fail(
                            409, "Replay is too large; resume through the canonical event stream."
                        )
                    if upper is not None and frame[0] >= upper:
                        break
            finally:
                await response.aclose()
                await client.aclose()
        terminal = next(
            (_terminal(chunk) for _, chunk in reversed(frames) if _terminal(chunk)), None
        )
        projected = [
            project_frame(run_id, seq, chunk, terminal if index == len(frames) - 1 else None)
            for index, (seq, chunk) in enumerate(frames)
        ]
        return {
            "runId": run_id,
            "sinceSeq": since_seq,
            "lastSeq": frames[-1][0] if frames else since_seq,
            "closed": terminal is not None,
            "count": len(projected),
            "events": projected,
        }

    @router.get("/v1/agent/runtime")
    async def runtime() -> dict[str, Any]:
        endpoint = adapter.endpoint()
        return {
            "status": "ok",
            "runtimeOwner": "canonical-node",
            "legacyCompatibility": True,
            "workspace_root": endpoint.workspace_root,
            "generation": endpoint.generation,
        }

    async def editor(req: CompletionRequest | InlineEditRequest, path: str) -> StreamingResponse:
        provider, model = _provider(req.provider, req.model)
        if (req.api_key and req.api_key.strip()) or (req.base_url and provider != "local-llamacpp"):
            raise _fail(
                422,
                "Editor credentials and endpoints must be configured through the native runtime.",
            )
        if adapter.offline_policy() and provider != "local-llamacpp":
            raise _fail(409, "Offline mode refuses cloud editor inference.")
        body = req.model_dump(by_alias=True, exclude={"api_key"}, exclude_none=True)
        body.update(provider=provider, model=model)
        client, response = await adapter.open_stream(adapter.endpoint(), path, body)

        async def stream() -> AsyncIterator[bytes]:
            try:
                async for chunk in response.aiter_bytes():
                    yield chunk
            finally:
                await response.aclose()
                await client.aclose()

        return StreamingResponse(
            stream(), media_type="text/event-stream", headers={"Cache-Control": "no-cache"}
        )

    @router.post("/v1/completions")
    async def completions(req: CompletionRequest) -> StreamingResponse:
        return await editor(req, "/v1/completions")

    @router.post("/v1/agent/inline-edit")
    async def inline(req: InlineEditRequest) -> StreamingResponse:
        return await editor(req, "/v1/inline-edit")

    return router
