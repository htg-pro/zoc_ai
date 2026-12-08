from __future__ import annotations

import pytest
from pydantic import ValidationError
from shared_schema.runtime_contracts import CanonicalRuntimeDescriptor


def ready() -> dict[str, object]:
    return {
        "version": 1,
        "state": "ready",
        "generation": 1,
        "workspaceRoot": "/workspace",
        "baseUrl": "http://127.0.0.1:1234",
        "token": "private-launch-token",
    }


def test_native_ready_and_unavailable_descriptor_shapes() -> None:
    parsed = CanonicalRuntimeDescriptor.model_validate(ready())
    assert parsed.generation == 1
    assert "private-launch-token" not in repr(parsed)
    unavailable = CanonicalRuntimeDescriptor.model_validate(
        {"version": 1, "state": "unavailable", "generation": 2, "workspaceRoot": ""}
    )
    assert unavailable.token is None and unavailable.base_url is None


@pytest.mark.parametrize("generation", [True, False, 0, -1, 1.0, "1", None])
def test_generation_is_a_strict_positive_native_integer(generation: object) -> None:
    with pytest.raises(ValidationError):
        CanonicalRuntimeDescriptor.model_validate({**ready(), "generation": generation})


@pytest.mark.parametrize("missing", ["token", "baseUrl", "workspaceRoot", "version"])
def test_ready_descriptor_requires_launch_fields(missing: str) -> None:
    payload = ready()
    del payload[missing]
    with pytest.raises(ValidationError):
        CanonicalRuntimeDescriptor.model_validate(payload)


def test_unavailable_descriptor_cannot_retain_credentials() -> None:
    with pytest.raises(ValidationError):
        CanonicalRuntimeDescriptor.model_validate({**ready(), "state": "unavailable"})
