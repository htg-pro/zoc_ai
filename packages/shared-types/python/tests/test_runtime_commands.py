"""Strict argv and command ownership contract regressions."""

import pytest
from pydantic import ValidationError
from shared_schema.runtime_contracts import RuntimeCommandInput, RuntimeCommandRequest


def test_argv_preserves_whitespace_metacharacters_and_empty_arguments() -> None:
    command = RuntimeCommandInput(command="python", args=["a script.py", "$(dangerous)", ""])
    assert command.model_dump(by_alias=True)["args"] == ["a script.py", "$(dangerous)", ""]


@pytest.mark.parametrize(
    "payload",
    [
        {"command": "node test.js", "args": "test.js"},
        {"command": "", "args": []},
        {"command": "node", "args": ["\0"]},
        {"command": "node", "args": [], "shell": True},
        {"command": "node", "args": [], "timeoutMs": 900001},
        {"command": "node", "args": ["x"] * 257},
    ],
)
def test_invalid_or_unbounded_command_inputs_are_rejected(payload: dict[str, object]) -> None:
    with pytest.raises(ValidationError):
        RuntimeCommandInput.model_validate(payload)


def test_command_admission_requires_explicit_owner_and_workspace_generation() -> None:
    with pytest.raises(ValidationError):
        RuntimeCommandRequest.model_validate({"command": "node", "args": []})
