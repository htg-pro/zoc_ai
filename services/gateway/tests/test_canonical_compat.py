"""Socket-free production compatibility and conversation migration checks."""

from __future__ import annotations

import asyncio
import json
from collections.abc import Callable
from dataclasses import replace
from pathlib import Path
from typing import Any

import httpx
import pytest
from fastapi import FastAPI, HTTPException
from shared_schema.models import Session
from zocai_gateway.app import create_app
from zocai_gateway.auth import STATE_SETTINGS_KEY
from zocai_gateway.canonical_compat import (
    DESCRIPTOR_ENV,
    CanonicalCompatibility,
    CanonicalEndpoint,
    create_canonical_compat_router,
    read_canonical_endpoint,
)
from zocai_gateway.mode_router import AgentRunRequest
from zocai_gateway.settings import GatewaySettings
from zocai_gateway.transcripts import TranscriptStore


class Fixture:
    def __init__(
        self, tmp_path: Path, handler: Callable[[httpx.Request], httpx.Response] | None = None
    ) -> None:
        self.root = tmp_path / "workspace"
        self.root.mkdir()
        self.store = TranscriptStore(tmp_path / "sessions")
        self.session = Session(
            title="Existing",
            workspace_root=str(self.root),
            provider="llamacpp",
            model="selected-model",
        )
        self.store.save_session(self.session)
        self.endpoint = CanonicalEndpoint(
            "http://127.0.0.1:43111", "private-launch-token", str(self.root), "launch-1"
        )
        self.calls: list[httpx.Request] = []

        def respond(request: httpx.Request) -> httpx.Response:
            self.calls.append(request)
            assert request.headers["authorization"] == f"Bearer {self.endpoint.token}"
            if handler:
                return handler(request)
            if request.url.path == "/v1/runs":
                return httpx.Response(200, json={"runId": "node-run-1", "queuePosition": 0})
            return httpx.Response(202, json={"accepted": True})

        self.transport = httpx.MockTransport(respond)
        self.adapter = self.new_adapter()
        self.app = FastAPI()
        setattr(self.app.state, STATE_SETTINGS_KEY, GatewaySettings())
        self.app.include_router(create_canonical_compat_router(self.adapter))

    def new_adapter(self) -> CanonicalCompatibility:
        def get_session(identifier: str) -> Session | None:
            return next(
                (
                    session
                    for session in self.store.load_sessions()
                    if str(session.id) == identifier
                ),
                None,
            )

        def make_session(req: AgentRunRequest) -> Session:
            session = Session(
                title=req.prompt[:80],
                workspace_root=str(self.root),
                provider=req.provider,
                model=req.model,
            )
            self.store.save_session(session)
            return session

        return CanonicalCompatibility(
            store=self.store,
            get_session=get_session,
            create_session=make_session,
            workspace_root=lambda: str(self.root),
            endpoint_reader=lambda: self.endpoint,
            transport=self.transport,
        )

    def body(self, **overrides: Any) -> dict[str, Any]:
        return {
            "runId": "legacy-run-1",
            "sessionId": str(self.session.id),
            "prompt": "Explain this code",
            "mode": "ask",
            **overrides,
        }

    def post(self, path: str, body: dict[str, Any]) -> httpx.Response:
        return asyncio.run(self.request("POST", path, body))

    async def request(
        self, method: str, path: str, body: dict[str, Any] | None = None
    ) -> httpx.Response:
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=self.app), base_url="http://127.0.0.1"
        ) as client:
            return await client.request(method, path, json=body)


def test_admission_migrates_text_once_and_keeps_selected_settings(tmp_path: Path) -> None:
    fixture = Fixture(tmp_path)
    body = fixture.body(
        history=[
            {"role": "user", "content": "Earlier question"},
            {"role": "assistant", "content": "Earlier answer"},
        ],
        temperature=0.3,
        topP=0.8,
        topK=42,
        repeatPenalty=1.1,
        maxTokens=900,
        reasoningEffort="high",
        baseUrl="http://127.0.0.1:43112/v1",
        permission={
            "trust": "trusted",
            "runMode": "allowlist",
            "commandAllowlist": ["pytest"],
            "protectDotfiles": True,
        },
        context={"activeFile": "app.py", "selection": "unsaved = 42"},
    )
    first = fixture.post("/v1/agent/run", body)
    second = fixture.post("/v1/agent/run", body)
    assert first.status_code == second.status_code == 200
    assert first.json() == second.json()
    assert first.json()["canonicalRunId"] == "node-run-1"
    assert len(fixture.calls) == 1
    submitted = json.loads(fixture.calls[0].content)
    assert submitted["modelRef"] == {
        "provider": "local-llamacpp",
        "modelId": "selected-model",
        "baseUrl": body["baseUrl"],
    }
    assert submitted["sampling"] == {
        key: body[key] for key in ("temperature", "topP", "topK", "repeatPenalty", "maxTokens")
    }
    assert submitted["reasoningEffort"] == "high"
    assert submitted["userMessageId"] == "legacy-user:legacy-run-1"
    assert submitted["workspaceGeneration"] == "launch-1"
    assert submitted["policy"]["protectExternal"] is True
    assert submitted["policy"]["commandAllowlist"] == ["pytest"]
    assert submitted["contextManifest"]["entries"][0]["kind"] == "summary"
    assert submitted["mentions"][0]["content"] == "unsaved = 42"
    snapshot = fixture.store.snapshot(str(fixture.session.id))
    assert [record["parts"][0]["text"] for record in snapshot["messages"]] == [
        "Earlier question",
        "Earlier answer",
    ]
    assert [event["type"] for event in snapshot["runJournal"]] == [
        "compat.requested",
        "compat.accepted",
    ]
    assert "private-launch-token" not in json.dumps(snapshot)
    assert "Explain this code" not in json.dumps(snapshot["messages"])


def test_existing_durable_history_wins_over_stale_client_history(tmp_path: Path) -> None:
    fixture = Fixture(tmp_path)
    fixture.store.append_message(
        str(fixture.session.id),
        {
            "id": "stored-user",
            "role": "user",
            "parts": [{"type": "text", "text": "Durable question"}],
        },
    )
    response = fixture.post(
        "/v1/agent/run",
        fixture.body(history=[{"role": "assistant", "content": "Stale client copy"}]),
    )
    assert response.status_code == 200
    assert [item["id"] for item in fixture.store.list_messages(str(fixture.session.id))] == [
        "stored-user"
    ]
    assert "history" not in json.loads(fixture.calls[0].content)


def test_retry_after_gateway_restart_reattaches_without_resubmission(tmp_path: Path) -> None:
    fixture = Fixture(tmp_path)
    request = AgentRunRequest.model_validate(fixture.body())
    first = asyncio.run(fixture.adapter.submit(request))
    second = asyncio.run(fixture.new_adapter().submit(request))
    assert first == second
    assert len(fixture.calls) == 1
    changed = fixture.post("/v1/agent/run", fixture.body(prompt="Different request"))
    assert changed.status_code == 409
    assert len(fixture.calls) == 1


def test_concurrent_retries_coalesce_into_one_canonical_submission(tmp_path: Path) -> None:
    fixture = Fixture(tmp_path)
    request = AgentRunRequest.model_validate(fixture.body())

    async def submit_twice() -> list[dict[str, Any]]:
        return list(
            await asyncio.gather(fixture.adapter.submit(request), fixture.adapter.submit(request))
        )

    results = asyncio.run(submit_twice())
    assert results[0] == results[1]
    assert len(fixture.calls) == 1


def test_lost_admission_response_is_not_repeated_after_restart(tmp_path: Path) -> None:
    def lost(request: httpx.Request) -> httpx.Response:
        raise httpx.ReadError("connection lost after possible admission", request=request)

    fixture = Fixture(tmp_path, lost)
    response = fixture.post("/v1/agent/run", fixture.body())
    assert response.status_code == 503
    with pytest.raises(HTTPException) as error:
        asyncio.run(fixture.new_adapter().submit(AgentRunRequest.model_validate(fixture.body())))
    assert error.value.status_code == 409
    assert len(fixture.calls) == 1


def test_failed_reservation_never_starts_canonical_inference(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fixture = Fixture(tmp_path)

    def fail(*args: Any, **kwargs: Any) -> dict[str, Any]:
        raise OSError("disk full")

    monkeypatch.setattr(fixture.store, "apply_operations", fail)
    response = fixture.post("/v1/agent/run", fixture.body())
    assert response.status_code == 500
    assert not fixture.calls


def test_failed_binding_cancels_the_known_canonical_run(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fixture = Fixture(tmp_path)
    original = fixture.store.apply_operations

    def fail_binding(*args: Any, **kwargs: Any) -> dict[str, Any]:
        if kwargs["operation_id"].endswith(":accepted"):
            raise OSError("disk full")
        return original(*args, **kwargs)

    monkeypatch.setattr(fixture.store, "apply_operations", fail_binding)
    response = fixture.post("/v1/agent/run", fixture.body())
    assert response.status_code == 500
    assert [request.url.path for request in fixture.calls] == [
        "/v1/runs",
        "/v1/runs/node-run-1/cancel",
    ]
    assert fixture.post("/v1/agent/run", fixture.body()).status_code == 409
    assert len(fixture.calls) == 2


@pytest.mark.parametrize(
    "change",
    [
        {"runId": None},
        {"provider": "unsupported"},
        {"apiKey": "secret"},
        {"temperature": -1},
        {"reviewChanges": True},
        {"mode": "agent", "workspaceRoot": "/another-project"},
    ],
)
def test_invalid_or_unsupported_requests_do_not_start_inference(
    tmp_path: Path, change: dict[str, Any]
) -> None:
    fixture = Fixture(tmp_path)
    response = fixture.post("/v1/agent/run", fixture.body(**change))
    assert response.status_code in {409, 422}
    assert not fixture.calls
    assert not fixture.store.snapshot(str(fixture.session.id))["runJournal"]


def test_missing_session_is_created_and_retry_uses_its_durable_binding(tmp_path: Path) -> None:
    fixture = Fixture(tmp_path)
    body = fixture.body(sessionId=None, provider="gemini", model="gemini-test")
    response = fixture.post("/v1/agent/run", body)
    assert response.status_code == 200
    assert response.json()["sessionId"] != str(fixture.session.id)
    assert fixture.post("/v1/agent/run", body).json() == response.json()
    assert len(fixture.store.load_sessions()) == 2
    assert json.loads(fixture.calls[0].content)["modelRef"]["provider"] == "google-ai-studio"


def test_precise_approvals_steering_and_cancellation_forward_to_bound_run(tmp_path: Path) -> None:
    fixture = Fixture(tmp_path)
    assert fixture.post("/v1/agent/run", fixture.body()).status_code == 200
    coarse = fixture.post(
        "/v1/agent/decision",
        {
            "runId": "legacy-run-1",
            "kind": "review",
            "decision": "apply",
            "acceptedPaths": ["app.py"],
        },
    )
    assert coarse.status_code == 422
    precise = fixture.post(
        "/v1/agent/decision",
        {
            "runId": "legacy-run-1",
            "kind": "review",
            "decision": "apply",
            "requestId": "approval-1",
            "selection": {"proposalId": "a" * 64, "hunkIds": ["hunk-1"], "acceptedFiles": []},
        },
    )
    assert precise.status_code == 200
    assert json.loads(fixture.calls[-1].content) == {
        "kind": "tool",
        "decision": "approve",
        "scope": "call",
        "requestId": "approval-1",
        "selection": {"proposalId": "a" * 64, "hunkIds": ["hunk-1"], "acceptedFiles": []},
    }
    assert (
        fixture.post(
            "/v1/agent/decision",
            {"runId": "legacy-run-1", "kind": "plan", "decision": "reject", "planId": "plan-1"},
        ).status_code
        == 200
    )
    assert json.loads(fixture.calls[-1].content) == {
        "kind": "plan",
        "decision": "reject",
        "planId": "plan-1",
    }
    assert (
        fixture.post(
            "/v1/agent/interject", {"runId": "legacy-run-1", "text": "More context"}
        ).status_code
        == 422
    )
    assert (
        fixture.post(
            "/v1/agent/interject",
            {"runId": "legacy-run-1", "steeringId": "steering-1", "text": "More context"},
        ).status_code
        == 200
    )
    assert json.loads(fixture.calls[-1].content)["steeringId"] == "steering-1"
    assert fixture.post("/v1/agent/runs/legacy-run-1/cancel", {}).status_code == 200
    assert fixture.calls[-1].url.path == "/v1/runs/node-run-1/cancel"


def test_runtime_generation_change_blocks_all_old_run_controls(tmp_path: Path) -> None:
    fixture = Fixture(tmp_path)
    assert fixture.post("/v1/agent/run", fixture.body()).status_code == 200
    fixture.endpoint = replace(fixture.endpoint, generation="launch-2", token="new-launch-token")
    assert fixture.post("/v1/agent/run", fixture.body()).status_code == 409
    assert fixture.post("/v1/agent/runs/legacy-run-1/cancel", {}).status_code == 409
    assert (
        asyncio.run(fixture.request("GET", "/v1/agent/events?runId=legacy-run-1")).status_code
        == 409
    )
    assert len(fixture.calls) == 1


def _sse(frames: list[tuple[int, dict[str, Any]]]) -> str:
    return "".join(f"id: {seq}\ndata: {json.dumps(chunk)}\n\n" for seq, chunk in frames)


def test_event_projection_preserves_every_canonical_chunk_and_cursor(tmp_path: Path) -> None:
    frames: list[tuple[int, dict[str, Any]]] = [
        (1, {"type": "start", "messageId": "assistant-1"}),
        (2, {"type": "text-delta", "id": "text-1", "delta": "Answer"}),
        (
            3,
            {
                "type": "data-zoc-permission",
                "data": {
                    "type": "permission-request",
                    "requestId": "approval-1",
                    "toolName": "write_file",
                    "reason": "Allow this precise change?",
                    "seq": 3,
                },
            },
        ),
        (4, {"type": "tool-output-available", "toolCallId": "tool-1", "output": {"passed": True}}),
        (5, {"type": "data-zoc-run", "data": {"state": "completed", "seq": 5}}),
        (6, {"type": "finish", "finishReason": "stop"}),
    ]

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/runs":
            return httpx.Response(200, json={"runId": "node-run-1"})
        since = int(request.url.params.get("fromSeq", "0"))
        return httpx.Response(
            200,
            text=_sse([frame for frame in frames if frame[0] > since]),
            headers={"content-type": "text/event-stream"},
        )

    fixture = Fixture(tmp_path, handler)
    fixture.post("/v1/agent/run", fixture.body())
    response = asyncio.run(
        fixture.request("GET", "/v1/agent/events?runId=legacy-run-1&since_seq=1")
    )
    assert response.status_code == 200
    events = [
        json.loads(line[6:]) for line in response.text.splitlines() if line.startswith("data: ")
    ]
    assert [event["seq"] for event in events] == [2, 3, 4, 5, 6]
    assert [event["canonical"]["chunk"] for event in events] == [
        chunk for seq, chunk in frames if seq > 1
    ]
    assert events[0]["type"] == "token" and events[0]["text"] == "Answer"
    assert events[1]["requestId"] == "approval-1"
    assert events[-1]["type"] == "done" and events[-1]["success"] is True
    assert events[-2]["type"] == "canonical"


def test_replay_stops_at_the_snapshot_cursor_of_an_active_run(tmp_path: Path) -> None:
    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/runs":
            return httpx.Response(200, json={"runId": "node-run-1"})
        if request.url.path.endswith("/runs"):
            return httpx.Response(200, json={"runs": [{"runId": "node-run-1", "lastSeq": 2}]})
        return httpx.Response(
            200,
            text=_sse(
                [
                    (1, {"type": "start"}),
                    (2, {"type": "text-delta", "delta": "partial"}),
                    (3, {"type": "future-chunk"}),
                ]
            ),
            headers={"content-type": "text/event-stream"},
        )

    fixture = Fixture(tmp_path, handler)
    fixture.post("/v1/agent/run", fixture.body())
    response = asyncio.run(fixture.request("GET", "/v1/agent/runs/legacy-run-1/events/replay"))
    assert response.status_code == 200
    assert response.json()["lastSeq"] == 2
    assert response.json()["count"] == 2
    assert response.json()["closed"] is False


@pytest.mark.parametrize(
    "path,canonical,body",
    [
        (
            "/v1/completions",
            "/v1/completions",
            {"prefix": "const ", "suffix": "", "language": "typescript", "filePath": "app.ts"},
        ),
        (
            "/v1/agent/inline-edit",
            "/v1/inline-edit",
            {"instruction": "simplify", "code": "x + 0", "filePath": "app.py"},
        ),
    ],
)
def test_editor_inference_forwards_the_original_sse_without_python_generation(
    tmp_path: Path, path: str, canonical: str, body: dict[str, Any]
) -> None:
    original = 'event: token\ndata: {"text":"edited"}\n\nevent: done\ndata: {"text":"edited"}\n\n'
    fixture = Fixture(
        tmp_path,
        lambda request: httpx.Response(
            200, text=original, headers={"content-type": "text/event-stream"}
        ),
    )
    response = fixture.post(path, {**body, "provider": "llamacpp", "model": "selected-model"})
    assert response.status_code == 200 and response.text == original
    assert fixture.calls[-1].url.path == canonical
    submitted = json.loads(fixture.calls[-1].content)
    assert submitted["provider"] == "local-llamacpp"
    assert "apiKey" not in submitted and "baseUrl" not in submitted
    assert (
        fixture.post(
            path, {**body, "provider": "llamacpp", "model": "selected-model", "apiKey": "secret"}
        ).status_code
        == 422
    )
    assert len(fixture.calls) == 1


def test_production_app_mount_refuses_unavailable_runtime_without_python_fallback(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    fixture = Fixture(tmp_path)
    monkeypatch.delenv(DESCRIPTOR_ENV, raising=False)

    def forbidden(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("the legacy Python engine must not run")

    monkeypatch.setattr("zocai_gateway.app.execute_run", forbidden)
    app = create_app(workspace_root=fixture.root, transcripts=fixture.store, lazy_index=True)
    fixture.app = app
    assert fixture.post("/v1/agent/run", fixture.body()).status_code == 503
    assert not app.state.run_registry.active()
    assert not fixture.calls


def test_production_app_mount_uses_canonical_adapter_and_identifies_owner(tmp_path: Path) -> None:
    fixture = Fixture(tmp_path)
    fixture.app = create_app(
        workspace_root=fixture.root,
        transcripts=fixture.store,
        lazy_index=True,
        canonical_runtime=fixture.adapter,
    )
    assert fixture.post("/v1/agent/run", fixture.body()).status_code == 200
    response = asyncio.run(fixture.request("GET", "/v1/agent/runtime"))
    assert response.json()["runtimeOwner"] == "canonical-node"
    assert not fixture.app.state.run_registry.active()
    matching = [
        route for route in fixture.app.routes if getattr(route, "path", None) == "/v1/agent/run"
    ]
    assert len(matching) == 1


def test_approval_prompt_is_delivered_before_waiting_for_another_canonical_chunk(
    tmp_path: Path,
) -> None:
    class WaitingForApproval(httpx.AsyncByteStream):
        async def __aiter__(self):  # type: ignore[no-untyped-def]
            yield _sse(
                [(1, {"type": "data-zoc-permission", "data": {"requestId": "approval-1"}})]
            ).encode()
            raise AssertionError("the model is waiting for this approval to reach the client")

    def handler(request: httpx.Request) -> httpx.Response:
        if request.url.path == "/v1/runs":
            return httpx.Response(200, json={"runId": "node-run-1"})
        return httpx.Response(
            200, stream=WaitingForApproval(), headers={"content-type": "text/event-stream"}
        )

    fixture = Fixture(tmp_path, handler)
    fixture.post("/v1/agent/run", fixture.body())

    async def first_event() -> dict[str, Any]:
        route = next(
            route
            for route in fixture.app.routes
            if getattr(route, "path", None) == "/v1/agent/events"
        )
        response = await route.endpoint("legacy-run-1", None)  # type: ignore[attr-defined]
        first = await anext(response.body_iterator)
        await response.body_iterator.aclose()
        return json.loads(first["data"])

    assert asyncio.run(first_event())["requestId"] == "approval-1"


@pytest.mark.parametrize(
    "change",
    [
        {"state": "unavailable"},
        {"version": 2},
        {"baseUrl": "http://example.com:1234"},
        {"baseUrl": "http://127.0.0.1:1234/path"},
        {"token": ""},
    ],
)
def test_descriptor_refuses_invalid_or_unavailable_launch_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, change: dict[str, Any]
) -> None:
    path = tmp_path / "descriptor.json"
    path.write_text(
        json.dumps(
            {
                "version": 1,
                "state": "ready",
                "baseUrl": "http://127.0.0.1:43111",
                "token": "private-launch-token",
                "workspaceRoot": str(tmp_path),
                "generation": 1,
                **change,
            }
        )
    )
    path.chmod(0o600)
    monkeypatch.setenv(DESCRIPTOR_ENV, str(path))
    with pytest.raises(HTTPException) as error:
        read_canonical_endpoint()
    assert error.value.status_code == 503
    assert "private-launch-token" not in str(error.value)


def test_descriptor_is_read_again_after_runtime_restarts(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "descriptor.json"
    payload = {
        "version": 1,
        "state": "ready",
        "baseUrl": "http://127.0.0.1:43111",
        "token": "old-token",
        "workspaceRoot": str(tmp_path),
        "generation": 1,
    }
    path.write_text(json.dumps(payload))
    path.chmod(0o600)
    monkeypatch.setenv(DESCRIPTOR_ENV, str(path))
    first = read_canonical_endpoint()
    path.write_text(json.dumps({**payload, "generation": 2, "token": "new-token"}))
    second = read_canonical_endpoint()
    assert second.generation != first.generation
    assert second.token == "new-token"
    assert "new-token" not in repr(second)


def test_native_descriptor_generation_is_bound_to_the_unique_launch_path(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    first_path = tmp_path / "first-launch.json"
    second_path = tmp_path / "second-launch.json"
    payload = {
        "version": 1,
        "state": "ready",
        "baseUrl": "http://127.0.0.1:1234",
        "token": "private-token",
        "workspaceRoot": str(tmp_path),
        "generation": 1,
    }
    first_path.write_text(json.dumps(payload))
    second_path.write_text(json.dumps(payload))
    first_path.chmod(0o600)
    second_path.chmod(0o600)
    monkeypatch.setenv(DESCRIPTOR_ENV, str(first_path))
    first = read_canonical_endpoint()
    monkeypatch.setenv(DESCRIPTOR_ENV, str(second_path))
    second = read_canonical_endpoint()
    assert first.generation.endswith(":1") and second.generation.endswith(":1")
    assert first.generation != second.generation
