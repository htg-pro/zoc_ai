"""Synthetic completed-effect checkpoints; never installed-app qualification."""

from __future__ import annotations

import copy
import os
import signal
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import installed_model_faults as processes
import installed_runtime_faults as faults
from installed_faults import snapshot
from performance_evidence import file_digest
from test_installed_model_faults import proc_fixture, process, receipt


def runtime_contract_input(
    report: dict[str, Any] | None = None, files: dict[str, Any] | None = None
) -> tuple[dict[str, Any], dict[str, Any], dict[str, Any]]:
    if report is None:
        report = {
            "residentModel": {"loaded_model_id": "local:contract"},
            "fixture": {"tools": {"python": {"path": "/usr/bin/python3"}}},
            "release": {
                "executables": [
                    {"name": "llama-server", "sha256": "a" * 64},
                    {"name": "zoc-studio-agent-runtime", "sha256": "b" * 64},
                ]
            },
        }
    if files is None:
        files = {
            faults.EFFECT_PATH: snapshot(faults.EFFECT_AFTER),
            "unchanged.txt": snapshot("unchanged\n"),
        }
    scope = {"runId": "effect_run", "sessionId": "effect_session", "workspaceRoot": "/workspace"}
    model_id = report["residentModel"]["loaded_model_id"]
    first = receipt()
    first.update(
        runtimePid=12,
        modelId=model_id,
        requestId="effect_first_model",
        completedNs="250",
        clockId="original_effect_clock",
        requestStartedNs="100",
        firstOutputNs="150",
    )
    admission = {
        "id": "effect_run:admitted",
        "runId": "effect_run",
        "type": "run.admitted",
        "workspaceGeneration": scope["workspaceRoot"],
        "userMessageId": "effect_user",
        "idempotencyKey": "effect_session:effect_user",
        "fingerprint": "c" * 64,
    }
    command = {
        "type": "tool-workspace_run_command",
        "toolCallId": "effect_command",
        "state": "output-available",
        "input": faults.command_input(report["fixture"]["tools"]["python"]["path"]),
        "output": {
            "ok": True,
            "exitCode": 0,
            "stdout": faults.EFFECT_STDOUT,
            "stderr": "",
            "timedOut": False,
        },
    }
    approval = {
        "type": "data-zoc-permission",
        "data": {
            "type": "permission-request",
            "runId": "effect_run",
            "messageId": "effect_assistant",
            "seq": 4,
            "requestId": "effect_approval",
            "toolName": "workspace_run_command",
            "decision": "approve",
            "decidedScope": "call",
        },
    }
    transcript = {
        "schemaVersion": 1,
        "revision": 3,
        "messages": [
            {
                "id": "effect_assistant",
                "role": "assistant",
                "metadata": {
                    "runId": "effect_run",
                    "provider": "local-llamacpp",
                    "model": model_id,
                    "lastSeq": 10,
                    "inferenceReceipts": [first],
                },
                "parts": [
                    {"type": "text", "text": "Approved command result and partial output."},
                    command,
                    approval,
                    {
                        "type": "data-zoc-run",
                        "data": {
                            "type": "run-lifecycle",
                            "runId": "effect_run",
                            "messageId": "effect_assistant",
                            "seq": 2,
                            "state": "running",
                        },
                    },
                ],
            }
        ],
        "runJournal": [
            admission,
            {
                "id": "effect_run:checkpoint:10",
                "runId": "effect_run",
                "type": "run.checkpoint",
                "lastSeq": 10,
            },
        ],
    }
    before = faults.effect_snapshot(transcript, scope, report["fixture"]["tools"]["python"]["path"])
    hashes = {item["name"]: item["sha256"] for item in report["release"]["executables"]}
    runtime = {
        "pid": 12,
        "startTicks": 102,
        "path": "/bin/zoc-studio-agent-runtime",
        "sha256": hashes["zoc-studio-agent-runtime"],
    }
    engine = {
        "pid": 11,
        "startTicks": 101,
        "path": "/bin/llama-server",
        "sha256": hashes["llama-server"],
    }
    status = {
        "port": 1234,
        "running": True,
        "restarts": 0,
        "last_error": None,
        "status": "running",
        "crash_report": None,
    }
    ui = {
        "runId": scope["runId"],
        "sessionId": scope["sessionId"],
        "observedState": "interrupted",
        "recordedState": "running",
        "text": "The run was interrupted. Inspect saved receipts before continuing.",
        "live": False,
        "pendingApprovals": 0,
        "toolCallId": "effect_command",
        "toolState": "succeeded",
        "toolOutput": copy.deepcopy(command["output"]),
    }
    fresh_scope = {**scope, "runId": "fresh_run", "sessionId": "fresh_session"}
    fresh = receipt()
    fresh.update(
        modelId=model_id,
        requestId="fresh_request",
        runtimePid=32,
        requestStartedNs="500",
        firstOutputNs="600",
        completedNs="700",
    )
    return (
        {
            "scope": scope,
            "runtimeBefore": runtime,
            "runtimeReconnected": {**runtime, "pid": 22, "startTicks": 202},
            "runtimeRestarted": {**runtime, "pid": 32, "startTicks": 302},
            "engineBefore": engine,
            "engineReconnected": dict(engine),
            "statusBefore": status,
            "statusReconnected": {
                **status,
                "port": 2345,
                "restarts": 1,
                "crash_report": "/private/home/.zoc-studio/crashes/effect.json",
            },
            "crashReport": {
                "name": "effect.json",
                "sha256": "e" * 64,
                "reason": "agent runtime exited after SIGKILL",
                "timestamp": "2026-11-24T00:00:01Z",
            },
            "injection": {
                "method": "pidfd",
                "signal": "SIGKILL",
                "sentAtNs": "300",
                "completedAtNs": "301",
                "runtimeProcess": dict(runtime),
            },
            "before": before,
            "reconnected": copy.deepcopy(before),
            "restored": copy.deepcopy(before),
            "reconnectedUi": ui,
            "restoredUi": {**ui, "observedState": "unavailable"},
            "filesBefore": {**files, faults.EFFECT_PATH: snapshot(faults.EFFECT_BEFORE)},
            "filesAfterEffect": copy.deepcopy(files),
            "filesAfterReconnect": copy.deepcopy(files),
            "filesAfterRestart": copy.deepcopy(files),
            "filesAfterFreshRun": copy.deepcopy(files),
            "freshScope": fresh_scope,
            "freshSubmittedAtNs": "450",
            "freshInference": {
                "schemaVersion": 1,
                **fresh_scope,
                "state": "completed",
                "inferenceReceipts": [fresh],
            },
            "freshAnswer": "854",
        },
        report,
        files,
    )


def test_complete_synthetic_effect_recovery_consistency_contract_only() -> None:
    value, report, files = runtime_contract_input()
    faults.validate_runtime_effect(value, report, files)


@pytest.mark.parametrize("reused", [False, True])
def test_runtime_pidfd_targets_only_the_still_owned_runtime(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, reused: bool
) -> None:
    proc, _, _ = proc_fixture(tmp_path)
    executable = tmp_path / "zoc-studio-agent-runtime"
    executable.write_bytes(b"synthetic runtime binary")
    (proc / "11/exe").unlink()
    (proc / "11/exe").symlink_to(executable)
    selected = processes.identify_process({10: 100}, executable, file_digest(executable), proc)
    sent, closed = [], []

    def opened(pid: int, flags: int) -> int:
        assert (pid, flags) == (11, 0)
        if reused:
            process(proc, 11, 10, 999)
        return 77

    monkeypatch.setattr(os, "pidfd_open", opened, raising=False)
    monkeypatch.setattr(signal, "pidfd_send_signal", lambda *args: sent.append(args), raising=False)
    monkeypatch.setattr(os, "close", closed.append)
    monkeypatch.setattr(os, "kill", lambda *args: pytest.fail("unbound PID signalling forbidden"))
    if reused:
        with pytest.raises(ValueError, match="identity changed"):
            processes.crash_runtime({10: 100}, selected, proc)
        assert sent == []
    else:
        actual = processes.crash_runtime({10: 100}, selected, proc)
        assert actual["runtimeProcess"] == selected and actual["method"] == "pidfd"
        assert sent == [(77, signal.SIGKILL, None, 0)]
    assert closed == [77]


@pytest.mark.parametrize(
    "damage",
    [
        "nonzero",
        "false-ok",
        "wide-approval",
        "missing-checkpoint",
        "wrong-source",
        "unobserved-crash",
        "lost-tool-ui",
    ],
)
def test_consistent_but_false_effect_evidence_cannot_pass_the_gate(damage: str) -> None:
    value, report, files = runtime_contract_input()
    for key in ("before", "reconnected", "restored"):
        if damage == "nonzero":
            value[key]["commandPart"]["output"]["exitCode"] = 1
        elif damage == "false-ok":
            value[key]["commandPart"]["output"]["ok"] = False
        elif damage == "wide-approval":
            value[key]["approvalPart"]["data"]["decidedScope"] = "workspace"
        elif damage == "missing-checkpoint":
            value[key]["journal"][1]["lastSeq"] = 1
        elif damage == "wrong-source":
            value[key]["receipts"][0]["source"] = "synthetic"
    if damage == "unobserved-crash":
        value["crashReport"]["sha256"] = "unknown"
    elif damage == "lost-tool-ui":
        value["restoredUi"]["toolOutput"] = {}
    with pytest.raises(ValueError):
        faults.validate_runtime_effect(value, report, files)


@pytest.mark.parametrize(
    "damage",
    [
        "boolean-sequence",
        "future-approval",
        "wrong-approval-type",
        "future-checkpoint",
        "unknown-finish",
    ],
)
def test_consistent_tampering_cannot_invent_checkpoint_or_approval_progress(damage: str) -> None:
    value, report, files = runtime_contract_input()
    for key in ("before", "reconnected", "restored"):
        if damage == "boolean-sequence":
            value[key]["approvalPart"]["data"]["seq"] = True
        elif damage == "future-approval":
            value[key]["approvalPart"]["data"]["seq"] = value[key]["lastSeq"] + 1
        elif damage == "wrong-approval-type":
            value[key]["approvalPart"]["data"]["type"] = "text"
        elif damage == "future-checkpoint":
            value[key]["journal"][1]["lastSeq"] = value[key]["lastSeq"] + 1
        else:
            value[key]["receipts"][0]["finishReason"] = "invented-success"
    with pytest.raises(ValueError):
        faults.validate_runtime_effect(value, report, files)


@pytest.mark.parametrize(
    "change",
    [
        lambda v: v["before"]["commandPart"]["output"].update(exitCode=1),
        lambda v: v["before"]["commandPart"]["output"].update(ok=False),
        lambda v: v["before"]["approvalPart"]["data"].update(decision=None),
        lambda v: v["before"].update(lifecycle="completed"),
        lambda v: v["reconnected"]["commandPart"].update(toolCallId="replayed"),
        lambda v: v["restored"].update(text="lost partial result"),
        lambda v: v["restored"]["approvalPart"]["data"].update(decidedScope="workspace"),
        lambda v: v["restored"]["journal"].clear(),
        lambda v: v["restored"]["journal"].append(
            {**v["before"]["journal"][0], "id": "replayed-admission"}
        ),
        lambda v: v["filesAfterReconnect"].update({faults.EFFECT_PATH: snapshot("2\n")}),
        lambda v: v["filesAfterFreshRun"].update({faults.EFFECT_PATH: snapshot("2\n")}),
        lambda v: v.update(runtimeReconnected=copy.deepcopy(v["runtimeBefore"])),
        lambda v: v["runtimeRestarted"].update(sha256="e" * 64),
        lambda v: v["engineReconnected"].update(startTicks=999),
        lambda v: v["statusReconnected"].update(restarts=0),
        lambda v: v["statusReconnected"].update(crash_report=None),
        lambda v: v["injection"].update(method="kill"),
        lambda v: v["injection"].update(sentAtNs="200"),
        lambda v: v["before"]["receipts"][0].update(status="cancelled"),
        lambda v: v["restoredUi"].update(observedState="completed"),
        lambda v: v["restoredUi"].update(live=True),
        lambda v: v["restoredUi"].update(pendingApprovals=1),
        lambda v: v["restoredUi"].update(text="Done successfully"),
        lambda v: v["freshScope"].update(runId="effect_run"),
        lambda v: v.update(freshAnswer="unknown"),
        lambda v: v["freshInference"]["inferenceReceipts"][0].update(runtimePid=12),
    ],
)
def test_absent_replayed_tampered_or_false_success_effect_evidence_is_rejected(change: Any) -> None:
    value, report, files = runtime_contract_input()
    value = copy.deepcopy(value)
    change(value)
    with pytest.raises(ValueError):
        faults.validate_runtime_effect(value, report, files)


@pytest.mark.parametrize(
    "change",
    [
        lambda v: v.update(schemaVersion=True),
        lambda v: v["messages"].append(copy.deepcopy(v["messages"][0])),
        lambda v: v["messages"][0]["parts"][1].update(state="input-available"),
        lambda v: v["messages"][0]["parts"][1].update(preliminary=True),
        lambda v: v["messages"][0]["parts"][1]["output"].update(exitCode=True),
        lambda v: v["messages"][0]["parts"][2]["data"].update(decision=None),
        lambda v: v["messages"][0]["parts"].append(copy.deepcopy(v["messages"][0]["parts"][1])),
        lambda v: v["runJournal"][1].update(lastSeq=1),
        lambda v: v["runJournal"][0].update(workspaceGeneration="other workspace"),
    ],
)
def test_collector_requires_real_completed_approved_checkpoint(change: Any) -> None:
    value, report, _ = runtime_contract_input()
    summary = value["before"]
    transcript = {
        "schemaVersion": 1,
        "revision": 3,
        "messages": [
            {
                "id": summary["messageId"],
                "role": "assistant",
                "metadata": {
                    "runId": summary["runId"],
                    "provider": summary["providerId"],
                    "model": summary["modelId"],
                    "lastSeq": summary["lastSeq"],
                    "inferenceReceipts": summary["receipts"],
                },
                "parts": [
                    {"type": "text", "text": summary["text"]},
                    summary["commandPart"],
                    summary["approvalPart"],
                    {
                        "type": "data-zoc-run",
                        "data": {
                            "runId": summary["runId"],
                            "messageId": summary["messageId"],
                            "seq": 2,
                            "state": "running",
                        },
                    },
                ],
            }
        ],
        "runJournal": summary["journal"],
    }
    change(transcript)
    with pytest.raises(ValueError):
        faults.effect_snapshot(
            transcript, value["scope"], report["fixture"]["tools"]["python"]["path"]
        )
