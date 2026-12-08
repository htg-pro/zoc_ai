"""Installed model-crash candidates and socket-free evidence validation.

Only unrestricted Linux qualification invokes the pidfd fault injector. Synthetic
proc trees and receipts exercise these guards without signalling real processes.
"""

from __future__ import annotations

import os
import signal
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any

from installed_faults import json_digest
from performance_evidence import (
    HASH,
    MAX_PROCESSES,
    bounded_read,
    bounded_string,
    fields,
    file_digest_and_identity,
    inference_for_run,
    integer,
    process_identity,
    timestamp,
    validate_inference,
)


def _owned_processes(
    roots: dict[int, int], proc: Path
) -> tuple[dict[int, tuple[int, int]], set[int]]:
    if not isinstance(roots, dict) or not 1 <= len(roots) <= 16:
        raise ValueError("Model fault requires bounded owned roots")
    table: dict[int, tuple[int, int]] = {}
    entries = 0
    for entry in proc.iterdir():
        if not entry.name.isdecimal():
            continue
        entries += 1
        if entries > MAX_PROCESSES:
            raise ValueError("Model fault process inventory exceeds its bound")
        pid = integer(int(entry.name), "process PID")
        try:
            table[pid] = process_identity(proc, pid)
        except FileNotFoundError:
            continue
    for pid, ticks in roots.items():
        integer(pid, "owned root PID")
        integer(ticks, "owned root start ticks")
        if table.get(pid, (None, None))[1] != ticks:
            raise ValueError("Installed process root exited or was reused")
    reached = set(roots)
    while True:
        children = {pid for pid, (parent, _) in table.items() if parent in reached} - reached
        if not children:
            break
        reached.update(children)
    return table, reached - set(roots)


def identify_process(
    roots: dict[int, int], path: Path, expected_hash: str, proc: Path = Path("/proc")
) -> dict[str, Any]:
    """Find exactly one pinned sidecar inside still-owned installed trees."""
    if path.name not in {"llama-server", "zoc-studio-agent-runtime"}:
        raise ValueError("Model fault executable differs from installed provenance")
    return identify_owned_executable(roots, path, expected_hash, proc)


def identify_owned_executable(
    roots: dict[int, int],
    path: Path,
    expected_hash: str,
    proc: Path = Path("/proc"),
    matches_command: Callable[[Path], bool] | None = None,
) -> dict[str, Any]:
    """Observe one pinned executable without signalling it."""
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError("Model fault executable differs from installed provenance")
    digest, expected_file = file_digest_and_identity(path)
    if digest != expected_hash:
        raise ValueError("Model fault executable differs from installed provenance")
    table, reached = _owned_processes(roots, proc)
    matches = []
    for pid in sorted(reached):
        directory = proc / str(pid)
        try:
            if os.readlink(directory / "exe") != str(path):
                continue
            if matches_command is not None and not matches_command(directory):
                continue
            mapped_file = (directory / "exe").stat()
        except FileNotFoundError:
            continue
        if (
            mapped_file.st_dev,
            mapped_file.st_ino,
            mapped_file.st_size,
            mapped_file.st_mtime_ns,
            mapped_file.st_ctime_ns,
        ) != (
            expected_file.st_dev,
            expected_file.st_ino,
            expected_file.st_size,
            expected_file.st_mtime_ns,
            expected_file.st_ctime_ns,
        ):
            raise ValueError("Running executable differs from the pinned file identity")
        if process_identity(proc, pid) != table[pid]:
            raise ValueError("Engine process identity changed while selecting the fault")
        matches.append(
            {"pid": pid, "startTicks": table[pid][1], "path": str(path), "sha256": expected_hash}
        )
    if len(matches) != 1:
        raise ValueError("Fault requires exactly one identified installed process")
    return matches[0]


def identify_engine(
    roots: dict[int, int],
    path: Path,
    expected_hash: str,
    model_path: str,
    model_id: str,
    proc: Path = Path("/proc"),
) -> dict[str, Any]:
    engine = identify_process(roots, path, expected_hash, proc)
    if path.name != "llama-server" or not Path(model_path).is_absolute():
        raise ValueError("Fault requires the selected model engine and absolute weights")
    bounded_string(model_path, "model path", 4096)
    bounded_string(model_id, "model identity", 256)
    args = bounded_read(proc / str(engine["pid"]) / "cmdline").decode().split("\0")
    for option, expected in (("-m", model_path), ("--alias", model_id)):
        positions = [index for index, item in enumerate(args) if item == option]
        if len(positions) != 1 or args[positions[0] + 1 : positions[0] + 2] != [expected]:
            raise ValueError("Owned engine arguments differ from selected model")
    if process_identity(proc, engine["pid"])[1] != engine["startTicks"]:
        raise ValueError("Engine process changed while reading its arguments")
    return engine


def _crash_owned_process(
    process: dict[str, Any], verify: Callable[[], dict[str, Any]]
) -> tuple[str, str]:
    fields(process, {"pid", "startTicks", "path", "sha256"}, "selected fault process")
    integer(process["pid"], "selected process PID")
    integer(process["startTicks"], "selected process start ticks")
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise ValueError("Installed process-crash qualification requires Linux pidfd support")
    if verify() != process:
        raise ValueError("Selected engine was replaced before opening its process handle")
    handle = os.pidfd_open(process["pid"], 0)
    try:
        # Opening after the first lookup could capture a reused PID. Revalidate
        # while holding the handle; subsequent PID reuse cannot retarget pidfd.
        if verify() != process:
            raise ValueError("Engine identity changed after opening its process handle")
        sent = time.monotonic_ns()
        signal.pidfd_send_signal(handle, signal.SIGKILL, None, 0)
        completed = time.monotonic_ns()
    finally:
        os.close(handle)
    return str(sent), str(completed)


def crash_engine(
    roots: dict[int, int],
    engine: dict[str, Any],
    model_path: str,
    model_id: str,
    proc: Path = Path("/proc"),
) -> dict[str, Any]:
    """Signal the validated process handle; never fall back to an unbound PID."""
    sent, completed = _crash_owned_process(
        engine,
        lambda: identify_engine(
            roots, Path(engine["path"]), engine["sha256"], model_path, model_id, proc
        ),
    )
    return {
        "method": "pidfd",
        "signal": "SIGKILL",
        "sentAtNs": sent,
        "completedAtNs": completed,
        "engineProcess": dict(engine),
    }


def crash_runtime(
    roots: dict[int, int], runtime: dict[str, Any], proc: Path = Path("/proc")
) -> dict[str, Any]:
    if Path(runtime["path"]).name != "zoc-studio-agent-runtime":
        raise ValueError("Runtime fault cannot target a different installed process")
    sent, completed = _crash_owned_process(
        runtime, lambda: identify_process(roots, Path(runtime["path"]), runtime["sha256"], proc)
    )
    return {
        "method": "pidfd",
        "signal": "SIGKILL",
        "sentAtNs": sent,
        "completedAtNs": completed,
        "runtimeProcess": dict(runtime),
    }


def run_snapshot(value: Any, run_id: str) -> dict[str, Any]:
    """Actual partial/failed run evidence, allowing null drafts and incomplete usage."""
    if (
        not isinstance(value, dict)
        or type(value.get("schemaVersion")) is not int
        or value.get("schemaVersion") != 1
        or type(value.get("revision")) is not int
        or value["revision"] < 0
        or not isinstance(value.get("messages"), list)
        or not 1 <= len(value["messages"]) <= 5000
    ):
        raise ValueError("Model fault requires a versioned saved conversation")
    messages = [
        message
        for message in value["messages"]
        if isinstance(message, dict)
        and message.get("role") == "assistant"
        and isinstance(message.get("metadata"), dict)
        and message["metadata"].get("runId") == run_id
    ]
    if len(messages) != 1:
        raise ValueError("Model fault requires one saved assistant for its actual run")
    message = messages[0]
    metadata = message["metadata"]
    bounded_string(message.get("id"), "saved assistant identity", 256)
    bounded_string(metadata.get("provider"), "saved provider identity", 256)
    bounded_string(metadata.get("model"), "saved model identity", 256)
    integer(metadata.get("lastSeq"), "saved event sequence")
    parts = message.get("parts")
    if not isinstance(parts, list) or len(parts) > 10000:
        raise ValueError("Model fault saved structured parts are absent or unbounded")
    text = ""
    lifecycle = None
    failure = None
    for part in parts:
        if not isinstance(part, dict) or not isinstance(part.get("type"), str):
            raise ValueError("Model fault saved part is malformed")
        if part["type"].startswith("tool-") or part["type"] == "dynamic-tool":
            raise ValueError("Model crash prompt unexpectedly executed a tool")
        if part["type"] == "text":
            if not isinstance(part.get("text"), str):
                raise ValueError("Saved partial text is malformed")
            text += part["text"]
        if part["type"] in {"data-zoc-run", "data-zoc-error"}:
            data = part.get("data")
            if (
                not isinstance(data, dict)
                or data.get("runId") != run_id
                or data.get("messageId") != message["id"]
            ):
                raise ValueError("Saved lifecycle/error belongs to another run or message")
            integer(data.get("seq"), "saved lifecycle/error sequence", 1, metadata["lastSeq"])
            if part["type"] == "data-zoc-run":
                if data.get("type") != "run-lifecycle" or data.get("state") not in {
                    "running",
                    "failed",
                }:
                    raise ValueError("Model-crash saved lifecycle is absent or falsely terminal")
                lifecycle = {
                    "state": data["state"],
                    "code": data.get("code"),
                    "message": data.get("message"),
                }
            else:
                if data.get("type") != "error":
                    raise ValueError("Saved run failure is malformed")
                bounded_string(data.get("code"), "saved failure code", 256)
                bounded_string(data.get("message"), "saved failure message", 4096)
                failure = {"code": data["code"], "message": data["message"]}
    bounded_string(text, "saved partial output", 65536)
    if lifecycle is None or (
        lifecycle["state"] == "failed"
        and (
            failure is None
            or lifecycle["code"] != failure["code"]
            or lifecycle["message"] != failure["message"]
        )
    ):
        raise ValueError("Actual saved run lacks its lifecycle and visible failure reason")
    receipts = metadata.get("inferenceReceipts", [])
    if not isinstance(receipts, list) or len(receipts) > 1:
        raise ValueError("Model crash run has duplicate or invalid inference receipts")
    journal = value.get("runJournal")
    if not isinstance(journal, list) or not 1 <= len(journal) <= 50000:
        raise ValueError("Actual model run journal is absent")
    journal = [
        entry for entry in journal if isinstance(entry, dict) and entry.get("runId") == run_id
    ]
    if not journal or any(not isinstance(entry.get("id"), str) for entry in journal):
        raise ValueError("Actual model run checkpoint identities are absent")
    return {
        "messageId": message["id"],
        "runId": run_id,
        "providerId": metadata["provider"],
        "modelId": metadata["model"],
        "lastSeq": metadata["lastSeq"],
        "text": text,
        "partsSha256": json_digest(parts),
        "receipts": receipts,
        "journal": journal,
        "lifecycle": lifecycle,
        "failure": failure,
    }


def validate_model_crash(value: Any, report: dict[str, Any]) -> None:
    value = fields(
        value,
        {
            "scope",
            "engineBefore",
            "runtimeProcess",
            "reloadRuntimeProcess",
            "injection",
            "before",
            "failed",
            "restored",
            "restoredFailureUi",
            "failureStatus",
            "failureUi",
            "failedInference",
            "engineReloaded",
            "reloadScope",
            "reloadSubmittedAtNs",
            "reloadInference",
            "reloadAnswer",
        },
        "installed model-crash workflow",
    )
    scope = fields(value["scope"], {"runId", "sessionId", "workspaceRoot"}, "model-crash scope")
    for key, item in scope.items():
        bounded_string(item, key, 4096 if key == "workspaceRoot" else 256)
    before, failed, restored = value["before"], value["failed"], value["restored"]
    keys = {
        "messageId",
        "runId",
        "providerId",
        "modelId",
        "lastSeq",
        "text",
        "partsSha256",
        "receipts",
        "journal",
        "lifecycle",
        "failure",
    }
    model_id = report["residentModel"]["loaded_model_id"]
    bounded_string(model_id, "selected model identity", 256)
    for name, item in (("before", before), ("failed", failed), ("restored", restored)):
        fields(item, keys, name + " actual model run snapshot")
        bounded_string(item["messageId"], "saved assistant identity", 256)
        if not isinstance(item["partsSha256"], str) or HASH.fullmatch(item["partsSha256"]) is None:
            raise ValueError("Actual saved part hash is absent")
        if (
            item["runId"] != scope["runId"]
            or item["providerId"] != "local-llamacpp"
            or item["modelId"] != model_id
        ):
            raise ValueError("Saved model fault run identity differs")
        bounded_string(item["text"], "actual partial response", 65536)
        integer(item["lastSeq"], "actual checkpoint sequence")
        if (
            not isinstance(item["journal"], list)
            or not item["journal"]
            or len(item["journal"]) > 50000
        ):
            raise ValueError("Model-crash journal is missing or unbounded")
        if any(
            not isinstance(entry, dict)
            or entry.get("runId") != scope["runId"]
            or not isinstance(entry.get("id"), str)
            or not isinstance(entry.get("type"), str)
            for entry in item["journal"]
        ):
            raise ValueError("Model-crash journal belongs to another run")
        if len({entry["id"] for entry in item["journal"]}) != len(item["journal"]):
            raise ValueError("Model-crash journal contains duplicate event identities")
    if before["receipts"] != [] or not any(
        entry.get("type") == "run.checkpoint" for entry in before["journal"]
    ):
        raise ValueError("Fault did not occur during an actual incomplete checkpointed response")
    if (
        before["lifecycle"] != {"state": "running", "code": None, "message": None}
        or before["failure"] is not None
    ):
        raise ValueError("Model fault was not injected into a saved running response")
    failed_lifecycle = fields(
        failed["lifecycle"], {"state", "code", "message"}, "saved failed lifecycle"
    )
    failed_error = fields(failed["failure"], {"code", "message"}, "saved failed run error")
    bounded_string(failed_error["code"], "saved run error code", 256)
    bounded_string(failed_error["message"], "saved run error reason", 4096)
    if failed_lifecycle != {"state": "failed", **failed_error}:
        raise ValueError("Saved model crash lost its failed state or reason")
    restored_ui = fields(
        value["restoredFailureUi"],
        {"runId", "sessionId", "recordedState", "text"},
        "mounted restored run failure",
    )
    bounded_string(restored_ui["text"], "mounted restored run reason", 65536)
    if (
        restored_ui["runId"] != scope["runId"]
        or restored_ui["sessionId"] != scope["sessionId"]
        or restored_ui["recordedState"] != "failed"
        or failed_error["message"] not in restored_ui["text"]
    ):
        raise ValueError("Restart did not restore the mounted failed run state and reason")
    if (
        failed["messageId"] != before["messageId"]
        or not failed["text"].startswith(before["text"])
        or failed["lastSeq"] < before["lastSeq"]
        or restored != failed
    ):
        raise ValueError("Partial output or failed receipt did not survive restart exactly")
    if not any(entry.get("type") == "run.finished" for entry in failed["journal"]):
        raise ValueError("Model-crash terminal journal was not saved")
    expected_hash = next(
        item["sha256"]
        for item in report["release"]["executables"]
        if item["name"] == "llama-server"
    )
    engines = []
    for name in ("engineBefore", "engineReloaded"):
        engine = fields(value[name], {"pid", "startTicks", "path", "sha256"}, name)
        integer(engine["pid"], "engine PID")
        integer(engine["startTicks"], "engine start ticks")
        if (
            engine["sha256"] != expected_hash
            or not isinstance(engine["path"], str)
            or not Path(engine["path"]).is_absolute()
            or Path(engine["path"]).name != "llama-server"
        ):
            raise ValueError("Fault engine differs from installed provenance")
        engines.append(engine)
    if (engines[0]["pid"], engines[0]["startTicks"]) == (
        engines[1]["pid"],
        engines[1]["startTicks"],
    ) or engines[0]["path"] != engines[1]["path"]:
        raise ValueError("Explicit reload did not create a new pinned engine process")
    injected = fields(
        value["injection"],
        {"method", "signal", "sentAtNs", "completedAtNs", "engineProcess"},
        "model fault injection",
    )
    sent = timestamp(injected["sentAtNs"], "fault signal time")
    timestamp(injected["completedAtNs"], "fault signal return", sent)
    if (
        injected["method"] != "pidfd"
        or injected["signal"] != "SIGKILL"
        or injected["engineProcess"] != engines[0]
    ):
        raise ValueError("Fault did not target the bound installed engine handle")
    status = value["failureStatus"]
    if (
        not isinstance(status, dict)
        or status.get("state") != "error"
        or status.get("running") is not False
        or status.get("loaded_model_id") != model_id
        or status.get("loaded_model_path") != report["fixture"]["model"]["path"]
        or any(status.get(key) is not None for key in ("host", "port", "base_url"))
    ):
        raise ValueError("Crashed model retained readiness or a stale endpoint")
    bounded_string(status.get("last_error"), "native model crash reason", 4096)
    ui = fields(
        value["failureUi"],
        {"state", "modelId", "endpoint", "text", "reloadEnabled"},
        "mounted model failure",
    )
    bounded_string(ui["text"], "mounted model failure reason", 65536)
    if (
        ui["state"] != "error"
        or ui["modelId"] != model_id
        or ui["reloadEnabled"] is not True
        or ui["endpoint"] != ""
        or status["last_error"] not in ui["text"]
    ):
        raise ValueError("Mounted model failure lacks its native reason or explicit reload")
    response = fields(
        value["failedInference"],
        {"schemaVersion", "workspaceRoot", "runId", "sessionId", "state", "inferenceReceipts"},
        "failed inference response",
    )
    if (
        type(response["schemaVersion"]) is not int
        or response["schemaVersion"] != 1
        or response["state"] != "failed"
        or any(response[key] != scope[key] for key in scope)
    ):
        raise ValueError("Crashed model run was not reported failed in its actual scope")
    receipts = response["inferenceReceipts"]
    if not isinstance(receipts, list) or len(receipts) != 1 or receipts != failed["receipts"]:
        raise ValueError("Failed provider receipt differs from persisted conversation")
    receipt = receipts[0]
    if (
        not isinstance(receipt, dict)
        or receipt.get("status") != "failed"
        or receipt.get("usageComplete") is not False
        or receipt.get("providerId") != "local-llamacpp"
        or receipt.get("modelId") != model_id
        or receipt.get("clock") != "linux-clock-monotonic-ns"
        or receipt.get("source") != "runtime-provider-usage"
        or not isinstance(receipt.get("error"), dict)
    ):
        raise ValueError("Model-crash receipt falsely reports complete inference")
    bounded_string(receipt.get("requestId"), "failed request identity", 256)
    bounded_string(receipt.get("clockId"), "failed request clock identity", 256)
    bounded_string(receipt["error"].get("code"), "failed inference error", 256)
    bounded_string(receipt["error"].get("message"), "failed inference reason", 4096)
    runtime = fields(
        value["runtimeProcess"], {"pid", "startTicks", "path", "sha256"}, "failed runtime process"
    )
    integer(runtime["pid"], "failed runtime PID")
    integer(runtime["startTicks"], "failed runtime start ticks")
    expected_runtime_hash = next(
        item["sha256"]
        for item in report["release"]["executables"]
        if item["name"] == "zoc-studio-agent-runtime"
    )
    if (
        runtime["sha256"] != expected_runtime_hash
        or not isinstance(runtime["path"], str)
        or Path(runtime["path"]).name != "zoc-studio-agent-runtime"
        or not Path(runtime["path"]).is_absolute()
        or ".." in Path(runtime["path"]).parts
    ):
        raise ValueError("Failed runtime process differs from installed provenance")
    if receipt.get("runtimePid") != runtime["pid"]:
        raise ValueError("Failed inference did not use the identified installed runtime")
    start = timestamp(receipt.get("requestStartedNs"), "failed request start")
    first = timestamp(receipt.get("firstOutputNs"), "failed request first output", start)
    timestamp(receipt.get("completedNs"), "failed request completion", sent)
    if first > sent:
        raise ValueError("Fault was injected before actual provider output")
    reload_scope = fields(
        value["reloadScope"], {"runId", "sessionId", "workspaceRoot"}, "reload inference scope"
    )
    if (
        reload_scope["runId"] == scope["runId"]
        or reload_scope["workspaceRoot"] != scope["workspaceRoot"]
    ):
        raise ValueError("Model recovery blindly resumed the crashed run")
    reload_receipt = inference_for_run(value["reloadInference"], reload_scope)
    if reload_receipt.get("requestId") == receipt["requestId"]:
        raise ValueError("Reload inference reused the crashed request")
    validate_inference(
        {
            "runId": reload_scope["runId"],
            "sessionId": reload_scope["sessionId"],
            "submittedAtNs": value["reloadSubmittedAtNs"],
            "runtimeProcess": value["reloadRuntimeProcess"],
            "receipt": reload_receipt,
        },
        report,
    )
    timestamp(value["reloadSubmittedAtNs"], "explicit recovery submission", sent)
    restarted = value["reloadRuntimeProcess"]
    if (runtime["pid"], runtime["startTicks"]) == (
        restarted["pid"],
        restarted["startTicks"],
    ) or reload_receipt.get("clockId") == receipt.get("clockId"):
        raise ValueError("Recovery evidence did not survive an actual runtime restart")
    if not isinstance(value["reloadAnswer"], str) or value["reloadAnswer"].strip() != "916":
        raise ValueError("Explicit recovery did not produce the fresh offline answer")
