"""Installed one-step task exhaustion and restart evidence."""

from __future__ import annotations

import hashlib
from pathlib import Path
from typing import Any

from installed_faults import json_digest
from installed_task_continuation import flat_id, qualified_admission, qualified_native_endpoint
from performance_evidence import (
    bounded_string,
    fields,
    inference_for_run,
    integer,
    timestamp,
    validate_inference,
)

CASE = "task-budget-exhaustion"
TITLE = "Installed single-step budget"
BUDGET = {"maxIterations": 2, "maxSteps": 1, "maxTokens": 32000, "maxElapsedMs": 600000}
READ_PATH = "NOTES.md"
READ_TOOL = "workspace_read"
STOP_CODE = "budget_exceeded"
STOP_REASON = "The run reached its steps budget."
BLOCKED_ACTIONS = {
    "Start task",
    "Pause task",
    "Cancel task",
    "Review checkpoint",
    "Continue coding",
    "Confirm reviewed result",
}


def validate(value: Any, report: dict[str, Any], files: dict[str, Any]) -> None:
    try:
        _validate(value, report, files)
    except (KeyError, AttributeError, StopIteration, TypeError) as error:
        raise ValueError("Incomplete installed task budget evidence") from error


def _validate(value: Any, report: dict[str, Any], files: dict[str, Any]) -> None:
    evidence = fields(
        value,
        {
            "taskId",
            "runId",
            "sessionId",
            "workspaceRoot",
            "startedAtNs",
            "residentBefore",
            "residentAfter",
            "inference",
            "original",
            "restored",
            "startingFiles",
        },
        "installed task budget",
    )
    task_id, run, session = (flat_id(evidence[key]) for key in ("taskId", "runId", "sessionId"))
    workspace = bounded_string(evidence["workspaceRoot"], "task workspace", 4096)
    if not Path(workspace).is_absolute() or ".." in Path(workspace).parts:
        raise ValueError("Missing selected task workspace identity")
    scope = {"runId": run, "sessionId": session, "workspaceRoot": workspace}
    original, restored = evidence["original"], evidence["restored"]
    model = report["residentModel"]["loaded_model_id"]
    record = original["task"]
    attempt, usage = _validate_checkpoint(record, restored["task"], task_id, scope, model)
    receipt, _, _, completion = validate_inference(
        {
            "runId": run,
            "sessionId": session,
            "submittedAtNs": evidence["startedAtNs"],
            "runtimeProcess": original["runtime"],
            "receipt": inference_for_run(evidence["inference"], scope, expected_run_state="failed"),
        },
        report,
        allow_tool_output=True,
    )
    if receipt["outputTokens"] != usage["outputTokens"] or receipt["finishReason"] not in {
        "stop",
        "tool-calls",
    }:
        raise ValueError("Provider finish and usage do not match a completed local request")
    before_ticks, after_ticks = (
        timestamp(phase["observedAtNs"], "task observation") for phase in (original, restored)
    )
    if not completion <= before_ticks < after_ticks:
        raise ValueError("Task observations must bracket a completed request and restart")
    qualified_native_endpoint(evidence["residentAfter"], model)
    starting_files = evidence["startingFiles"]
    if (
        not files
        or json_digest(starting_files) != json_digest(files)
        or any(json_digest(phase["files"]) != json_digest(files) for phase in (original, restored))
    ):
        raise ValueError("The read-only task changed a fixture file")
    old, new = original["segment"], restored["segment"]
    if (
        json_digest(old["message"]) != json_digest(new["message"])
        or json_digest(old["journal"]) != json_digest(new["journal"])
        or integer(new["revision"], "restored transcript revision")
        < integer(old["revision"], "original transcript revision")
    ):
        raise ValueError("Restoration changed the budget-limited assistant or journal")
    _validate_segment(old, evidence["residentBefore"], task_id, scope, model, receipt, usage)
    read_call = _validate_read(old["message"]["parts"], attempt["resultEvidence"], files[READ_PATH])
    before_started = _validate_observation(original, record, task_id, scope, report, read_call)
    after_started = _validate_observation(restored, record, task_id, scope, report, read_call)
    if after_started <= before_started:
        raise ValueError("Restoration requires a newly started installed runtime process")


def _validate_checkpoint(
    record: dict[str, Any],
    restored: Any,
    task_id: str,
    scope: dict[str, str],
    model: str,
) -> tuple[dict[str, Any], dict[str, Any]]:
    checkpoint = bounded_string(record["checkpoint"], "budget checkpoint", 2000)
    if (
        json_digest(record) != json_digest(restored)
        or record["id"] != task_id
        or record["sessionId"] != scope["sessionId"]
        or record["title"] != TITLE
        or record["access"] != "read"
        or json_digest(record["budget"]) != json_digest(BUDGET)
        or record["status"] != "budget-exhausted"
        or "budget" not in checkpoint.lower()
        or record["model"]["modelId"] != model
        or record["model"]["provider"] != "local-llamacpp"
        or len(record["attempts"]) != 1
    ):
        raise ValueError("The identified exhausted task and checkpoint did not survive restart")
    integer(record["revision"], "task revision")
    attempt = record["attempts"][0]
    usage = record["usage"]
    bounded_string(attempt["endedAt"], "task end", 64)
    if (
        attempt["runId"] != scope["runId"]
        or attempt["parentRunId"] != task_id
        or attempt["phase"] != "execute"
        or attempt["state"] != "failed"
        or json_digest(attempt["usage"]) != json_digest(usage)
        or integer(attempt["reservation"]["steps"], "reserved task steps") != BUDGET["maxSteps"]
        or attempt["verification"] != "unverified"
        or attempt["verificationReceipts"] != []
        or integer(usage["steps"], "used task steps") != 1
        or integer(usage["iterations"], "used task iterations") != 1
        or usage["tokensKnown"] is not True
        or integer(usage["inputTokens"], "used input tokens")
        + integer(usage["outputTokens"], "used output tokens")
        >= BUDGET["maxTokens"] - 1
        or integer(usage["elapsedMs"], "used task elapsed time") + 100 >= BUDGET["maxElapsedMs"]
    ):
        raise ValueError("Task did not consume exactly its single step on an incomplete result")
    return attempt, usage


def _validate_observation(
    phase: dict[str, Any],
    task: dict[str, Any],
    task_id: str,
    scope: dict[str, str],
    report: dict[str, Any],
    read_call: str,
) -> int:
    proc = fields(
        phase["runtime"], {"path", "pid", "sha256", "startTicks"}, "installed task runtime"
    )
    runtime_sha = next(
        item["sha256"]
        for item in report["release"]["executables"]
        if item["name"] == "zoc-studio-agent-runtime"
    )
    if proc["sha256"] != runtime_sha or proc["path"] != "/usr/bin/zoc-studio-agent-runtime":
        raise ValueError("Missing installed runtime process identity")
    ui = phase["ui"]
    mounted = phase["transcriptUi"]
    text = bounded_string(ui["text"], "mounted exhausted task text", 16_384)
    actions = ui["enabled"]
    if (
        phase["admitted"] != [scope["runId"]]
        or ui["id"] != task_id
        or ui["state"] != "budget-exhausted"
        or ui["runs"] != [scope["runId"]]
        or "1/1 steps" not in text
        or "Budget exhausted." not in text
        or task["checkpoint"] not in text
        or not isinstance(actions, list)
        or "Open transcript" not in actions
        or BLOCKED_ACTIONS.intersection(actions)
        or mounted["scope"] != scope
        or mounted["recordedState"] != "failed"
        or mounted["stopReason"] != STOP_REASON
        or mounted["tools"] != [{"id": read_call, "name": READ_TOOL, "state": "succeeded"}]
    ):
        raise ValueError("Mounted exhaustion, action bounds or original transcript differ")
    integer(proc["pid"], "runtime PID")
    return integer(proc["startTicks"], "runtime start ticks")


def _validate_segment(
    segment: dict[str, Any],
    resident: list[dict[str, Any]],
    task_id: str,
    scope: dict[str, str],
    model: str,
    receipt: dict[str, Any],
    usage: dict[str, Any],
) -> None:
    journal, message = segment["journal"], segment["message"]
    admissions = [item for item in journal if item["type"] == "run.admitted"]
    finishes = [item for item in journal if item["type"] == "run.finished"]
    if len(admissions) != 1 or len(finishes) != 1:
        raise ValueError("Expected exactly one task admission and one recorded finalization")
    admission, finish = admissions[0], finishes[0]
    qualified_admission(segment, resident, model)
    run, root = scope["runId"], scope["workspaceRoot"]
    generation = (
        root
        if len(root.encode("utf-16-le")) <= 512
        else "sha256:" + hashlib.sha256(root.encode()).hexdigest()
    )
    metadata = message["metadata"]
    flat_id(message["id"])
    sequence = integer(metadata["lastSeq"], "saved transcript sequence")
    if (
        len({item["id"] for item in journal}) != len(journal)
        or any(item["runId"] != run for item in journal)
        or admission["idempotencyKey"] != f"task:{task_id}:{run}"
        or admission["userMessageId"] != "user-" + run
        or admission["workspaceGeneration"] != generation
        or finish["aborted"] is not False
        or integer(finish["lastSeq"], "finished transcript sequence") != sequence
        or metadata["runId"] != run
        or message["role"] != "assistant"
        or metadata["model"] != model
        or metadata["provider"] != "local-llamacpp"
        or metadata["inferenceReceipts"] != [receipt]
        or integer(metadata["inputTokens"], "saved input token count") != usage["inputTokens"]
        or integer(metadata["outputTokens"], "saved output token count") != usage["outputTokens"]
    ):
        raise ValueError("The saved task and inference receipt are not bound to the admitted run")
    parts = message["parts"]
    usage_parts = [part["data"] for part in parts if part["type"] == "data-zoc-usage"]
    if (
        len(usage_parts) != 1
        or integer(usage_parts[0]["stepsUsed"], "saved provider steps") != usage["steps"]
        or integer(usage_parts[0]["inputTokens"], "saved usage input count") != usage["inputTokens"]
        or integer(usage_parts[0]["outputTokens"], "saved usage output count")
        != usage["outputTokens"]
        or usage_parts[0]["inferenceReceipts"] != [receipt]
    ):
        raise ValueError("The one-step transcript lacks matching usage")
    errors = [part["data"] for part in parts if part["type"] == "data-zoc-error"]
    lifecycle = [part["data"] for part in parts if part["type"] == "data-zoc-run"]
    if (
        len(errors) != 1
        or errors[0]["code"] != STOP_CODE
        or errors[0]["message"] != STOP_REASON
        or errors[0]["retryable"] is not False
        or not lifecycle
        or lifecycle[-1]["state"] != "failed"
        or lifecycle[-1]["code"] != STOP_CODE
        or lifecycle[-1]["message"] != STOP_REASON
    ):
        raise ValueError("The transcript did not settle at the typed step-budget stop")


def _validate_read(parts: list[dict[str, Any]], result: Any, file: dict[str, Any]) -> str:
    tools = [
        part
        for part in parts
        if part["type"].startswith("tool-")
        or part["type"] in {"dynamic-tool", "data-zoc-permission"}
    ]
    if len(tools) != 1 or tools[0]["type"] != "tool-" + READ_TOOL:
        raise ValueError("The only recorded task effect must be the fixture workspace read")
    tool = tools[0]
    call = bounded_string(tool["toolCallId"], "workspace read call id", 256)
    digest = "sha256:" + file["sha256"]
    if (
        tool["state"] != "output-available"
        or tool.get("preliminary") is True
        or tool["input"] != {"path": READ_PATH}
        or json_digest(tool["output"])
        != json_digest(
            {
                "ok": True,
                "path": READ_PATH,
                "content": file["text"],
                "truncated": False,
                "digest": digest,
            }
        )
        or json_digest(result)
        != json_digest(
            {
                "declaredComplete": False,
                "receipts": [
                    {
                        "toolCallId": call,
                        "toolName": READ_TOOL,
                        "kind": "read",
                        "target": READ_PATH,
                        "sourceHash": digest,
                        "passed": True,
                        "truncated": False,
                    }
                ],
            }
        )
    ):
        raise ValueError("The saved task and transcript lack the exact settled fixture read")
    return call
