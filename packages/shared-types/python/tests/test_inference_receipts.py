"""Canonical inference receipts preserve precision and refuse invented measurements."""

from copy import deepcopy

import pytest
from pydantic import ValidationError
from shared_schema.message_parts import InferenceReceipt, UsagePart
from shared_schema.runtime_contracts import RuntimeRunInferenceResponse

RECEIPT: dict[str, object] = {
    "requestId": "request-1",
    "providerId": "local-llamacpp",
    "modelId": "local:model",
    "runtimePid": 123,
    "clock": "linux-clock-monotonic-ns",
    "clockId": "process-1",
    "requestStartedNs": "10000000000000000001",
    "firstOutputNs": "10000000000100000001",
    "completedNs": "10000000000300000001",
    "firstOutputKind": "text",
    "outputTokens": 6,
    "source": "runtime-provider-usage",
    "status": "completed",
    "usageComplete": True,
    "providerResponseId": "completion-1",
    "finishReason": "stop",
    "error": None,
    "nativeTimings": {
        "source": "llama-server-timings",
        "promptTokens": 20,
        "promptMs": 50,
        "predictedTokens": 6,
        "predictedMs": 200,
    },
    "nativeTimingsUnavailableReason": None,
}


def test_receipt_wire_roundtrip_preserves_nanosecond_precision() -> None:
    receipt = InferenceReceipt.model_validate(RECEIPT)
    assert receipt.model_dump(by_alias=True) == RECEIPT
    assert int(receipt.first_output_ns or "0") - int(receipt.request_started_ns) == 100_000_000


@pytest.mark.parametrize(
    "changes",
    [
        {"requestStartedNs": "1.5"},
        {"firstOutputNs": "0001"},
        {"completedNs": "10000000000000000000"},
        {"firstOutputNs": "10000000000400000001"},
        {"firstOutputNs": None},
        {"firstOutputKind": None},
        {"outputTokens": None},
        {"outputTokens": -1},
        {"finishReason": None},
        {"status": "failed"},
        {"providerId": "openai"},
        {"providerResponseId": None},
        {"nativeTimingsUnavailableReason": "contradictory"},
        {"error": {"code": "failure", "message": "failed"}},
        {"rawResponse": "must never be persisted"},
    ],
)
def test_inconsistent_or_untrusted_receipt_is_rejected(changes: dict[str, object]) -> None:
    payload = deepcopy(RECEIPT)
    payload.update(changes)
    with pytest.raises(ValidationError):
        InferenceReceipt.model_validate(payload)


@pytest.mark.parametrize(
    "timings",
    [
        {"predictedTokens": 5},
        {"predictedMs": 0},
        {"predictedMs": -1},
        {"predictedMs": float("inf")},
        {"promptMs": float("nan")},
        {"promptMs": 200},
        {"source": "estimated-from-characters"},
    ],
)
def test_invalid_native_timings_remain_unavailable(timings: dict[str, object]) -> None:
    payload = deepcopy(RECEIPT)
    payload["nativeTimings"] = {
        "source": "llama-server-timings",
        "promptTokens": 20,
        "promptMs": 50,
        "predictedTokens": 6,
        "predictedMs": 200,
        **timings,
    }
    with pytest.raises(ValidationError):
        InferenceReceipt.model_validate(payload)


def test_completed_stream_without_token_counter_carries_no_throughput_claim() -> None:
    payload = {**RECEIPT, "outputTokens": None, "usageComplete": False, "nativeTimings": None}
    receipt = InferenceReceipt.model_validate(payload)
    assert receipt.output_tokens is None
    assert not receipt.usage_complete


@pytest.mark.parametrize("status", ["failed", "cancelled"])
def test_partial_terminal_receipt_requires_error_and_incomplete_usage(status: str) -> None:
    payload = {
        **RECEIPT,
        "status": status,
        "outputTokens": None,
        "usageComplete": False,
        "nativeTimings": None,
        "error": {"code": "cancelled", "message": "The request stopped."},
    }
    receipt = InferenceReceipt.model_validate(payload)
    assert receipt.status == status
    assert receipt.output_tokens is None


def test_usage_and_read_only_run_response_share_one_receipt_contract() -> None:
    usage = UsagePart.model_validate(
        {
            "seq": 1,
            "runId": "run-1",
            "messageId": "message-1",
            "ts": "2026-11-23T00:00:00Z",
            "inputTokens": 20,
            "outputTokens": 6,
            "contextLimit": 1000,
            "inferenceReceipts": [RECEIPT],
        }
    )
    response = RuntimeRunInferenceResponse.model_validate(
        {
            "schemaVersion": 1,
            "workspaceRoot": "/workspace",
            "runId": "run-1",
            "sessionId": "session-1",
            "state": "completed",
            "inferenceReceipts": [RECEIPT],
        }
    )
    assert usage.inference_receipts == response.inference_receipts


def test_legacy_usage_remains_valid_without_inference_receipts() -> None:
    usage = UsagePart.model_validate(
        {
            "seq": 1,
            "runId": "run-1",
            "messageId": "message-1",
            "ts": "2026-11-23T00:00:00Z",
            "inputTokens": 20,
            "outputTokens": 6,
            "contextLimit": 1000,
        }
    )
    assert usage.inference_receipts is None
