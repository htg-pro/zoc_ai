"""Synthetic proc/receipt fixtures only: no real process, socket or model launch."""

from __future__ import annotations

import copy
import os
import signal
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import installed_model_faults as faults
from installed_faults import json_digest
from performance_evidence import file_digest


def process(proc: Path, pid: int, parent: int, ticks: int) -> None:
    directory = proc / str(pid)
    directory.mkdir(exist_ok=True)
    fields = ["S", str(parent), *(["0"] * 17), str(ticks)]
    (directory / "stat").write_text(f"{pid} (spaces and ) brackets) " + " ".join(fields))


def proc_fixture(tmp_path: Path) -> tuple[Path, Path, str]:
    proc = tmp_path / "proc"
    proc.mkdir()
    engine = tmp_path / "llama-server"
    engine.write_bytes(b"synthetic engine")
    model = str(tmp_path / "fixture.gguf")
    process(proc, 10, 1, 100)
    process(proc, 11, 10, 101)
    (proc / "11/exe").symlink_to(engine)
    (proc / "11/cmdline").write_bytes(
        (str(engine) + "\0-m\0" + model + "\0--alias\0local:contract\0").encode()
    )
    return proc, engine, model


def test_engine_selection_uses_owned_tree_model_argv_executable_and_start_identity(
    tmp_path: Path,
) -> None:
    proc, engine, model = proc_fixture(tmp_path)
    process(proc, 20, 1, 200)
    (proc / "20/exe").symlink_to(engine)
    assert faults.identify_engine(
        {10: 100}, engine, file_digest(engine), model, "local:contract", proc
    ) == {"pid": 11, "startTicks": 101, "path": str(engine), "sha256": file_digest(engine)}


@pytest.mark.parametrize(
    "damage",
    [
        "root-reuse",
        "engine-reparent",
        "wrong-model",
        "wrong-alias",
        "duplicate-alias",
        "missing-model",
        "hash",
        "exe",
        "duplicate-engine",
        "fifo",
        "oversize",
        "utf8",
        "stat",
    ],
)
def test_engine_selection_refuses_unowned_replaced_or_malformed_processes(
    tmp_path: Path, damage: str
) -> None:
    proc, engine, model = proc_fixture(tmp_path)
    expected_hash = file_digest(engine)
    if damage == "root-reuse":
        process(proc, 10, 1, 999)
    elif damage == "engine-reparent":
        process(proc, 11, 1, 101)
    elif damage == "hash":
        engine.write_bytes(b"changed executable")
    elif damage == "exe":
        (proc / "11/exe").unlink()
        (proc / "11/exe").symlink_to(tmp_path / "another-engine")
    elif damage == "duplicate-engine":
        process(proc, 12, 10, 102)
        (proc / "12/exe").symlink_to(engine)
    elif damage == "fifo":
        (proc / "11/cmdline").unlink()
        os.mkfifo(proc / "11/cmdline")
    elif damage == "stat":
        (proc / "11/stat").write_text("truncated")
    else:
        args = (proc / "11/cmdline").read_bytes()
        if damage == "wrong-model":
            args = args.replace(model.encode(), b"/other.gguf")
        elif damage == "wrong-alias":
            args = args.replace(b"local:contract", b"local:other")
        elif damage == "duplicate-alias":
            args += b"--alias\0local:contract\0"
        elif damage == "missing-model":
            args = b"--alias\0local:contract\0"
        elif damage == "oversize":
            args = b"a" * 65537
        elif damage == "utf8":
            args = b"\xff"
        (proc / "11/cmdline").write_bytes(args)
    with pytest.raises((OSError, ValueError)):
        faults.identify_engine({10: 100}, engine, expected_hash, model, "local:contract", proc)


def test_pidfd_injector_rechecks_after_open_and_never_signals_reused_pid(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proc, path, model = proc_fixture(tmp_path)
    engine = faults.identify_engine(
        {10: 100}, path, file_digest(path), model, "local:contract", proc
    )
    sent, closed = [], []

    def opened(pid: int, flags: int) -> int:
        assert (pid, flags) == (11, 0)
        process(proc, 11, 10, 999)
        return 77

    monkeypatch.setattr(os, "pidfd_open", opened, raising=False)
    monkeypatch.setattr(signal, "pidfd_send_signal", lambda *args: sent.append(args), raising=False)
    monkeypatch.setattr(os, "close", closed.append)
    with pytest.raises(ValueError, match="identity changed"):
        faults.crash_engine({10: 100}, engine, model, "local:contract", proc)
    assert sent == [] and closed == [77]


def test_pidfd_injector_uses_and_closes_exact_handle_without_pid_signal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proc, path, model = proc_fixture(tmp_path)
    engine = faults.identify_engine(
        {10: 100}, path, file_digest(path), model, "local:contract", proc
    )
    sent, closed = [], []
    monkeypatch.setattr(os, "pidfd_open", lambda pid, flags: 77, raising=False)
    monkeypatch.setattr(signal, "pidfd_send_signal", lambda *args: sent.append(args), raising=False)
    monkeypatch.setattr(os, "close", closed.append)
    monkeypatch.setattr(os, "kill", lambda *args: pytest.fail("unbound PID signalling forbidden"))
    clock = iter([1000, 1001])
    monkeypatch.setattr(faults.time, "monotonic_ns", lambda: next(clock))
    value = faults.crash_engine({10: 100}, engine, model, "local:contract", proc)
    assert sent == [(77, signal.SIGKILL, None, 0)] and closed == [77]
    assert value == {
        "method": "pidfd",
        "signal": "SIGKILL",
        "sentAtNs": "1000",
        "completedAtNs": "1001",
        "engineProcess": engine,
    }


def test_pidfd_unavailable_never_falls_back_to_pid_signal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proc, path, model = proc_fixture(tmp_path)
    engine = faults.identify_engine(
        {10: 100}, path, file_digest(path), model, "local:contract", proc
    )
    monkeypatch.delattr(signal, "pidfd_send_signal", raising=False)
    monkeypatch.setattr(os, "kill", lambda *args: pytest.fail("unbound PID signalling forbidden"))
    with pytest.raises(ValueError, match="pidfd support"):
        faults.crash_engine({10: 100}, engine, model, "local:contract", proc)


def test_same_executable_path_with_different_mapped_bytes_cannot_select_a_process(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proc, path, model = proc_fixture(tmp_path)
    other = tmp_path / "old-mapped-binary"
    other.write_bytes(b"different mapped executable")
    (proc / "11/exe").unlink()
    (proc / "11/exe").symlink_to(other)
    original = os.readlink
    monkeypatch.setattr(
        os,
        "readlink",
        lambda selected, *args, **kwargs: (
            str(path) if Path(selected) == proc / "11/exe" else original(selected, *args, **kwargs)
        ),
    )
    with pytest.raises(ValueError, match="file identity"):
        faults.identify_engine({10: 100}, path, file_digest(path), model, "local:contract", proc)


def test_refused_pidfd_signal_closes_handle_without_publishing_injection(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    proc, path, model = proc_fixture(tmp_path)
    engine = faults.identify_engine(
        {10: 100}, path, file_digest(path), model, "local:contract", proc
    )
    closed = []
    monkeypatch.setattr(os, "pidfd_open", lambda pid, flags: 77, raising=False)

    def denied(*args: Any) -> None:
        raise PermissionError("synthetic denied signal")

    monkeypatch.setattr(signal, "pidfd_send_signal", denied, raising=False)
    monkeypatch.setattr(os, "close", closed.append)
    with pytest.raises(PermissionError):
        faults.crash_engine({10: 100}, engine, model, "local:contract", proc)
    assert closed == [77]


def receipt(status: str = "completed") -> dict[str, Any]:
    return {
        "requestId": "new_request" if status == "completed" else "failed_request",
        "providerId": "local-llamacpp",
        "modelId": "local:contract",
        "runtimePid": 12 if status == "failed" else 22,
        "clock": "linux-clock-monotonic-ns",
        "clockId": "old_clock" if status == "failed" else "new_clock",
        "requestStartedNs": "100" if status == "failed" else "400",
        "firstOutputNs": "200" if status == "failed" else "500",
        "completedNs": "350" if status == "failed" else "600",
        "firstOutputKind": "text",
        "outputTokens": None if status == "failed" else 3,
        "source": "runtime-provider-usage",
        "status": status,
        "usageComplete": status == "completed",
        "providerResponseId": "response",
        "finishReason": None if status == "failed" else "stop",
        "error": {"code": "provider_error", "message": "connection closed"}
        if status == "failed"
        else None,
        "nativeTimings": None,
        "nativeTimingsUnavailableReason": "timings absent",
    }


def saved(failed: bool = False) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "revision": 3 if failed else 2,
        "draft": None,
        "messages": [
            {
                "id": "assistant",
                "role": "assistant",
                "metadata": {
                    "runId": "crashed_run",
                    "provider": "local-llamacpp",
                    "model": "local:contract",
                    "lastSeq": 8 if failed else 5,
                    "inferenceReceipts": [receipt("failed")] if failed else [],
                },
                "parts": [
                    {"type": "text", "text": "1\n2\n3\n"},
                    {
                        "type": "data-zoc-run",
                        "data": {
                            "type": "run-lifecycle",
                            "runId": "crashed_run",
                            "messageId": "assistant",
                            "seq": 8 if failed else 5,
                            "state": "failed" if failed else "running",
                            "code": "provider_error" if failed else None,
                            "message": "connection closed" if failed else None,
                        },
                    },
                    *(
                        [
                            {
                                "type": "data-zoc-error",
                                "data": {
                                    "type": "error",
                                    "runId": "crashed_run",
                                    "messageId": "assistant",
                                    "seq": 7,
                                    "code": "provider_error",
                                    "message": "connection closed",
                                },
                            }
                        ]
                        if failed
                        else []
                    ),
                ],
            }
        ],
        "runJournal": [
            {"id": "checkpoint", "runId": "crashed_run", "type": "run.checkpoint", "lastSeq": 5},
            *(
                [{"id": "finished", "runId": "crashed_run", "type": "run.finished", "lastSeq": 8}]
                if failed
                else []
            ),
        ],
        "checkpoints": [],
    }


def contract_input(report: dict[str, Any] | None = None) -> tuple[dict[str, Any], dict[str, Any]]:
    """Synthetic consistency input; never an observed installed qualification."""
    if report is None:
        report = {
            "residentModel": {"loaded_model_id": "local:contract"},
            "fixture": {"model": {"path": "/fixture.gguf"}},
            "release": {
                "executables": [
                    {"name": "llama-server", "sha256": "a" * 64},
                    {"name": "zoc-studio-agent-runtime", "sha256": "b" * 64},
                ]
            },
        }
    model = report["residentModel"]["loaded_model_id"]
    hashes = {item["name"]: item["sha256"] for item in report["release"]["executables"]}
    before, after = saved(), saved(True)
    for record in (before, after):
        record["messages"][0]["metadata"]["model"] = model
        for item in record["messages"][0]["metadata"]["inferenceReceipts"]:
            item["modelId"] = model
    scope = {"runId": "crashed_run", "sessionId": "crashed_session", "workspaceRoot": "/workspace"}
    reload_scope = {**scope, "runId": "new_run", "sessionId": "new_session"}
    failure = {
        "state": "error",
        "running": False,
        "loaded_model_id": model,
        "loaded_model_path": report["fixture"]["model"]["path"],
        "host": None,
        "port": None,
        "base_url": None,
        "last_error": "llama-server exited unexpectedly",
    }
    engine = {
        "pid": 11,
        "startTicks": 101,
        "path": "/bin/llama-server",
        "sha256": hashes["llama-server"],
    }
    runtime = {
        "pid": 12,
        "startTicks": 102,
        "path": "/bin/zoc-studio-agent-runtime",
        "sha256": hashes["zoc-studio-agent-runtime"],
    }
    completed = receipt()
    completed["modelId"] = model
    return {
        "scope": scope,
        "engineBefore": engine,
        "runtimeProcess": runtime,
        "reloadRuntimeProcess": {**runtime, "pid": 22, "startTicks": 202},
        "injection": {
            "method": "pidfd",
            "signal": "SIGKILL",
            "sentAtNs": "300",
            "completedAtNs": "301",
            "engineProcess": dict(engine),
        },
        "before": faults.run_snapshot(before, "crashed_run"),
        "failed": faults.run_snapshot(after, "crashed_run"),
        "restored": faults.run_snapshot(after, "crashed_run"),
        "restoredFailureUi": {
            "runId": "crashed_run",
            "sessionId": "crashed_session",
            "recordedState": "failed",
            "text": "connection closed",
        },
        "failureStatus": failure,
        "failureUi": {
            "state": "error",
            "modelId": model,
            "endpoint": "",
            "text": failure["last_error"],
            "reloadEnabled": True,
        },
        "failedInference": {
            "schemaVersion": 1,
            **scope,
            "state": "failed",
            "inferenceReceipts": after["messages"][0]["metadata"]["inferenceReceipts"],
        },
        "engineReloaded": {**engine, "pid": 21, "startTicks": 201},
        "reloadScope": reload_scope,
        "reloadSubmittedAtNs": "390",
        "reloadInference": {
            "schemaVersion": 1,
            **reload_scope,
            "state": "completed",
            "inferenceReceipts": [completed],
        },
        "reloadAnswer": "916",
    }, report


def test_complete_synthetic_model_crash_evidence_contract() -> None:
    value, report = contract_input()
    faults.validate_model_crash(value, report)


@pytest.mark.parametrize(
    "change",
    [
        lambda v: v.update(before=None),
        lambda v: v["before"].update(receipts=[receipt()]),
        lambda v: v["before"].update(journal=[]),
        lambda v: v["failed"].update(text="lost partial"),
        lambda v: v["restored"].update(lastSeq=999),
        lambda v: v["failed"].update(messageId="replacement"),
        lambda v: v["failed"].update(journal=[]),
        lambda v: v["injection"].update(method="kill"),
        lambda v: v["injection"].update(engineProcess={}),
        lambda v: v["injection"].update(sentAtNs="1"),
        lambda v: v["injection"].update(completedAtNs="299"),
        lambda v: v["failureStatus"].update(running=True),
        lambda v: v["failureStatus"].update(port=1234),
        lambda v: v["failureStatus"].update(base_url="http://localhost:1234"),
        lambda v: v["failureUi"].update(reloadEnabled=False),
        lambda v: v["failureUi"].update(text="No model loaded"),
        lambda v: v["failureUi"].update(endpoint="http://localhost:1234"),
        lambda v: v["failedInference"].update(state="completed"),
        lambda v: v["failedInference"].update(sessionId="other"),
        lambda v: v["failedInference"]["inferenceReceipts"][0].update(usageComplete=True),
        lambda v: v["failedInference"]["inferenceReceipts"][0].update(completedNs="299"),
        lambda v: v["failedInference"]["inferenceReceipts"][0].update(runtimePid=999),
        lambda v: v["runtimeProcess"].update(sha256="c" * 64),
        lambda v: v.update(engineReloaded=dict(v["engineBefore"])),
        lambda v: v.update(reloadRuntimeProcess=dict(v["runtimeProcess"])),
        lambda v: v["reloadScope"].update(runId="crashed_run"),
        lambda v: v.update(reloadAnswer="unknown"),
        lambda v: v["reloadInference"]["inferenceReceipts"][0].update(requestId="failed_request"),
        lambda v: v["reloadInference"]["inferenceReceipts"][0].update(status="failed"),
        lambda v: v["reloadInference"]["inferenceReceipts"][0].update(clockId="old_clock"),
        lambda v: v.update(reloadSubmittedAtNs="1"),
        lambda v: v["failed"].update(failure=None),
        lambda v: v["failed"].update(
            lifecycle={"state": "completed", "code": None, "message": None}
        ),
        lambda v: v["restoredFailureUi"].update(recordedState="running"),
        lambda v: v["restoredFailureUi"].update(text="partial response without failure"),
        lambda v: v["restoredFailureUi"].update(runId="wrong_run"),
    ],
)
def test_missing_tampered_false_completion_or_replayed_fault_evidence_is_rejected(
    change: Any,
) -> None:
    value, report = contract_input()
    value = copy.deepcopy(value)
    change(value)
    with pytest.raises(ValueError):
        faults.validate_model_crash(value, report)


@pytest.mark.parametrize(
    "change",
    [
        lambda v: v.update(schemaVersion=True),
        lambda v: v["messages"].append(copy.deepcopy(v["messages"][0])),
        lambda v: v["messages"][0]["parts"].append(
            {"type": "tool-command", "state": "output-available"}
        ),
        lambda v: v["messages"][0]["metadata"].update(lastSeq=True),
        lambda v: v["messages"][0]["parts"][0].update(text=""),
        lambda v: v["messages"][0]["metadata"].update(inferenceReceipts=[receipt(), receipt()]),
        lambda v: v.update(runJournal=[]),
    ],
)
def test_partial_snapshot_refuses_malformed_receipts_or_unsafe_effect_prompt(change: Any) -> None:
    value = saved()
    change(value)
    with pytest.raises(ValueError):
        faults.run_snapshot(value, "crashed_run")


def test_partial_snapshot_allows_null_draft_and_incomplete_inference_without_inventing_usage() -> (
    None
):
    assert faults.run_snapshot(saved(), "crashed_run")["receipts"] == []
    value = faults.run_snapshot(saved(True), "crashed_run")
    assert value["receipts"][0]["outputTokens"] is None
    assert value["partsSha256"] == json_digest(saved(True)["messages"][0]["parts"])


@pytest.mark.parametrize(
    "damage",
    [
        "missing-lifecycle",
        "missing-error",
        "completed",
        "wrong-run",
        "wrong-message",
        "future-sequence",
        "contradictory-reason",
    ],
)
def test_restart_evidence_requires_saved_failed_lifecycle_and_owning_error(damage: str) -> None:
    value = saved(True)
    parts = value["messages"][0]["parts"]
    if damage == "missing-lifecycle":
        parts.pop(1)
    elif damage == "missing-error":
        parts.pop(2)
    elif damage == "completed":
        parts[1]["data"]["state"] = "completed"
    elif damage == "wrong-run":
        parts[2]["data"]["runId"] = "another_run"
    elif damage == "wrong-message":
        parts[1]["data"]["messageId"] = "another_message"
    elif damage == "future-sequence":
        parts[2]["data"]["seq"] = 999
    else:
        parts[2]["data"]["message"] = "a different reason"
    with pytest.raises(ValueError):
        faults.run_snapshot(value, "crashed_run")
