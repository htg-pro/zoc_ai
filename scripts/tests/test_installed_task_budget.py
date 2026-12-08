"""Socket-free contracts for mounted task budget and restart evidence."""

from __future__ import annotations

import sys
from copy import deepcopy
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import installed_task_budget as budget
from installed_faults import snapshot


def contract_input(report: dict[str, Any], files: dict[str, Any]) -> dict[str, Any]:
    task, run, session = "task_budget", "run_budget", "session_budget"
    workspace, model = "/private/workspace", report["residentModel"]["loaded_model_id"]
    scope = {"runId": run, "sessionId": session, "workspaceRoot": workspace}
    runtime = {
        "pid": 400,
        "startTicks": 120,
        "path": "/usr/bin/zoc-studio-agent-runtime",
        "sha256": next(
            item["sha256"]
            for item in report["release"]["executables"]
            if item["name"] == "zoc-studio-agent-runtime"
        ),
    }
    receipt = {
        "source": "runtime-provider-usage",
        "requestId": "budget-contract-request",
        "providerId": "local-llamacpp",
        "modelId": model,
        "runtimePid": runtime["pid"],
        "clock": "linux-clock-monotonic-ns",
        "clockId": "budget-contract-clock",
        "requestStartedNs": "1001000000",
        "firstOutputNs": "1010000000",
        "completedNs": "1040000000",
        "firstOutputKind": "tool-call",
        "outputTokens": 3,
        "status": "completed",
        "usageComplete": True,
        "providerResponseId": "budget-contract-response",
        "finishReason": "tool-calls",
        "error": None,
        "nativeTimings": None,
        "nativeTimingsUnavailableReason": "Contract-only provider timing",
    }
    usage = {
        "iterations": 1,
        "steps": 1,
        "inputTokens": 100,
        "outputTokens": 3,
        "elapsedMs": 42,
        "tokensKnown": True,
    }
    endpoint = "http://127.0.0.1:12741"
    checkpoint = "The saved task budget has been exhausted."
    fixture_file = files[budget.READ_PATH]
    digest = "sha256:" + fixture_file["sha256"]
    read_call = "budget-read-call"
    read_receipt = {
        "toolCallId": read_call,
        "toolName": budget.READ_TOOL,
        "kind": "read",
        "target": budget.READ_PATH,
        "sourceHash": digest,
        "passed": True,
        "truncated": False,
    }
    segment = {
        "revision": 3,
        "journal": [
            {
                "id": "budget-admission",
                "runId": run,
                "type": "run.admitted",
                "userMessageId": "user-" + run,
                "idempotencyKey": f"task:{task}:{run}",
                "workspaceGeneration": workspace,
                "qualifiedLocalModel": {
                    "provider": "local-llamacpp",
                    "modelId": model,
                    "baseUrl": endpoint + "/v1",
                },
            },
            {
                "id": "budget-final",
                "runId": run,
                "type": "run.finished",
                "lastSeq": 12,
                "aborted": False,
            },
        ],
        "message": {
            "id": "assistant-budget",
            "role": "assistant",
            "metadata": {
                "runId": run,
                "lastSeq": 12,
                "model": model,
                "provider": "local-llamacpp",
                "inputTokens": usage["inputTokens"],
                "outputTokens": usage["outputTokens"],
                "inferenceReceipts": [receipt],
            },
            "parts": [
                {
                    "type": "tool-" + budget.READ_TOOL,
                    "toolCallId": read_call,
                    "state": "output-available",
                    "input": {"path": budget.READ_PATH},
                    "output": {
                        "ok": True,
                        "path": budget.READ_PATH,
                        "content": fixture_file["text"],
                        "truncated": False,
                        "digest": digest,
                    },
                },
                {
                    "type": "data-zoc-usage",
                    "data": {
                        "stepsUsed": usage["steps"],
                        "inputTokens": usage["inputTokens"],
                        "outputTokens": usage["outputTokens"],
                        "inferenceReceipts": [receipt],
                    },
                },
                {
                    "type": "data-zoc-error",
                    "data": {
                        "code": budget.STOP_CODE,
                        "message": budget.STOP_REASON,
                        "retryable": False,
                    },
                },
                {
                    "type": "data-zoc-run",
                    "data": {
                        "state": "failed",
                        "code": budget.STOP_CODE,
                        "message": budget.STOP_REASON,
                    },
                },
            ],
        },
    }
    original = {
        "task": {
            "id": task,
            "sessionId": session,
            "title": budget.TITLE,
            "revision": 4,
            "access": "read",
            "status": "budget-exhausted",
            "checkpoint": checkpoint,
            "model": {"provider": "local-llamacpp", "modelId": model},
            "budget": budget.BUDGET,
            "usage": usage,
            "attempts": [
                {
                    "runId": run,
                    "parentRunId": task,
                    "phase": "execute",
                    "state": "failed",
                    "endedAt": "2026-11-30T09:00:00Z",
                    "usage": usage,
                    "reservation": {"steps": 1},
                    "summary": "",
                    "resultEvidence": {"declaredComplete": False, "receipts": [read_receipt]},
                    "verification": "unverified",
                    "verificationReceipts": [],
                }
            ],
        },
        "ui": {
            "id": task,
            "state": "budget-exhausted",
            "text": checkpoint + " 1/1 steps Budget exhausted.",
            "runs": [run],
            "enabled": ["Open transcript"],
        },
        "transcriptUi": {
            "scope": scope,
            "recordedState": "failed",
            "stopReason": budget.STOP_REASON,
            "tools": [{"id": read_call, "name": budget.READ_TOOL, "state": "succeeded"}],
        },
        "runtime": runtime,
        "files": files,
        "admitted": [run],
        "segment": segment,
        "observedAtNs": "1041000000",
    }
    restored = deepcopy(original)
    restored["runtime"].update(pid=401, startTicks=130)
    restored["observedAtNs"] = "1050000000"
    resident = {
        "model_id": model,
        "state": "ready",
        "running": True,
        "inference_verified": True,
        "base_url": endpoint,
    }
    # Evidence JSON serialization naturally separates the redundant captures.
    return {
        **scope,
        "taskId": task,
        "startedAtNs": "1000500000",
        "residentBefore": [resident],
        "residentAfter": [{**resident, "base_url": "http://127.0.0.1:12742"}],
        "inference": {
            **scope,
            "schemaVersion": 1,
            "state": "failed",
            "inferenceReceipts": [deepcopy(receipt)],
        },
        "startingFiles": deepcopy(files),
        "original": deepcopy(original),
        "restored": restored,
    }


@pytest.fixture
def observation() -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    report = {
        "residentModel": {"loaded_model_id": "local:contract"},
        "release": {"executables": [{"name": "zoc-studio-agent-runtime", "sha256": "a" * 64}]},
    }
    files = {"NOTES.md": snapshot("remember the deadline")}
    return contract_input(report, files), report, files


def test_reopened_mounted_budget_and_authenticated_inference_agree(observation) -> None:
    budget.validate(*observation)


@pytest.mark.parametrize(
    "alteration",
    [
        lambda x: x["restored"]["admitted"].append("replay"),
        lambda x: x["restored"]["runtime"].update(x["original"]["runtime"]),
        lambda x: x["restored"]["ui"]["enabled"].append("Review checkpoint"),
        lambda x: x["restored"]["ui"].update(text="budget exhausted without counters"),
        lambda x: x["restored"]["transcriptUi"].update(recordedState="running"),
        lambda x: x["restored"]["files"].update({"NOTES.md": snapshot("changed")}),
        lambda x: x["restored"]["task"].update(status="needs-review"),
        lambda x: x["restored"]["segment"].update(revision=2),
        lambda x: x["residentAfter"][0].update(inference_verified=False),
        lambda x: x["residentBefore"][0].pop("inference_verified"),
        lambda x: x["inference"].update(workspaceRoot="/different/workspace"),
        lambda x: x["inference"]["inferenceReceipts"].append(
            x["inference"]["inferenceReceipts"][0]
        ),
        lambda x: x["inference"]["inferenceReceipts"][0].update(runtimePid=2),
        lambda x: x["inference"]["inferenceReceipts"][0].update(requestStartedNs="900000000"),
        lambda x: x["inference"]["inferenceReceipts"][0].update(outputTokens=6),
        lambda x: x["inference"]["inferenceReceipts"][0].update(requestId="mismatch"),
    ],
)
def test_rejects_replay_and_unbound_observations(observation, alteration) -> None:
    value, report, files = observation
    alteration(value)
    with pytest.raises(ValueError):
        budget.validate(value, report, files)


@pytest.mark.parametrize(
    "alteration",
    [
        lambda phase: phase["task"]["attempts"][0]["resultEvidence"].update(declaredComplete=True),
        lambda phase: phase["task"]["budget"].update(maxSteps=2),
        lambda phase: phase["task"]["usage"].update(steps=0),
        lambda phase: phase["segment"]["journal"][0].update(workspaceGeneration="/different"),
        lambda phase: phase["segment"]["journal"][1].update(aborted=True),
        lambda phase: phase["segment"]["message"]["parts"].append({"type": "tool-workspace_read"}),
        lambda phase: phase["segment"]["message"]["parts"][1]["data"].update(stepsUsed=2),
        lambda phase: phase["segment"]["message"]["parts"][0].update(preliminary=True),
        lambda phase: phase["segment"]["message"]["parts"][0]["input"].update(path="src/other.py"),
        lambda phase: phase["segment"]["message"]["parts"][0]["output"].update(content="invented"),
        lambda phase: phase["segment"]["message"]["parts"][2]["data"].update(code="provider_error"),
        lambda phase: phase["task"]["attempts"][0]["resultEvidence"]["receipts"].clear(),
        lambda phase: phase["transcriptUi"]["tools"][0].update(state="failed"),
    ],
)
def test_rejects_identically_restored_but_invalid_checkpoint(observation, alteration) -> None:
    value, report, files = observation
    alteration(value["original"])
    alteration(value["restored"])
    with pytest.raises(ValueError):
        budget.validate(value, report, files)
