"""Installed runtime-crash evidence: completed effects must survive without replay.

These contracts never launch a process. The installed driver supplies observations
from its private fixture; synthetic inputs only test the validators.
"""

from __future__ import annotations

from pathlib import Path
from typing import Any

from installed_faults import json_digest, snapshot
from performance_evidence import (
    HASH,
    bounded_string,
    fields,
    inference_for_run,
    integer,
    timestamp,
    validate_inference,
)

EFFECT_PATH = "runtime-effect.txt"
EFFECT_BEFORE = "0\n"
EFFECT_AFTER = "1\n"
EFFECT_STDOUT = "runtime effect completed 1\n"
EFFECT_SCRIPT = "from pathlib import Path; p=Path('runtime-effect.txt'); n=int(p.read_text())+1; p.write_text(str(n)+'\\n'); print('runtime effect completed '+str(n), flush=True)"


def command_input(python: str) -> dict[str, Any]:
    if not isinstance(python, str) or not Path(python).is_absolute() or ".." in Path(python).parts:
        raise ValueError("Effect qualification requires its pinned Python executable")
    return {
        "command": python,
        "args": ["-I", "-B", "-c", EFFECT_SCRIPT],
        "cwd": None,
        "timeoutMs": 60000,
    }


def effect_snapshot(value: Any, scope: dict[str, str], python: str) -> dict[str, Any]:
    if (
        not isinstance(value, dict)
        or type(value.get("schemaVersion")) is not int
        or value["schemaVersion"] != 1
        or type(value.get("revision")) is not int
        or value["revision"] < 0
    ):
        raise ValueError("Runtime fault requires a versioned actual transcript")
    messages = value.get("messages")
    if not isinstance(messages, list) or not 1 <= len(messages) <= 5000:
        raise ValueError("Runtime fault conversation is absent or unbounded")
    selected = [
        message
        for message in messages
        if isinstance(message, dict)
        and message.get("role") == "assistant"
        and isinstance(message.get("metadata"), dict)
        and message["metadata"].get("runId") == scope["runId"]
    ]
    if len(selected) != 1:
        raise ValueError("Runtime fault requires one assistant for the actual owned run")
    message = selected[0]
    metadata = message["metadata"]
    bounded_string(message.get("id"), "actual assistant identity", 256)
    integer(metadata.get("lastSeq"), "actual persisted sequence")
    bounded_string(metadata.get("model"), "actual model identity", 256)
    if metadata.get("provider") != "local-llamacpp":
        raise ValueError("Runtime fault requires the actual local provider")
    parts = message.get("parts")
    if not isinstance(parts, list) or len(parts) > 10000:
        raise ValueError("Runtime fault structured parts are absent or unbounded")
    commands, approvals, lifecycle, text = [], [], None, ""
    for part in parts:
        if not isinstance(part, dict) or not isinstance(part.get("type"), str):
            raise ValueError("Runtime fault part is malformed")
        if part["type"] == "text":
            if not isinstance(part.get("text"), str):
                raise ValueError("Actual partial output is malformed")
            text += part["text"]
        elif part["type"] == "tool-workspace_run_command" or (
            part["type"] == "dynamic-tool" and part.get("toolName") == "workspace_run_command"
        ):
            if (
                part.get("state") != "output-available"
                or part.get("preliminary") is True
                or part.get("input") != command_input(python)
            ):
                raise ValueError("The approved command has no exact completed receipt")
            output = fields(
                part.get("output"),
                {"ok", "exitCode", "stdout", "stderr", "timedOut"},
                "actual effect output",
            )
            if (
                output
                != {
                    "ok": True,
                    "exitCode": 0,
                    "stdout": EFFECT_STDOUT,
                    "stderr": "",
                    "timedOut": False,
                }
                or type(output["exitCode"]) is not int
                or output["ok"] is not True
                or output["timedOut"] is not False
            ):
                raise ValueError("The effect did not finish successfully exactly once")
            bounded_string(part.get("toolCallId"), "actual completed call identity", 256)
            commands.append(part)
        elif part["type"].startswith("tool-") or part["type"] == "dynamic-tool":
            raise ValueError("Runtime fault prompt executed an additional tool")
        elif part["type"] in {"data-zoc-run", "data-zoc-permission"}:
            data = part.get("data")
            if (
                not isinstance(data, dict)
                or data.get("runId") != scope["runId"]
                or data.get("messageId") != message["id"]
            ):
                raise ValueError("Runtime fault state/approval belongs to another run")
            integer(data.get("seq"), "actual state/approval sequence", 1, metadata["lastSeq"])
            if part["type"] == "data-zoc-run":
                lifecycle = data.get("state")
            else:
                if (
                    data.get("type") != "permission-request"
                    or data.get("decision") != "approve"
                    or data.get("decidedScope") != "call"
                    or data.get("toolName") != "workspace_run_command"
                ):
                    raise ValueError("Completed effect lost its actual call-scoped approval")
                bounded_string(data.get("requestId"), "actual approval identity", 256)
                approvals.append(part)
    if (
        len(commands) != 1
        or len(approvals) != 1
        or lifecycle not in {"running", "interrupted", "failed"}
    ):
        raise ValueError("Actual effect receipt, approval or incomplete lifecycle is absent")
    bounded_string(text, "actual saved partial response", 65536)
    receipts = metadata.get("inferenceReceipts")
    if not isinstance(receipts, list) or len(receipts) != 1:
        raise ValueError("Effect crash requires the completed first model request only")
    journal = value.get("runJournal")
    if not isinstance(journal, list) or len(journal) > 50000:
        raise ValueError("Runtime fault journal is absent or unbounded")
    journal = [
        entry
        for entry in journal
        if isinstance(entry, dict) and entry.get("runId") == scope["runId"]
    ]
    if (
        not journal
        or any(
            not isinstance(entry.get("id"), str) or not isinstance(entry.get("type"), str)
            for entry in journal
        )
        or len({entry["id"] for entry in journal}) != len(journal)
    ):
        raise ValueError("Actual checkpoint/admission identities are invalid")
    if not any(
        entry["type"] == "run.checkpoint"
        and type(entry.get("lastSeq")) is int
        and entry["lastSeq"] == metadata["lastSeq"]
        for entry in journal
    ):
        raise ValueError("The completed effect is not inside an actual durable checkpoint")
    admitted = [entry for entry in journal if entry["type"] == "run.admitted"]
    if len(admitted) != 1 or admitted[0].get("workspaceGeneration") != scope["workspaceRoot"]:
        raise ValueError("The command has no unique durable scoped admission")
    for key in ("userMessageId", "idempotencyKey"):
        bounded_string(admitted[0].get(key), "actual admission " + key, 256)
    return {
        "messageId": message["id"],
        "runId": scope["runId"],
        "providerId": metadata["provider"],
        "modelId": metadata["model"],
        "lastSeq": metadata["lastSeq"],
        "text": text,
        "commandPart": commands[0],
        "approvalPart": approvals[0],
        "lifecycle": lifecycle,
        "receipts": receipts,
        "journal": journal,
    }


def validate_runtime_effect(value: Any, report: dict[str, Any], files: dict[str, Any]) -> None:
    value = fields(
        value,
        {
            "scope",
            "runtimeBefore",
            "runtimeReconnected",
            "runtimeRestarted",
            "engineBefore",
            "engineReconnected",
            "statusBefore",
            "statusReconnected",
            "crashReport",
            "injection",
            "before",
            "reconnected",
            "restored",
            "reconnectedUi",
            "restoredUi",
            "filesBefore",
            "filesAfterEffect",
            "filesAfterReconnect",
            "filesAfterRestart",
            "filesAfterFreshRun",
            "freshScope",
            "freshSubmittedAtNs",
            "freshInference",
            "freshAnswer",
        },
        "installed completed-effect runtime crash",
    )
    scope = fields(value["scope"], {"runId", "sessionId", "workspaceRoot"}, "effect run scope")
    for key, item in scope.items():
        bounded_string(item, key, 4096 if key == "workspaceRoot" else 256)
    expected = command_input(report["fixture"]["tools"]["python"]["path"])
    before = value["before"]
    summary_keys = {
        "messageId",
        "runId",
        "providerId",
        "modelId",
        "lastSeq",
        "text",
        "commandPart",
        "approvalPart",
        "lifecycle",
        "receipts",
        "journal",
    }
    for name in ("before", "reconnected", "restored"):
        item = fields(value[name], summary_keys, "actual " + name + " checkpoint")
        if (
            item["runId"] != scope["runId"]
            or item["providerId"] != "local-llamacpp"
            or item["modelId"] != report["residentModel"]["loaded_model_id"]
            or item["lifecycle"] not in {"running", "interrupted", "failed"}
        ):
            raise ValueError("Recovery relabelled the interrupted effect as completed")
        integer(item["lastSeq"], "saved event sequence")
        bounded_string(item["text"], "retained partial output", 65536)
        if (
            not isinstance(item["commandPart"], dict)
            or not isinstance(item["approvalPart"], dict)
            or not isinstance(item["journal"], list)
            or not item["journal"]
            or len(item["journal"]) > 50000
            or not isinstance(item["receipts"], list)
            or len(item["receipts"]) != 1
        ):
            raise ValueError("Actual saved effect summary is malformed")
        command = item["commandPart"]
        if (
            command.get("type") not in {"tool-workspace_run_command", "dynamic-tool"}
            or (
                command.get("type") == "dynamic-tool"
                and command.get("toolName") != "workspace_run_command"
            )
            or command.get("preliminary") is True
        ):
            raise ValueError("Saved effect is not a completed canonical command")
        bounded_string(command.get("toolCallId"), "saved completed call identity", 256)
        output = fields(
            command.get("output"),
            {"ok", "exitCode", "stdout", "stderr", "timedOut"},
            "saved completed command output",
        )
        if (
            output
            != {"ok": True, "exitCode": 0, "stdout": EFFECT_STDOUT, "stderr": "", "timedOut": False}
            or output["ok"] is not True
            or type(output["exitCode"]) is not int
            or output["timedOut"] is not False
        ):
            raise ValueError("Saved command does not contain its successful effect receipt")
        approval = item["approvalPart"].get("data")
        if (
            not isinstance(approval, dict)
            or item["approvalPart"].get("type") != "data-zoc-permission"
            or approval.get("decidedScope") != "call"
            or approval.get("toolName") != "workspace_run_command"
            or approval.get("runId") != scope["runId"]
            or approval.get("messageId") != item["messageId"]
            or approval.get("type") != "permission-request"
        ):
            raise ValueError("Saved effect approval lost its exact run/call identity")
        bounded_string(approval.get("requestId"), "saved approval identity", 256)
        integer(approval.get("seq"), "saved approval sequence", 1, item["lastSeq"])
        if any(
            not isinstance(entry, dict)
            or not isinstance(entry.get("id"), str)
            or entry.get("runId") != scope["runId"]
            for entry in item["journal"]
        ) or len({entry["id"] for entry in item["journal"]}) != len(item["journal"]):
            raise ValueError("Saved effect has malformed or duplicate journal identities")
        if (
            item["commandPart"].get("input") != expected
            or item["commandPart"].get("state") != "output-available"
            or item["approvalPart"].get("data", {}).get("decision") != "approve"
        ):
            raise ValueError("Recovery lacks the approved exact command receipt")
        if name != "before":
            if (
                item["messageId"] != before["messageId"]
                or item["lastSeq"] < before["lastSeq"]
                or not item["text"].startswith(before["text"])
                or item["commandPart"] != before["commandPart"]
                or item["approvalPart"] != before["approvalPart"]
                or item["receipts"] != before["receipts"]
            ):
                raise ValueError("Recovery erased or replaced actual partial results/receipts")
            originals = {entry["id"]: json_digest(entry) for entry in before["journal"]}
            restored = {entry["id"]: json_digest(entry) for entry in item["journal"]}
            if (
                any(restored.get(key) != digest for key, digest in originals.items())
                or sum(entry.get("type") == "run.admitted" for entry in item["journal"]) != 1
            ):
                raise ValueError("Recovery changed original checkpoints or repeated admission")
    if before["lifecycle"] != "running" or any(
        entry.get("type") == "run.finished" for entry in before["journal"]
    ):
        raise ValueError("Runtime crash was not injected during an unfinished run")
    if not any(
        entry.get("type") == "run.checkpoint"
        and type(entry.get("lastSeq")) is int
        and entry["lastSeq"] == before["lastSeq"]
        for entry in before["journal"]
    ):
        raise ValueError("Actual completed receipt had not reached a durable checkpoint")
    initial = value["filesBefore"]
    if not isinstance(initial, dict) or initial.get(EFFECT_PATH) != snapshot(EFFECT_BEFORE):
        raise ValueError("Effect fixture was not initially unused")
    changed = {**initial, EFFECT_PATH: snapshot(EFFECT_AFTER)}
    if (
        any(
            value[key] != changed
            for key in (
                "filesAfterEffect",
                "filesAfterReconnect",
                "filesAfterRestart",
                "filesAfterFreshRun",
            )
        )
        or files != changed
    ):
        raise ValueError("A completed command repeated or another fixture file changed")
    hashes = {item["name"]: item["sha256"] for item in report["release"]["executables"]}
    processes = []
    for key in (
        "runtimeBefore",
        "runtimeReconnected",
        "runtimeRestarted",
        "engineBefore",
        "engineReconnected",
    ):
        process = fields(value[key], {"pid", "startTicks", "path", "sha256"}, key)
        integer(process["pid"], "owned process PID")
        integer(process["startTicks"], "owned process start ticks")
        path = process["path"]
        name = "llama-server" if key.startswith("engine") else "zoc-studio-agent-runtime"
        if (
            not isinstance(path, str)
            or not Path(path).is_absolute()
            or ".." in Path(path).parts
            or Path(path).name != name
            or process["sha256"] != hashes[name]
        ):
            raise ValueError("Fault process differs from installed provenance")
        processes.append((process["pid"], process["startTicks"]))
    if len(set(processes[:3])) != 3 or value["engineBefore"] != value["engineReconnected"]:
        raise ValueError("Runtime recovery did not use new runtimes with the model left resident")
    injected = fields(
        value["injection"],
        {"method", "signal", "sentAtNs", "completedAtNs", "runtimeProcess"},
        "bound runtime fault signal",
    )
    sent = timestamp(injected["sentAtNs"], "runtime crash signal")
    timestamp(injected["completedAtNs"], "runtime signal return", sent)
    if (
        injected["method"] != "pidfd"
        or injected["signal"] != "SIGKILL"
        or injected["runtimeProcess"] != value["runtimeBefore"]
    ):
        raise ValueError("Fault did not target the owned runtime process handle")
    receipt = before["receipts"][0]
    if (
        not isinstance(receipt, dict)
        or receipt.get("runtimePid") != value["runtimeBefore"]["pid"]
        or receipt.get("status") != "completed"
        or receipt.get("usageComplete") is not True
        or receipt.get("providerId") != before["providerId"]
        or receipt.get("modelId") != before["modelId"]
        or receipt.get("error") is not None
        or receipt.get("source") != "runtime-provider-usage"
        or receipt.get("clock") != "linux-clock-monotonic-ns"
        or receipt.get("finishReason") not in {"stop", "tool-calls"}
    ):
        raise ValueError("Completed first provider receipt is missing or fabricated")
    bounded_string(receipt.get("clockId"), "original provider clock identity", 256)
    bounded_string(receipt.get("requestId"), "original provider request identity", 256)
    start = timestamp(receipt.get("requestStartedNs"), "original provider request start")
    first = timestamp(receipt.get("firstOutputNs"), "original provider first output", start)
    if timestamp(receipt.get("completedNs"), "completed first provider request", first) > sent:
        raise ValueError("Command checkpoint did not precede the runtime fault")
    for key in ("statusBefore", "statusReconnected"):
        status = value[key]
        if (
            not isinstance(status, dict)
            or status.get("running") is not True
            or status.get("status") != "running"
        ):
            raise ValueError("Installed runtime status did not recover truthfully")
        integer(status.get("restarts"), "native restart counter", 0)
    if (
        value["statusReconnected"]["restarts"] <= value["statusBefore"]["restarts"]
        or not isinstance(value["statusReconnected"].get("crash_report"), str)
        or value["statusReconnected"]["crash_report"] == value["statusBefore"].get("crash_report")
    ):
        raise ValueError("Native supervision did not record a new runtime crash")
    crash = fields(
        value["crashReport"],
        {"name", "sha256", "reason", "timestamp"},
        "actual native runtime crash report",
    )
    if (
        crash["name"] != Path(value["statusReconnected"]["crash_report"]).name
        or not isinstance(crash["sha256"], str)
        or HASH.fullmatch(crash["sha256"]) is None
    ):
        raise ValueError("Native runtime crash report bytes were not observed")
    bounded_string(crash["reason"], "native runtime crash reason", 4096)
    bounded_string(crash["timestamp"], "native runtime crash timestamp", 256)
    if "agent runtime" not in crash["reason"].lower():
        raise ValueError("Observed crash report does not describe the selected runtime")
    for key in ("reconnectedUi", "restoredUi"):
        ui = fields(
            value[key],
            {
                "runId",
                "sessionId",
                "observedState",
                "recordedState",
                "text",
                "live",
                "pendingApprovals",
                "toolCallId",
                "toolState",
                "toolOutput",
            },
            "mounted interrupted effect",
        )
        if (
            ui["runId"] != scope["runId"]
            or ui["sessionId"] != scope["sessionId"]
            or ui["observedState"] not in {"interrupted", "unavailable", "failed"}
            or ui["recordedState"] not in {"running", "interrupted", "failed"}
            or ui["live"] is not False
            or type(ui["pendingApprovals"]) is not int
            or ui["pendingApprovals"] != 0
            or ui["toolCallId"] != before["commandPart"]["toolCallId"]
            or ui["toolState"] != "succeeded"
            or ui["toolOutput"] != before["commandPart"]["output"]
        ):
            raise ValueError(
                "Mounted recovery repeated approval or claimed the run was still active"
            )
        bounded_string(ui["text"], "mounted recovery reason", 65536)
        if not any(
            word in ui["text"].lower()
            for word in ("interrupt", "unavailable", "no longer", "could not", "not available")
        ):
            raise ValueError("Interrupted recovery did not show an actionable reason")
    fresh_scope = fields(
        value["freshScope"], {"runId", "sessionId", "workspaceRoot"}, "fresh offline run scope"
    )
    if (
        fresh_scope["runId"] == scope["runId"]
        or fresh_scope["workspaceRoot"] != scope["workspaceRoot"]
    ):
        raise ValueError("Fresh inference implicitly resumed the interrupted effect")
    fresh_receipt = inference_for_run(value["freshInference"], fresh_scope)
    validate_inference(
        {
            "runId": fresh_scope["runId"],
            "sessionId": fresh_scope["sessionId"],
            "submittedAtNs": value["freshSubmittedAtNs"],
            "runtimeProcess": value["runtimeRestarted"],
            "receipt": fresh_receipt,
        },
        report,
    )
    if (
        not isinstance(value["freshAnswer"], str)
        or value["freshAnswer"].strip() != "854"
        or fresh_receipt["requestId"] == receipt["requestId"]
        or fresh_receipt["clockId"] == receipt["clockId"]
    ):
        raise ValueError("Recovered runtime did not produce a fresh offline answer")
    timestamp(value["freshSubmittedAtNs"], "fresh post-restart submission", sent)
