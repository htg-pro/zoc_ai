"""The approval event's `operation`, and why only a terminal gate carries one.

The renderer draws "Always allow git commit" under an approval card and it was inert: every emitter built
`ApprovalEvent` from `prompt` alone, so `allowlistPrefix` had no command to take a prefix of. It is filled
now — for the gates whose target *is* a command line, and deliberately not for the ones whose target is a
path, because a two-word prefix of a path is not a command and would put nonsense in
`commandAllowlist`.
"""

from __future__ import annotations

from typing import Any

from shared_schema.agent_events import ApprovalEvent
from zocai_gateway.mode_router import AgentRunRequest
from zocai_gateway.plan import AgentPlan, EditStep
from zocai_gateway.react import ReActExecutor, ToolCall


class _Decision:
    """A policy verdict that asks the user, which is the only branch that emits an approval."""

    effect = "prompt"
    reason = "Shell access needs confirmation."


class _Rejected:
    decision = "reject"


def _approvals(call: ToolCall) -> list[ApprovalEvent]:
    """Dispatch one call through the permission gate and collect the approvals it emitted."""
    seen: list[Any] = []

    class _Executor(ReActExecutor):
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
        emit=seen.append,
        check_permission=lambda _kind, _name, _target: _Decision(),
        # A rejection is enough: the gate emits its approval *before* waiting, and rejecting keeps the
        # dispatch away from a toolset this test does not build.
        wait_for_permission=lambda _timeout: _Rejected(),
    )
    executor._dispatch(call)
    return [event for event in seen if isinstance(event, ApprovalEvent)]


def test_a_shell_gate_carries_the_command_line() -> None:
    approvals = _approvals(
        ToolCall(id="c1", name="run_shell", arguments={"argv": ["git", "commit", "-m", "wip"]})
    )

    assert len(approvals) == 1
    assert approvals[0].operation == "git commit -m wip"


def test_a_write_gate_carries_no_operation() -> None:
    """The target is a path here, and "always allow src/a.py" is not a command."""
    approvals = _approvals(
        ToolCall(id="c2", name="write_file", arguments={"path": "src/a.py", "content": "x"})
    )

    assert len(approvals) == 1
    assert approvals[0].operation is None
