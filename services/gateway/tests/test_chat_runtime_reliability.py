"""Regressions at the chat pipeline and provider HTTP payload boundaries."""

from __future__ import annotations

import asyncio
import importlib
from types import SimpleNamespace

import httpx
import pytest
from shared_schema.models import Session
from zocai_gateway import model_runtime
from zocai_gateway.app import RunRegistry, create_app
from zocai_gateway.context.steering_compiler import SteeringPayload
from zocai_gateway.context.token_gate import TokenGateResult
from zocai_gateway.errors import ErrorCode
from zocai_gateway.mode_router import AgentRunRequest, ModeRouter
from zocai_gateway.model_allocator import Allocation
from zocai_gateway.model_interface import ModelTier
from zocai_gateway.run_pipeline import DefaultAgentBrain, RunContext, RunPipeline, RuntimeAgentBrain
from zocai_gateway.run_state import RunState
from zocai_gateway.stages import Stage
from zocai_gateway.transcripts import TranscriptStore


def _context() -> RunContext:
    return RunContext(
        allocation=Allocation(ModelTier.LOCAL_SLM, 4000),
        fragments=(),
        steering=SteeringPayload(),
        token_gate=TokenGateResult(fragments=(), dropped=(), token_count=0, window=4000),
        mcp_tools=(),
    )


@pytest.mark.parametrize("provider", ["edge", "anthropic", "groq"])
def test_interjection_reaches_provider_after_matching_tool_result(monkeypatch, provider) -> None:
    payloads = []

    def post(_url, _headers, payload, _timeout, **_kwargs):
        payloads.append(payload)
        return {
            "choices": [{"message": {"content": "done"}, "finish_reason": "stop"}],
            "content": [{"type": "text", "text": "done"}],
            "stop_reason": "end_turn",
        }

    monkeypatch.setattr(model_runtime, "_post_json", post)
    history = [
        {
            "role": "assistant",
            "content": "I will inspect the parser",
            "tool_calls": [{"id": "read-1", "name": "read_file", "arguments": {"path": "a.py"}}],
        },
        {"role": "tool", "tool_call_id": "read-1", "content": "parser source"},
        {"role": "user", "content": "Keep the existing error handling"},
    ]
    model_runtime.generate_with_tools(
        AgentRunRequest(
            prompt="fix parser",
            mode="agent",
            provider=provider,
            model="mock",
            baseUrl="http://provider.test/v1",
            apiKey="explicit-key",
        ),
        system_prompt="system",
        tools=[model_runtime.ToolSpec("read_file", "Read a file", {"type": "object"})],
        tool_history=history,
    )

    messages = payloads[0]["messages"]
    if provider == "groq":
        # The prompted protocol must retain steering and assistant context too.
        prompt = messages[-1]["content"]
        assert prompt.index("I will inspect") < prompt.index("parser source")
        assert prompt.index("parser source") < prompt.index("Keep the existing")
    else:
        assert messages[-1] == {"role": "user", "content": "Keep the existing error handling"}
        if provider == "edge":
            assert messages[-2]["tool_call_id"] == "read-1"
        else:
            assert messages[-2]["content"][0]["tool_use_id"] == "read-1"


@pytest.mark.parametrize("stream", [False, True])
def test_anthropic_provider_names_are_case_insensitive(monkeypatch, stream) -> None:
    requests = []

    def post(url, headers, payload, _timeout, **_kwargs):
        requests.append((url, headers, payload))
        return {"content": [{"type": "text", "text": "hello"}]}

    monkeypatch.setattr(model_runtime, "_post_json", post)
    request = AgentRunRequest(
        prompt="hello", mode="ask", provider=" AnThRoPiC ", model="mock", apiKey="explicit-key"
    )
    generate = model_runtime.generate_text_stream if stream else model_runtime.generate_text
    assert generate(request) == "hello"
    assert requests[0][0] == "https://api.anthropic.com/v1/messages"
    assert requests[0][1]["x-api-key"] == "explicit-key"
    assert "Authorization" not in requests[0][1]


@pytest.mark.parametrize("suffix", ["", "/v1", "/v1/", "/v1/chat/completions"])
def test_local_health_uses_server_root_for_supported_inference_endpoints(
    monkeypatch, suffix
) -> None:
    urls = []

    def factory(**_kwargs):
        return httpx.Client(
            transport=httpx.MockTransport(
                lambda request: urls.append(str(request.url)) or httpx.Response(200)
            )
        )

    monkeypatch.setattr(
        model_runtime,
        "_import_httpx",
        lambda: SimpleNamespace(Client=factory, Timeout=httpx.Timeout, HTTPError=httpx.HTTPError),
    )
    assert model_runtime.probe_local_health(f"http://127.0.0.1:1234{suffix}")
    assert urls == ["http://127.0.0.1:1234/health"]


@pytest.mark.parametrize("partial", [False, True])
@pytest.mark.parametrize(
    "error,code",
    [
        (model_runtime.ProviderAuthError("openai", 401), ErrorCode.PROVIDER_AUTH_INVALID),
        (model_runtime.ModelContextWindowError(5000, 4000), ErrorCode.CONTEXT_WINDOW_EXCEEDED),
        (model_runtime.ModelRuntimeError("provider timed out"), ErrorCode.RUN_FAILED),
    ],
)
def test_failed_ask_turn_closes_with_typed_error_instead_of_success(
    monkeypatch, partial, error, code
) -> None:
    pipeline_module = importlib.import_module("zocai_gateway.run_pipeline")

    def stream(_request, **kwargs):
        if partial:
            kwargs["on_token"]("partial answer")
        raise error

    monkeypatch.setattr(pipeline_module, "generate_text_stream", stream)
    request = AgentRunRequest(prompt="hello", mode="ask", provider="mock", model="mock")
    run = RunRegistry().create(ModeRouter().route(request))
    result = RunPipeline(
        request,
        run.run_id,
        gate=run.emit_gate,
        text_sink=run.enqueue_text,
        close=run.close,
        workspace_root=None,
        failure_sink=lambda reason, code: run.record_failure(reason, code=code),
    ).run()

    assert result.stage is Stage.ERROR_CLOSED
    assert result.ask_text is None
    assert run.state is RunState.FAILED
    frames = run.replay()
    assert frames[-1]["type"] == "error" and frames[-1]["code"] == code
    assert sum(frame["type"] == "error" for frame in frames) == 1
    assert not any(frame.get("done") is True or frame["type"] == "done" for frame in frames)
    assert run.answer_text() == ("partial answer" if partial else "")


@pytest.mark.parametrize("method", ["think", "structured_plan", "edit_plan"])
def test_live_agent_preserves_auth_error_and_does_not_retry_invalid_credentials(
    monkeypatch, method
) -> None:
    pipeline_module = importlib.import_module("zocai_gateway.run_pipeline")
    calls = []
    error = model_runtime.ProviderAuthError("openai", 401)

    def generate(_request, **_kwargs):
        calls.append(True)
        raise error

    monkeypatch.setattr(pipeline_module, "generate_text", generate)
    request = AgentRunRequest(prompt="fix parser", mode="agent", provider="openai", model="mock")
    with pytest.raises(model_runtime.ProviderAuthError) as failure:
        getattr(RuntimeAgentBrain(), method)(request, _context())
    assert failure.value is error
    assert len(calls) == 1


def test_auth_error_from_live_analysis_reaches_terminal_gateway_frame(
    monkeypatch, tmp_path
) -> None:
    pipeline_module = importlib.import_module("zocai_gateway.run_pipeline")
    error = model_runtime.ProviderAuthError("openai", 403)

    def generate(_request, **_kwargs):
        raise error

    monkeypatch.setattr(pipeline_module, "generate_text", generate)
    request = AgentRunRequest(prompt="fix parser", mode="agent", provider="openai", model="mock")
    run = RunRegistry().create(ModeRouter().route(request))
    result = RunPipeline(
        request,
        run.run_id,
        gate=run.emit_gate,
        text_sink=run.enqueue_text,
        close=run.close,
        workspace_root=tmp_path,
        failure_sink=lambda reason, code: run.record_failure(reason, code=code),
    ).run()

    assert result.stage is Stage.ERROR_CLOSED
    assert run.state is RunState.FAILED
    assert run.replay()[-1]["code"] == ErrorCode.PROVIDER_AUTH_INVALID


@pytest.mark.asyncio
async def test_failed_ask_is_not_saved_as_a_successful_assistant_turn(
    monkeypatch, tmp_path
) -> None:
    pipeline_module = importlib.import_module("zocai_gateway.run_pipeline")

    async def inline_thread(function, *args, **kwargs):
        return function(*args, **kwargs)

    def stream(_request, **_kwargs):
        raise model_runtime.ProviderAuthError("openai", 401)

    monkeypatch.setattr(asyncio, "to_thread", inline_thread)
    monkeypatch.setattr(pipeline_module, "generate_text_stream", stream)
    store = TranscriptStore(tmp_path / "sessions")
    session = Session(title="conversation", workspace_root=str(tmp_path))
    store.save_session(session)
    app = create_app(workspace_root=tmp_path, brain=DefaultAgentBrain(), transcripts=store)
    async with httpx.AsyncClient(
        transport=httpx.ASGITransport(app=app), base_url="http://test"
    ) as client:
        response = await client.post(
            "/v1/agent/run",
            json={"prompt": "hello", "mode": "ask", "sessionId": str(session.id)},
        )
        assert response.status_code == 200
        run = app.state.run_registry.get(response.json()["runId"])
        for _ in range(100):
            if not run.worker_active:
                break
            await asyncio.sleep(0.001)
    assert run.state is RunState.FAILED and not run.worker_active
    assert [record["role"] for record in store.list_messages(str(session.id))] == ["user"]
