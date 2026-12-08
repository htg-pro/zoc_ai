"""Socket-free contract checks for the installed continuation candidate."""

from __future__ import annotations

import copy
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import installed_task_continuation as continuation
from installed_faults import snapshot
from test_installed_model_faults import process


def contract_input(report: dict[str, Any], files: dict[str, Any]) -> dict[str, Any]:
    main, task, session, owner, fresh = "/private/workspace", "task", "session", "first", "next"
    expected = continuation.commands(report["fixture"]["tools"]["python"]["path"])
    model = report["residentModel"]["loaded_model_id"]
    processes = [
        {
            "pid": pid,
            "startTicks": pid * 10,
            "path": "/usr/bin/zoc-studio-agent-runtime",
            "sha256": next(
                e["sha256"]
                for e in report["release"]["executables"]
                if e["name"] == "zoc-studio-agent-runtime"
            ),
        }
        for pid in (5, 6)
    ]
    records = []
    for order, (run, inputs, proc) in enumerate(
        zip((owner, fresh), (expected[:2], expected[2:]), processes, strict=True)
    ):
        parts = []
        for idx, args in enumerate(inputs):
            pending = order == 0 and idx == 1
            tool = continuation.TEST_TOOL if order == 1 and idx == 1 else continuation.COMMAND
            call: dict[str, Any] = {
                "type": "tool-" + tool,
                "state": "input-available" if pending else "output-available",
                "input": args,
                "toolCallId": f"{run}-call-{idx}",
            }
            if not pending:
                call["output"] = {
                    "ok": True,
                    "exitCode": 0,
                    "timedOut": False,
                    "stderr": "",
                    "stdout": (
                        "runtime effect completed 1\n"
                        if order == 0
                        else (
                            "continued effect completed 12\n"
                            if idx == 0
                            else "verified continued counter\n"
                        )
                    ),
                }
            parts.extend(
                [
                    call,
                    {
                        "type": "data-zoc-permission",
                        "data": {
                            "requestId": f"{run}-approval-{idx}",
                            "toolName": tool,
                            "type": "permission-request",
                            "prompt": "Arguments (JSON array): "
                            + json.dumps(args["args"], separators=(",", ":")),
                            "decision": "approve",
                            "decidedScope": "call",
                            "seq": 3 + idx,
                            "runId": run,
                            "messageId": "assistant-" + run,
                        },
                    },
                ]
            )
        records.append(
            {
                "revision": 4 if order == 0 else 18,
                "journal": [
                    {
                        "id": run + "admit",
                        "type": "run.admitted",
                        "runId": run,
                        "idempotencyKey": f"task:{task}:{run}",
                        "userMessageId": "user-" + run,
                        "workspaceGeneration": main,
                        "qualifiedLocalModel": {
                            "modelId": model,
                            "provider": "local-llamacpp",
                            "baseUrl": f"http://127.0.0.1:{2222 + order}/v1",
                        },
                    },
                    {
                        "id": run + "seq",
                        "type": "run.checkpoint" if order == 0 else "run.finished",
                        "aborted": False,
                        "runId": run,
                        "lastSeq": 9,
                    },
                ],
                "message": {
                    "id": "assistant-" + run,
                    "role": "assistant",
                    "metadata": {
                        "provider": "local-llamacpp",
                        "model": model,
                        "runId": run,
                        "lastSeq": 9,
                        "inferenceReceipts": [
                            {
                                "source": "runtime-provider-usage",
                                "runtimePid": proc["pid"],
                                "modelId": model,
                                "providerId": "local-llamacpp",
                                "status": "completed",
                                "requestId": run + "request",
                                "requestStartedNs": "600" if order else "100",
                                "firstOutputNs": "650" if order else "150",
                                "completedNs": "750" if order else "170",
                            }
                        ],
                    },
                    "parts": parts,
                },
            }
        )
    awaiting = copy.deepcopy(records[0])
    awaiting["revision"] -= 1
    awaiting["message"]["metadata"]["lastSeq"] -= 1
    awaiting["journal"][-1]["lastSeq"] -= 1
    awaiting["message"]["parts"][-1]["data"].update(decision=None, decidedScope=None)
    initial = records[0]["message"]["parts"]
    serial = [
        json.dumps(p, ensure_ascii=False, sort_keys=True, separators=(",", ":")) for p in initial
    ]
    effects = [
        {
            "toolName": continuation.COMMAND,
            "toolCallId": initial[i]["toolCallId"],
            "partIndex": i,
            "inputHash": "sha256:"
            + hashlib.sha256(
                json.dumps(
                    initial[i]["input"], ensure_ascii=False, sort_keys=True, separators=(",", ":")
                ).encode()
            ).hexdigest(),
            "state": "completed" if i == 0 else "uncertain",
            "receiptHash": "sha256:" + hashlib.sha256(serial[i].encode()).hexdigest()
            if i == 0
            else None,
        }
        for i in (0, 2)
    ]
    cp = {
        "runId": owner,
        "assistantMessageId": "assistant-" + owner,
        "lastSeq": 9,
        "transcriptRevision": 4,
        "partsHash": "sha256:"
        + hashlib.sha256(("[" + ",".join(serial) + "]").encode()).hexdigest(),
        "effects": effects,
        "uncertainEffects": effects[1:],
    }
    workspace = {
        "root": main + "/.zoc/worktrees/" + owner,
        "branch": "zoc/run/" + owner,
        "base": "b" * 40,
        "device": "12",
        "inode": "99",
        "headCommit": "b" * 40,
        "commonGitDir": main + "/.git",
        "ownerRunId": owner,
    }
    first = {
        "runId": owner,
        "state": "running",
        "phase": "execute",
        "workspaceOwnerRunId": owner,
        "workspace": workspace,
        "parentRunId": task,
        "preparation": "ready",
    }
    recovered = {**first, "state": "interrupted"}
    last = {
        **first,
        "phase": "continue",
        "runId": fresh,
        "checkpoint": cp,
        "predecessorRunId": owner,
        "state": "completed",
        "reservation": {"iterations": 0},
        "usage": {"iterations": 0},
        "verification": "passed",
        "verificationReceipts": [
            {
                "toolName": continuation.TEST_TOOL,
                "command": " ".join([expected[3]["command"], *expected[3]["args"]]),
                "invocationHash": "sha256:"
                + hashlib.sha256(
                    json.dumps(
                        [continuation.TEST_TOOL, expected[3]["command"], expected[3]["args"], None],
                        ensure_ascii=False,
                        separators=(",", ":"),
                    ).encode()
                ).hexdigest(),
                "toolCallId": fresh + "-call-1",
                "exitCode": 0,
                "passed": True,
            }
        ],
        "resultEvidence": {"declaredComplete": True},
    }
    base = {"id": task, "sessionId": session, "access": "write"}
    disk = {k: workspace[k] for k in ("root", "headCommit", "device", "inode")}
    disk["branch"] = "refs/heads/" + workspace["branch"]
    return copy.deepcopy(
        {
            "sessionId": session,
            "taskId": task,
            "workspaceRoot": main,
            "mainBefore": files,
            "runtimeAfter": processes[1],
            "residentBefore": [
                {
                    "model_id": model,
                    "base_url": "http://127.0.0.1:2222",
                    "running": True,
                    "state": "ready",
                    "inference_verified": True,
                }
            ],
            "residentAfter": [
                {
                    "model_id": model,
                    "base_url": "http://127.0.0.1:2223",
                    "running": True,
                    "state": "ready",
                    "inference_verified": True,
                }
            ],
            "continuedAtNs": "590",
            "injection": {
                "method": "pidfd",
                "signal": "SIGKILL",
                "sentAtNs": "555",
                "completedAtNs": "558",
                "runtimeProcess": processes[0],
            },
            "before": {**base, "status": "running", "revision": 3, "attempts": [first]},
            "recovered": {**base, "status": "interrupted", "revision": 5, "attempts": [recovered]},
            "after": {
                **base,
                "status": "needs-review",
                "revision": 8,
                "attempts": [recovered, last],
            },
            "completed": {
                **base,
                "status": "completed",
                "revision": 9,
                "attempts": [recovered, last],
            },
            "original": records[0],
            "awaitingApproval": awaiting,
            "nativeCommand": {
                "process": {
                    **{
                        key: report["fixture"]["tools"]["python"][key] for key in ("path", "sha256")
                    },
                    "pid": 7,
                    "startTicks": 55,
                    "cwd": workspace["root"],
                    "argvSha256": hashlib.sha256(
                        continuation.command_argv(expected[1])
                    ).hexdigest(),
                },
                "method": "pidfd",
                "aliveAtNs": "553",
                "exitedAtNs": "567",
            },
            "restoredOriginal": copy.deepcopy(records[0]),
            "finalOriginal": copy.deepcopy(records[0]),
            "continued": records[1],
            "canonicalParts": serial,
            "mounted": {
                "id": task,
                "state": "interrupted",
                "hash": cp["partsHash"],
                "runs": [owner],
                "uncertain": [owner + "-call-1"],
                "enabledBeforeAcknowledgement": False,
                "enabledAfterAcknowledgement": True,
            },
            "continuedApprovalCalls": [fresh + "-call-0", fresh + "-call-1"],
            "checkouts": {
                stage: {
                    **disk,
                    "file": snapshot(
                        {"awaitingApproval": "1\n", "after": "12\n"}.get(stage, "2\n")
                    ),
                }
                for stage in (
                    "awaitingApproval",
                    "before",
                    "afterDisconnect",
                    "recovered",
                    "approval",
                    "after",
                )
            },
        }
    )


@pytest.mark.parametrize(
    "damage",
    [
        "omitted-acknowledgement",
        "earlier-approval",
        "wrong-worktree",
        "replayed-effect",
        "lost-command",
        "changed-checkpoint",
        "substituted-checkpoint",
        "old-test",
        "main-write",
        "unbound-admission",
        "replayed-runtime",
        "wrong-receipt-hash",
        "identity-reuse",
        "stale-endpoint",
        "ambiguous-resident",
        "unverified-resident",
        "failed-publication",
        "unpublished-revision",
        "wrong-test-invocation",
        "command-survived-disconnect",
        "process-exited-before-crash",
        "wrong-native-executable",
        "wrong-native-command",
        "missing-pre-approval-state",
        "no-partial-effect",
        "late-extra-effect",
    ],
)
def test_invalid_continuation_is_rejected(damage: str) -> None:
    report = {
        "fixture": {"tools": {"python": {"path": "/usr/bin/python3", "sha256": "c" * 64}}},
        "release": {"executables": [{"name": "zoc-studio-agent-runtime", "sha256": "b" * 64}]},
        "residentModel": {"loaded_model_id": "fixture"},
    }
    files = {"runtime-effect.txt": snapshot("0\n")}
    value = contract_input(report, copy.deepcopy(files))
    continuation.validate_continuation(value, report, files)
    attempt = value["after"]["attempts"][1]
    if damage == "omitted-acknowledgement":
        value["mounted"]["enabledBeforeAcknowledgement"] = True
    elif damage == "earlier-approval":
        value["continued"]["message"]["parts"][1]["data"]["requestId"] = "first-approval-0"
    elif damage == "wrong-worktree":
        value["checkouts"]["after"]["inode"] = "100"
    elif damage == "replayed-effect":
        value["checkouts"]["recovered"]["file"] = snapshot("3\n")
    elif damage == "lost-command":
        value["finalOriginal"]["message"]["parts"].pop(0)
    elif damage == "changed-checkpoint":
        attempt["checkpoint"]["uncertainEffects"] = []
    elif damage == "substituted-checkpoint":
        value["mounted"]["hash"] = attempt["checkpoint"]["partsHash"] = "sha256:" + "a" * 64
    elif damage == "old-test":
        attempt["verificationReceipts"][0]["toolCallId"] = "first-call-0"
    elif damage == "main-write":
        files["runtime-effect.txt"] = snapshot("11\n")
    elif damage == "unbound-admission":
        value["continued"]["journal"][0]["workspaceGeneration"] = "legacy"
    elif damage == "replayed-runtime":
        value["runtimeAfter"] = value["injection"]["runtimeProcess"]
    elif damage == "wrong-receipt-hash":
        attempt["checkpoint"]["effects"][0]["receiptHash"] = "sha256:" + "c" * 64
    elif damage == "stale-endpoint":
        value["continued"]["journal"][0]["qualifiedLocalModel"]["baseUrl"] = (
            "http://127.0.0.1:2222/v1"
        )
    elif damage == "ambiguous-resident":
        value["residentAfter"] *= 2
    elif damage == "unverified-resident":
        value["residentBefore"][0].pop("inference_verified")
    elif damage == "failed-publication":
        value["completed"]["status"] = "needs-review"
    elif damage == "unpublished-revision":
        value["completed"]["revision"] = value["after"]["revision"]
    elif damage == "wrong-test-invocation":
        attempt["verificationReceipts"][0]["invocationHash"] = "sha256:" + "d" * 64
    elif damage == "identity-reuse":
        attempt["runId"] = "first"
    elif damage == "command-survived-disconnect":
        value["nativeCommand"]["exitedAtNs"] = "2000000556"
    elif damage == "process-exited-before-crash":
        value["nativeCommand"]["exitedAtNs"] = "554"
    elif damage == "wrong-native-executable":
        value["nativeCommand"]["process"]["path"] = "/usr/bin/unrelated"
    elif damage == "wrong-native-command":
        value["nativeCommand"]["process"]["argvSha256"] = "a" * 64
    elif damage == "missing-pre-approval-state":
        value["awaitingApproval"] = value["original"]
    elif damage == "no-partial-effect":
        value["checkouts"]["before"]["file"] = snapshot("1\n")
    elif damage == "late-extra-effect":
        value["checkouts"]["afterDisconnect"]["file"] = snapshot("3\n")
    with pytest.raises(ValueError):
        continuation.validate_continuation(value, report, files)


def test_identifies_exact_owned_native_command(tmp_path: Path) -> None:
    proc = tmp_path / "proc"
    proc.mkdir()
    executable = tmp_path / "python3"
    executable.write_bytes(b"synthetic pinned command")
    tool = {"path": str(executable), "sha256": hashlib.sha256(executable.read_bytes()).hexdigest()}
    worktree = tmp_path / "worktree"
    worktree.mkdir()
    command = continuation.commands(tool["path"])[1]
    args = b"\0".join(os.fsencode(arg) for arg in [tool["path"], *command["args"], ""])
    process(proc, 10, 1, 100)
    for pid, parent, args_file in [(11, 10, args), (12, 1, args), (13, 10, b"other\0")]:
        process(proc, pid, parent, pid * 10)
        path = proc / str(pid)
        (path / "exe").symlink_to(executable)
        (path / "cwd").symlink_to(worktree)
        (path / "cmdline").write_bytes(args_file)

    assert continuation.identify_command({10: 100}, worktree, tool, proc) == {
        **tool,
        "pid": 11,
        "startTicks": 110,
        "cwd": str(worktree),
        "argvSha256": hashlib.sha256(args).hexdigest(),
    }
    with pytest.raises(ValueError, match="exactly one"):
        continuation.identify_command({10: 100}, tmp_path, tool, proc)
    (proc / "13/cmdline").write_bytes(args)
    with pytest.raises(ValueError, match="exactly one"):
        continuation.identify_command({10: 100}, worktree, tool, proc)


def test_retained_checkout_reads_real_directory_identity_and_regular_file(tmp_path: Path) -> None:
    path = tmp_path / ".zoc/worktrees/owner"
    path.mkdir(parents=True)
    (path / "runtime-effect.txt").write_text("1\n")
    registrations = (
        "worktree " + str(path) + "\0HEAD " + "a" * 40 + "\0branch refs/heads/zoc/run/owner\0\0"
    )
    observation = continuation.retained_checkout(tmp_path, "owner", registrations)
    assert observation["inode"] == str(path.stat().st_ino) and observation["file"] == snapshot(
        "1\n"
    )
    with pytest.raises(ValueError):
        continuation.retained_checkout(tmp_path, "owner", registrations + registrations)
    (path / "runtime-effect.txt").unlink()
    (path / "runtime-effect.txt").symlink_to(tmp_path / "outside")
    with pytest.raises(OSError):
        continuation.retained_checkout(tmp_path, "owner", registrations)
