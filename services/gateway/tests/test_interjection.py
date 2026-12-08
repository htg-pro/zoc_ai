"""Interjection: words typed while a run is going reach that run's loop.

The renderer's dock has always said "Steer the agent, or add context…" and there was no endpoint behind
it, so a reply during a live run was refused with a sentence. These pin the three things the composer
depends on: the queue is per run and drains once, a settled run refuses instead of swallowing, and the
drained text lands in the transcript as a user turn before the next model request rather than between a
tool call and its observation.
"""

from __future__ import annotations

from typing import Any

from fastapi.testclient import TestClient
from zocai_gateway.app import _Run, create_app
from zocai_gateway.mode_router import AgentRunRequest, ModeRouter
from zocai_gateway.plan import AgentPlan, EditStep
from zocai_gateway.react import ToolHistory
from zocai_gateway.run_pipeline import DefaultAgentBrain


def _run(run_id: str = "r1") -> _Run:
    path = ModeRouter().route(AgentRunRequest(prompt="go", mode="agent"))
    return _Run(run_id=run_id, path=path)


# ── the queue on the channel ────────────────────────────────────────────────


def test_interjection_is_queued_and_drains_once() -> None:
    run = _run()

    assert run.interject("check the tests too") is True
    assert run.drain_interjections() == ["check the tests too"]
    # Drained means taken: a second step must not re-read the same message.
    assert run.drain_interjections() == []


def test_blank_text_is_not_a_message() -> None:
    run = _run()
    assert run.interject("   \n ") is False
    assert run.drain_interjections() == []


def test_a_settled_run_refuses_rather_than_swallowing() -> None:
    run = _run()
    run.close()

    assert run.interject("too late") is False
    assert run.drain_interjections() == []


def test_interjecting_does_not_disturb_the_decision_waiters() -> None:
    """An interjection is not a decision, and must not wake an approval waiter.

    Sharing the decision condition would make every queued message look like an answer to whatever gate
    a producer is blocked on, which is how a run gets approved by a typo.
    """
    run = _run()
    run.interject("keep going")

    assert run.decisions == []
    assert run.wait_for_approval_decision(timeout=0.01) is None


# ── the endpoint ────────────────────────────────────────────────────────────


def test_endpoint_accepts_for_a_live_run() -> None:
    client = TestClient(create_app(drive=False, brain=DefaultAgentBrain()))
    run_id = client.post("/v1/agent/run", json={"prompt": "hi", "mode": "ask"}).json()["runId"]

    body = client.post(
        "/v1/agent/interject", json={"runId": run_id, "text": "also the docs"}
    ).json()
    assert body == {"runId": run_id, "accepted": True}


def test_endpoint_reports_refusal_for_an_untracked_run_without_failing() -> None:
    """`accepted: false`, not a 404.

    The renderer's fallback for a refusal is to queue the text and send it as the next turn, and that is
    the right answer for a run that finished, a run that was forgotten, and a race with completion alike.
    A 404 would make it print an error for a message it can still deliver.
    """
    client = TestClient(create_app(drive=False))
    response = client.post("/v1/agent/interject", json={"runId": "nope", "text": "hello"})

    assert response.status_code == 200
    assert response.json()["accepted"] is False


def test_endpoint_rejects_an_empty_body_field() -> None:
    client = TestClient(create_app(drive=False))
    assert client.post("/v1/agent/interject", json={"runId": "r", "text": ""}).status_code == 422


# ── the loop reads it ───────────────────────────────────────────────────────


def test_history_records_an_interjection_as_a_user_turn() -> None:
    history = ToolHistory()
    history.append_user("stop touching the lockfile")

    assert history.as_messages() == [{"role": "user", "content": "stop touching the lockfile"}]


def test_the_executor_folds_pending_text_before_each_request() -> None:
    """The drain happens at the top of the step, which is what the ordering guarantee rests on.

    Asserted through `ReActExecutor.run` rather than through the private drain: the claim is about *when*
    the words appear in the transcript, and the only observer of that is the model boundary.
    """
    from zocai_gateway.react import ReActExecutor

    seen: list[list[dict[str, Any]]] = []
    pending = [["read the failing test first"], []]

    def tool_model(_request: Any, **kwargs: Any) -> Any:
        seen.append(list(kwargs["tool_history"]))

        class _Response:
            finish_reason = "stop"
            text = ""

            def __init__(self) -> None:
                self.tool_calls: list[Any] = []

        return _Response()

    class _Executor(ReActExecutor):
        """The loop, with the two collaborators a transcript assertion does not need.

        A slots dataclass cannot be monkeypatched, and building a real toolset and plan here would make
        this a test of the planner. Overriding the two seams keeps it a test of the ordering.
        """

        def _system_prompt(self) -> str:
            return "sys"

        def _mcp_specs(self) -> list[Any]:
            return []

    executor = _Executor(
        toolset=None,  # type: ignore[arg-type]
        orchestrator=None,  # type: ignore[arg-type]
        plan=AgentPlan(
            steps=[EditStep(file="a.py", action="create", rationale="create module a")],
            confidence=1.0,
        ),
        request=AgentRunRequest(prompt="go", mode="agent"),
        context=None,  # type: ignore[arg-type]
        emit=lambda _event: None,
        run_with_tools=tool_model,
        interject_source=lambda: pending.pop(0) if pending else [],
    )

    executor.run()

    assert seen[0] == [{"role": "user", "content": "read the failing test first"}]
