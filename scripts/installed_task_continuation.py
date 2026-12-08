"""Installed task continuation evidence from the UI, workspace service, and retained checkout."""

from __future__ import annotations

import hashlib
import json
import os
import re
from collections.abc import Callable
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from installed_faults import json_digest, snapshot, workspace_snapshots
from installed_model_faults import identify_owned_executable
from installed_runtime_faults import EFFECT_PATH, EFFECT_STDOUT, command_input
from performance_evidence import bounded_read, bounded_string, fields, integer, timestamp

CASE = "task-coding-continuation"
COMMAND = "workspace_run_command"
TEST_TOOL = "workspace_run_tests"
VERIFY_SCRIPT = "from pathlib import Path; assert Path('runtime-effect.txt').read_bytes() == b'12\\n'; print('verified continued counter')"
INTERRUPT_SCRIPT = (
    "import os,time; from pathlib import Path; p=Path('runtime-effect.txt'); "
    "assert p.read_bytes() == b'1\\n'; f=p.open('wb'); f.write(b'2\\n'); "
    "f.flush(); os.fsync(f.fileno()); f.close(); time.sleep(120); p.write_bytes(b'3\\n')"
)
CONTINUE_SCRIPT = (
    "from pathlib import Path; p=Path('runtime-effect.txt'); n=int(p.read_text()); "
    "assert n == 2; p.write_text(str(n+10)+'\\n'); print('continued effect completed 12')"
)


def commands(python: str) -> list[dict[str, Any]]:
    first = command_input(python)
    return [
        first,
        *({**first, "args": ["-I", "-B", "-c", s]} for s in (INTERRUPT_SCRIPT, CONTINUE_SCRIPT)),
        {"command": python, "args": ["-I", "-B", "-c", VERIFY_SCRIPT], "timeoutMs": 60000},
    ]


def command_argv(command: dict[str, Any]) -> bytes:
    return b"\0".join(os.fsencode(arg) for arg in [command["command"], *command["args"], ""])


def identify_command(
    roots: dict[int, int],
    worktree: Path,
    python: dict[str, Any],
    proc: Path = Path("/proc"),
) -> dict[str, Any]:
    expected = command_argv(commands(python["path"])[1])

    def matches(directory: Path) -> bool:
        return (
            os.readlink(directory / "cwd") == str(worktree)
            and bounded_read(directory / "cmdline", 8192) == expected
        )

    process = identify_owned_executable(
        roots, Path(python["path"]), python["sha256"], proc, matches
    )
    return {**process, "cwd": str(worktree), "argvSha256": hashlib.sha256(expected).hexdigest()}


def flat_id(value: Any) -> str:
    if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_-]{1,128}", value):
        raise ValueError("Invalid fixture task or run identity")
    return value


def native_resident_rows(status: dict[str, Any]) -> list[dict[str, Any]]:
    rows = status.get("resident_models")
    if not isinstance(rows, list) or not 1 <= len(rows) <= 64:
        raise ValueError("Native model pool is absent")
    if not all(
        isinstance(row, dict) and type(row.get("inference_verified")) is bool for row in rows
    ):
        raise ValueError("Native model pool inference verification is absent")
    return [
        {
            field: row.get(field)
            for field in ("model_id", "base_url", "state", "running", "inference_verified")
        }
        for row in rows
    ]


def qualified_native_endpoint(rows: list[dict[str, Any]], model: str) -> str:
    matches = [
        r
        for r in rows
        if r.get("model_id") == model
        and r.get("state") == "ready"
        and r.get("running") is True
        and r.get("inference_verified") is True
    ]
    if len(matches) != 1:
        raise ValueError("The saved task model must have one inference-verified native endpoint")
    url = urlsplit(bounded_string(matches[0].get("base_url"), "resident endpoint", 2048))
    if (
        url.scheme != "http"
        or url.hostname not in {"127.0.0.1", "localhost", "::1"}
        or url.port is None
        or url.port <= 0
        or url.username is not None
        or url.password is not None
        or url.query
        or url.fragment
        or url.path.rstrip("/") not in {"", "/v1"}
    ):
        raise ValueError("Unexpected native task endpoint")
    return f"{url.scheme}://{url.netloc}/v1"


def qualified_admission(record: dict[str, Any], rows: list[dict[str, Any]], model: str) -> None:
    endpoint = qualified_native_endpoint(rows, model)
    admitted = next(e for e in record["journal"] if e.get("type") == "run.admitted")
    if admitted.get("qualifiedLocalModel") != {
        "modelId": model,
        "provider": "local-llamacpp",
        "baseUrl": endpoint,
    }:
        raise ValueError("Task admission did not select the ready native endpoint for this attempt")


def saved_task(home: Path, workspace: Path, session: str, task: str) -> dict[str, Any]:
    key = hashlib.sha256(f"{workspace}\0{flat_id(session)}".encode()).hexdigest()
    directory = home / ".zoc-studio" / "tasks" / key
    if directory.resolve(strict=True) != directory:
        raise ValueError("Task store location changed")
    board = json.loads(bounded_read(directory / "board.json", 8_000_000))
    if board.get("workspaceRoot") != str(workspace) or board.get("sessionId") != session:
        raise ValueError("Task board belongs to another workspace or session")
    selected = [item for item in board["tasks"] if item["id"] == flat_id(task)]
    if len(selected) != 1 or selected[0].get("sessionId") != session:
        raise ValueError("Task selection is missing or ambiguous")
    return dict(selected[0])


def retained_checkout(
    main: Path,
    owner: str,
    registrations: str,
    observe_files: Callable[[Path], dict[str, Any]] | None = None,
) -> dict[str, Any]:
    path = main / ".zoc" / "worktrees" / flat_id(owner)
    if path.resolve(strict=True) != path:
        raise ValueError("Retained checkout path changed")
    records = [
        block.split("\0") for block in registrations.split("\0\0") if block.startswith("worktree ")
    ]
    selected = [record for record in records if record[0] == "worktree " + str(path)]
    if len(selected) != 1:
        raise ValueError("The retained checkout is not registered exactly once")
    attrs = dict(field.split(" ", 1) for field in selected[0][1:] if " " in field)
    before = path.stat(follow_symlinks=False)
    record = {
        "root": str(path),
        "device": str(before.st_dev),
        "inode": str(before.st_ino),
        "branch": attrs.get("branch"),
        "headCommit": attrs.get("HEAD"),
        **(
            observe_files(path)
            if observe_files is not None
            else {"file": workspace_snapshots(path, [EFFECT_PATH])[EFFECT_PATH]}
        ),
    }
    if not os.path.samestat(before, path.stat(follow_symlinks=False)):
        raise ValueError("Retained checkout changed while reading its files")
    return record


def segment(snapshot_data: Any, run: str) -> dict[str, Any]:
    if not isinstance(snapshot_data, dict) or snapshot_data.get("recovery") is not None:
        raise ValueError("A healthy task transcript is required")
    revision = integer(snapshot_data.get("revision"), "transcript revision", 0)
    selected = [
        m
        for m in snapshot_data["messages"]
        if m.get("role") == "assistant" and (m.get("metadata") or {}).get("runId") == run
    ]
    if len(selected) != 1:
        raise ValueError("Expected one saved assistant for this task attempt")
    journal = [e for e in snapshot_data["runJournal"] if e.get("runId") == run]
    return {"revision": revision, "message": selected[0], "journal": journal}


def segment_calls(
    record: dict[str, Any],
    run: str,
    task_id: str,
    workspace_root: str,
    model: str,
    pid: int,
    expected: list[dict[str, Any]],
    interrupted: bool,
    approval_pending: bool = False,
) -> tuple[list[tuple[int, dict[str, Any]]], set[str]]:
    message, journal = record["message"], record["journal"]
    metadata = message["metadata"]
    if (
        message.get("role") != "assistant"
        or metadata.get("runId") != run
        or metadata.get("model") != model
        or metadata.get("provider") != "local-llamacpp"
    ):
        raise ValueError("Task evidence belongs to a different model or run")
    bounded_string(message["id"], "task assistant", 256)
    seq = integer(metadata.get("lastSeq"), "saved task sequence")
    generation = (
        workspace_root
        if len(workspace_root.encode("utf-16-le")) <= 512
        else "sha256:" + hashlib.sha256(workspace_root.encode()).hexdigest()
    )
    admissions = [e for e in journal if e.get("type") == "run.admitted"]
    if (
        len(admissions) != 1
        or admissions[0].get("idempotencyKey") != f"task:{task_id}:{run}"
        or admissions[0].get("workspaceGeneration") != generation
        or admissions[0].get("userMessageId") != "user-" + run
        or any(e.get("runId") != run for e in journal)
        or len({e["id"] for e in journal}) != len(journal)
        or not any(
            e.get("type") in {"run.checkpoint", "run.finished"} and e.get("lastSeq") == seq
            for e in journal
        )
        or (interrupted and any(e.get("type") == "run.finished" for e in journal))
        or (
            not interrupted
            and not any(
                e.get("type") == "run.finished"
                and e.get("lastSeq") == seq
                and e.get("aborted") is False
                for e in journal
            )
        )
    ):
        raise ValueError("Task admission and saved journal do not match the selected segment")
    receipts = metadata["inferenceReceipts"]
    if not receipts or any(
        r.get("source") != "runtime-provider-usage"
        or r.get("runtimePid") != pid
        or r.get("modelId") != model
        or r.get("providerId") != "local-llamacpp"
        or r.get("status") != "completed"
        for r in receipts
    ):
        raise ValueError("Task does not have completed inference from the installed local runtime")
    ids = {bounded_string(r["requestId"], "provider request", 256) for r in receipts}
    if len(ids) != len(receipts):
        raise ValueError("Task repeated an inference receipt")
    calls = []
    decisions = []
    for index, part in enumerate(message["parts"]):
        tag = part["type"]
        if tag.startswith("tool-") or tag == "dynamic-tool":
            tool = part["toolName"] if tag == "dynamic-tool" else tag[5:]
            if tool in (COMMAND, TEST_TOOL):
                calls.append((index, part))
            elif tool not in {"workspace_read", "declare_complete"}:
                raise ValueError("Unexpected additional task effect")
        if tag == "data-zoc-permission":
            data = part["data"]
            if (
                data.get("toolName") not in (COMMAND, TEST_TOOL)
                or data.get("type") != "permission-request"
                or data.get("runId") != run
                or data.get("messageId") != message["id"]
            ):
                raise ValueError("Task permission belongs to a different call or run")
            integer(data.get("seq"), "approval sequence", 1, seq)
            decisions.append(data)
    if [call["input"] for _, call in calls] != expected or len(decisions) != len(expected):
        raise ValueError("Expected distinct commands with fresh, call-scoped permissions")
    for index, ((_, call), approval) in enumerate(zip(calls, decisions, strict=True)):
        tool = COMMAND if interrupted or index == 0 else TEST_TOOL
        if (
            approval["toolName"] != tool
            or (call.get("toolName") if call["type"] == "dynamic-tool" else call["type"][5:])
            != tool
        ):
            raise ValueError("Permission and tool do not match the expected operation")
        args_json = json.dumps(call["input"]["args"], ensure_ascii=False, separators=(",", ":"))
        if "Arguments (JSON array): " + args_json not in approval["prompt"].splitlines():
            raise ValueError("Task permission asked for different command arguments")
        pending = interrupted and index == 1
        undecided = pending and approval_pending
        if approval.get("decision") != (None if undecided else "approve") or approval.get(
            "decidedScope"
        ) != (None if undecided else "call"):
            raise ValueError("Task effect does not match the observed approval decision")
        if pending:
            if call.get("state") != "input-available" or call.get("output") is not None:
                raise ValueError("Second pre-crash command must have no terminal receipt")
        else:
            output = {
                "ok": True,
                "exitCode": 0,
                "stdout": EFFECT_STDOUT
                if interrupted
                else (
                    "continued effect completed 12\n"
                    if index == 0
                    else "verified continued counter\n"
                ),
                "stderr": "",
                "timedOut": False,
            }
            if (
                call.get("state") != "output-available"
                or call.get("preliminary") is True
                or json_digest(call.get("output")) != json_digest(output)
            ):
                raise ValueError("A task command lacks its actual successful output")
    permissions = [bounded_string(a["requestId"], "permission id", 256) for a in decisions]
    tool_ids = [bounded_string(c["toolCallId"], "call id", 256) for _, c in calls]
    if len(set(permissions)) != len(permissions) or len(set(tool_ids)) != len(tool_ids):
        raise ValueError("Task reused a command or permission identity")
    return calls, ids | set(permissions) | set(tool_ids)


def validate_continuation(value: Any, report: dict[str, Any], files: dict[str, Any]) -> None:
    fields(
        value,
        {
            "sessionId",
            "taskId",
            "workspaceRoot",
            "runtimeAfter",
            "residentBefore",
            "residentAfter",
            "continuedAtNs",
            "injection",
            "nativeCommand",
            "before",
            "recovered",
            "after",
            "completed",
            "original",
            "awaitingApproval",
            "restoredOriginal",
            "finalOriginal",
            "continued",
            "mounted",
            "continuedApprovalCalls",
            "checkouts",
            "mainBefore",
            "canonicalParts",
        },
        "installed task continuation",
    )
    session, task_id = flat_id(value["sessionId"]), flat_id(value["taskId"])
    main = Path(value["workspaceRoot"])
    if not main.is_absolute() or ".." in main.parts:
        raise ValueError("Invalid continuation workspace")
    rows = [value[key] for key in ("before", "recovered", "after")]
    if any(
        row.get("id") != task_id or row.get("sessionId") != session or row.get("access") != "write"
        for row in rows
    ):
        raise ValueError("Task scope changed during recovery")
    if (
        [len(row["attempts"]) for row in rows] != [1, 1, 2]
        or rows[0]["status"] != "running"
        or rows[1]["status"] != "interrupted"
        or rows[2]["status"] != "needs-review"
        or not rows[0]["revision"] < rows[1]["revision"] < rows[2]["revision"]
    ):
        raise ValueError("Expected one interrupted task and one explicitly continued segment")
    first, recovered, final = [row["attempts"][0] for row in rows]
    last = rows[2]["attempts"][1]
    owner, fresh = flat_id(first["runId"]), flat_id(last["runId"])
    if (
        owner == fresh
        or recovered != final
        or recovered["runId"] != owner
        or first["state"] != "running"
        or recovered["state"] != "interrupted"
        or last["state"] != "completed"
        or last["phase"] != "continue"
        or last["predecessorRunId"] != owner
        or any(
            a["preparation"] != "ready"
            or a["parentRunId"] != task_id
            or a["workspaceOwnerRunId"] != owner
            for a in (first, recovered, last)
        )
        or first["phase"] != "execute"
        or recovered["phase"] != "execute"
        or last["reservation"]["iterations"] != 0
        or last["usage"]["iterations"] != 0
    ):
        raise ValueError(
            "Task continuation lost its retained owner, predecessor or execution budget"
        )
    workspace = first["workspace"]
    if (
        workspace != last["workspace"]
        or workspace != recovered["workspace"]
        or workspace["ownerRunId"] != owner
        or workspace["root"] != str(main / ".zoc/worktrees" / owner)
        or workspace["commonGitDir"] != str(main / ".git")
        or workspace["branch"] != "zoc/run/" + owner
        or not re.fullmatch(r"[0-9a-f]{40}(?:[0-9a-f]{24})?", workspace["headCommit"])
    ):
        raise ValueError("Task worktree identity changed across the installed restart")
    for key in ("device", "inode"):
        if not isinstance(workspace[key], str) or not re.fullmatch(
            r"(?:0|[1-9][0-9]{0,29})", workspace[key]
        ):
            raise ValueError("Task filesystem identity is invalid")
    checkouts = fields(
        value["checkouts"],
        {"awaitingApproval", "before", "afterDisconnect", "recovered", "approval", "after"},
        "physical worktree snapshots",
    )
    for key, checkout in checkouts.items():
        if (
            any(checkout.get(k) != workspace[k] for k in ("root", "device", "inode", "headCommit"))
            or checkout.get("branch") != "refs/heads/" + workspace["branch"]
            or checkout.get("file")
            != snapshot({"awaitingApproval": "1\n", "after": "12\n"}.get(key, "2\n"))
        ):
            raise ValueError(
                "Task worktree was replaced or a command ran outside its approved boundary"
            )
    if value["mainBefore"] != files or files[EFFECT_PATH] != snapshot("0\n"):
        raise ValueError("Continuation changed main workspace fixture files")
    fault = value["injection"]
    if fault["method"] != "pidfd" or fault["signal"] != "SIGKILL":
        raise ValueError("Missing owned runtime interruption")
    sent = timestamp(fault["sentAtNs"], "task interruption")
    signal_returned = timestamp(fault["completedAtNs"], "returned task signal", sent)
    prior_proc, new_proc = fault["runtimeProcess"], value["runtimeAfter"]
    binary = next(
        i["sha256"]
        for i in report["release"]["executables"]
        if i["name"] == "zoc-studio-agent-runtime"
    )
    for proc in (prior_proc, new_proc):
        integer(proc["pid"], "runtime PID")
        integer(proc["startTicks"], "runtime start ticks")
        if (
            proc["sha256"] != binary
            or not Path(proc["path"]).is_absolute()
            or Path(proc["path"]).name != "zoc-studio-agent-runtime"
        ):
            raise ValueError("Continuation runtime differs from installed provenance")
    command = fields(
        value["nativeCommand"],
        {"process", "aliveAtNs", "exitedAtNs", "method"},
        "in-flight native command",
    )
    child = fields(
        command["process"],
        {"pid", "startTicks", "path", "sha256", "cwd", "argvSha256"},
        "native command",
    )
    alive = timestamp(command["aliveAtNs"], "observed live command")
    exited = timestamp(command["exitedAtNs"], "observed stopped command")
    python = report["fixture"]["tools"]["python"]
    expected = commands(python["path"])
    if (
        command["method"] != "pidfd"
        or child["path"] != python["path"]
        or child["sha256"] != python["sha256"]
        or child["cwd"] != workspace["root"]
        or child["argvSha256"] != hashlib.sha256(command_argv(expected[1])).hexdigest()
        or integer(child["pid"], "command PID") in {prior_proc["pid"], new_proc["pid"]}
        or integer(child["startTicks"], "command start ticks") < prior_proc["startTicks"]
        or not sent - 2_000_000_000 <= alive <= sent <= signal_returned <= exited
        or exited - sent > 2_000_000_000
    ):
        raise ValueError("Exact approved command was not observed stopping after the runtime crash")
    if (prior_proc["pid"], prior_proc["startTicks"]) == (new_proc["pid"], new_proc["startTicks"]):
        raise ValueError("Coding task did not survive process restart")
    model = report["residentModel"]["loaded_model_id"]
    original, restored, current = value["original"], value["restoredOriginal"], value["continued"]
    pending = value["awaitingApproval"]
    pending_calls, pending_ids = segment_calls(
        pending, owner, task_id, str(main), model, prior_proc["pid"], expected[:2], True, True
    )
    before_calls, before_ids = segment_calls(
        original, owner, task_id, str(main), model, prior_proc["pid"], expected[:2], True
    )
    old_calls, old_ids = segment_calls(
        restored, owner, task_id, str(main), model, prior_proc["pid"], expected[:2], True
    )
    new_calls, new_ids = segment_calls(
        current, fresh, task_id, str(main), model, new_proc["pid"], expected[2:], False
    )
    qualified_admission(original, value["residentBefore"], model)
    qualified_admission(pending, value["residentBefore"], model)
    qualified_admission(current, value["residentAfter"], model)
    for recorded in (pending, original, restored):
        identities = [
            (part["data"]["requestId"], part["data"]["prompt"])
            for part in recorded["message"]["parts"]
            if part["type"] == "data-zoc-permission"
        ]
        if recorded is pending:
            inspected_approvals = identities
        elif identities != inspected_approvals:
            raise ValueError("Stored approval does not belong to the inspected request")
    if (
        before_ids != old_ids
        or not pending_ids.issubset(before_ids)
        or pending_calls != before_calls
        or pending["message"]["id"] != original["message"]["id"]
        or pending["message"]["metadata"]["lastSeq"] >= original["message"]["metadata"]["lastSeq"]
        or pending["revision"] >= original["revision"]
        or before_calls != old_calls
        or restored["message"]["id"] != original["message"]["id"]
        or restored["message"]["metadata"]["lastSeq"] < original["message"]["metadata"]["lastSeq"]
        or not {json_digest(entry) for entry in original["journal"]}.issubset(
            {json_digest(entry) for entry in restored["journal"]}
        )
    ):
        raise ValueError("Restart lost the last observed command or durable event")
    for key in ("message", "journal"):
        if json_digest(value["finalOriginal"][key]) != json_digest(restored[key]):
            raise ValueError("Continuation replaced its predecessor's saved checkpoint")
    continued_at = timestamp(
        value["continuedAtNs"],
        "explicit task continuation",
        exited,
    )
    for record, lower_bound in [(original, 1), (current, continued_at)]:
        for receipt in record["message"]["metadata"]["inferenceReceipts"]:
            started = timestamp(receipt.get("requestStartedNs"), "provider start", lower_bound)
            first_output = timestamp(receipt.get("firstOutputNs"), "provider output", started)
            ended = timestamp(receipt.get("completedNs"), "provider completion", first_output)
            if record is original and ended > sent:
                raise ValueError("Predecessor inference finished after its runtime was stopped")
    if (
        old_ids & new_ids
        or current["message"]["id"] == original["message"]["id"]
        or value["continuedApprovalCalls"] != [c["toolCallId"] for _, c in new_calls]
    ):
        raise ValueError("Continued effect reused an old receipt or lacks its mounted approval")
    completed = value["completed"]
    if (
        completed.get("status") != "completed"
        or completed.get("id") != task_id
        or completed.get("sessionId") != session
        or integer(completed.get("revision"), "accepted task revision") <= rows[2]["revision"]
        or completed.get("attempts") != rows[2]["attempts"]
    ):
        raise ValueError("Mounted task acceptance was not published with the reviewed attempts")
    tests = [r for r in last["verificationReceipts"] if r["toolName"] == TEST_TOOL]
    verify = expected[3]
    raw_invocation = json.dumps(
        [TEST_TOOL, verify["command"], verify["args"], None],
        ensure_ascii=False,
        separators=(",", ":"),
    )
    invocation_hash = "sha256:" + hashlib.sha256(raw_invocation.encode()).hexdigest()
    if (
        last["verification"] != "passed"
        or len(tests) != 1
        or tests[0]["toolCallId"] != new_calls[1][1]["toolCallId"]
        or tests[0].get("invocationHash") != invocation_hash
        or tests[0].get("command") != " ".join([verify["command"], *verify["args"]])[:2000]
        or tests[0]["passed"] is not True
        or type(tests[0]["exitCode"]) is not int
        or tests[0]["exitCode"] != 0
        or last["resultEvidence"]["declaredComplete"] is not True
    ):
        raise ValueError("Task board lost the fresh final verification result")
    cp = last["checkpoint"]
    ui = value["mounted"]
    if (
        ui.get("id") != task_id
        or ui.get("state") != "interrupted"
        or ui.get("runs") != [owner]
        or ui.get("hash") != cp["partsHash"]
        or ui.get("enabledBeforeAcknowledgement") is not False
        or ui.get("enabledAfterAcknowledgement") is not True
        or ui.get("uncertain") != [old_calls[1][1]["toolCallId"]]
        or cp["runId"] != owner
        or cp["assistantMessageId"] != original["message"]["id"]
        or cp["lastSeq"] != restored["message"]["metadata"]["lastSeq"]
        or not integer(original["revision"], "pre-crash revision", 0)
        <= integer(restored["revision"], "restored revision", 0)
        <= cp["transcriptRevision"]
        < current["revision"]
        or not re.fullmatch(r"sha256:[0-9a-f]{64}", cp["partsHash"])
        or len(cp["effects"]) != 2
        or cp["uncertainEffects"] != cp["effects"][1:]
    ):
        raise ValueError(
            "Continue coding was not bound to the selected and acknowledged checkpoint"
        )
    serial = value["canonicalParts"]
    if (
        not isinstance(serial, list)
        or not all(isinstance(item, str) for item in serial)
        or json_digest([json.loads(item) for item in serial])
        != json_digest(restored["message"]["parts"])
        or cp["partsHash"]
        != "sha256:" + hashlib.sha256(("[" + ",".join(serial) + "]").encode()).hexdigest()
    ):
        raise ValueError("Checkpoint hash does not match the original structured message")
    for idx, ((position, call), effect) in enumerate(zip(old_calls, cp["effects"], strict=True)):
        if (
            effect["toolName"] != COMMAND
            or effect["toolCallId"] != call["toolCallId"]
            or effect["partIndex"] != position
            or effect["inputHash"]
            != "sha256:"
            + hashlib.sha256(
                json.dumps(
                    call["input"], ensure_ascii=False, sort_keys=True, separators=(",", ":")
                ).encode()
            ).hexdigest()
            or effect["state"] != ("uncertain" if idx else "completed")
            or effect["receiptHash"]
            != (None if idx else "sha256:" + hashlib.sha256(serial[position].encode()).hexdigest())
        ):
            raise ValueError("Continuation lost a completed or uncertain command receipt")
