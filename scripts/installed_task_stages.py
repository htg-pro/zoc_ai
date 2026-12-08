"""Verify installed staged coding against mounted, durable and native evidence."""

from __future__ import annotations

import hashlib
import json
from pathlib import Path
from typing import Any

from installed_faults import json_digest
from installed_task_continuation import flat_id, qualified_admission
from performance_evidence import fields, integer, validate_inference
from software_fixtures import spec_for, validate_test_input

PHASES = ("plan", "research", "execute", "verify")
READ_TOOLS = {"workspace_read", "workspace_list", "workspace_grep", "workspace_search_context"}
READ_ONLY = READ_TOOLS | {"declare_complete", "use_skill"}
WRITING = READ_ONLY | {"propose_plan", "workspace_apply_hunks", "workspace_run_tests"}


def tool_calls(parts: list[dict[str, Any]]) -> dict[str, list[dict[str, Any]]]:
    calls: dict[str, list[dict[str, Any]]] = {}
    ids: set[str] = set()
    for part in parts:
        tag = part["type"]
        if tag != "dynamic-tool" and not tag.startswith("tool-"):
            continue
        name = part["toolName"] if tag == "dynamic-tool" else tag[5:]
        call = part["toolCallId"]
        if not isinstance(call, str) or not call or call in ids:
            raise ValueError("Duplicate or missing staged tool call identity")
        ids.add(call)
        calls.setdefault(name, []).append(part)
    return calls


def completed_output(call: dict[str, Any]) -> dict[str, Any]:
    output = call.get("output")
    if (
        call.get("state") != "output-available"
        or call.get("preliminary") is True
        or not isinstance(output, dict)
        or output.get("ok") is not True
    ):
        raise ValueError("Staged tool lacks a successful settled receipt")
    return output


def verify_read(
    read: list[dict[str, Any]], evidence: list[dict[str, Any]], expected: dict[str, Any]
) -> None:
    for call in read:
        path = call.get("input", {}).get("path")
        if not isinstance(path, str) or path not in expected:
            continue
        output = completed_output(call)
        file = expected[path]
        digest = "sha256:" + file["sha256"]
        if output != {
            "ok": True,
            "path": path,
            "content": file["text"],
            "digest": digest,
            "truncated": False,
        }:
            continue
        if {
            "toolCallId": call["toolCallId"],
            "toolName": "workspace_read",
            "kind": "read",
            "target": path,
            "sourceHash": digest,
            "passed": True,
            "truncated": False,
        } in evidence:
            return
    raise ValueError("Researcher or reviewer lacks an exact fixture read and saved receipt")


def verify_tests(
    attempt: dict[str, Any],
    calls: dict[str, list[dict[str, Any]]],
    permissions: list[dict[str, Any]],
    value: dict[str, Any],
    tools: dict[str, Any],
) -> None:
    tests = calls.get("workspace_run_tests", [])
    if len(tests) != 1 or not calls.get("workspace_apply_hunks"):
        raise ValueError("Implementer lacks an applied edit and one protected test invocation")
    for edit in calls["workspace_apply_hunks"]:
        completed_output(edit)
    test = tests[0]
    invocation = test["input"]
    validate_test_input(invocation, tools, Path(value["protectedRoot"]))
    result = completed_output(test)
    if (
        type(result.get("exitCode")) is not int
        or result["exitCode"] != 0
        or result.get("timedOut") is not False
    ):
        raise ValueError("Protected workflow tests lack an actual passing exit receipt")
    approvals = [p for p in permissions if p.get("toolName") == "workspace_run_tests"]
    proof = attempt["verificationReceipts"]
    if (
        len(approvals) != 1
        or approvals[0].get("toolCallId") != test["toolCallId"]
        or approvals[0].get("decision") != "approve"
        or approvals[0].get("decidedScope") != "call"
        or attempt["verification"] != "passed"
        or len(proof) != 1
        or proof[0].get("toolCallId") != test["toolCallId"]
        or proof[0].get("toolName") != "workspace_run_tests"
        or proof[0].get("invocationHash")
        != "sha256:"
        + hashlib.sha256(
            json.dumps(
                ["workspace_run_tests", invocation["command"], invocation["args"], None],
                ensure_ascii=False,
                separators=(",", ":"),
            ).encode()
        ).hexdigest()
        or proof[0].get("passed") is not True
        or type(proof[0].get("exitCode")) is not int
        or proof[0]["exitCode"] != 0
    ):
        raise ValueError("Protected test, approval and durable verification evidence differ")


def validate(case: str, value: dict[str, Any], report: dict[str, Any]) -> None:
    try:
        validate_stages(case, value, value.get("stageEvidence"), report)
    except (KeyError, StopIteration, TypeError, AttributeError, IndexError) as error:
        raise ValueError("Malformed installed staged coding evidence") from error


def validate_stages(
    case: str, value: dict[str, Any], evidence: Any, report: dict[str, Any]
) -> None:
    observed = fields(
        evidence,
        {
            "task",
            "mounted",
            "segments",
            "checkout",
            "residentModels",
            "runtime",
            "submittedAtNs",
            "canonicalParts",
            "admitted",
        },
        "installed staged coding",
    )
    task = observed["task"]
    task_id, session = flat_id(task["id"]), flat_id(task["sessionId"])
    model = report["residentModel"]["loaded_model_id"]
    attempts = task["attempts"]
    if (
        task["status"] != "completed"
        or task["staged"] is not True
        or task["access"] != "write"
        or task["model"]["modelId"] != model
        or task["model"]["provider"] != "local-llamacpp"
        or [row["phase"] for row in attempts] != list(PHASES)
    ):
        raise ValueError("A completed staged writing task with four ordered roles is required")
    ids = [flat_id(row["runId"]) for row in attempts]
    if (
        len(set(ids)) != 4
        or ids[2] != value["executeRunId"]
        or observed["admitted"] != ids
        or set(observed["segments"]) != set(ids)
        or observed["mounted"]
        != {
            "id": task_id,
            "status": "completed",
            "attempts": [
                {"phase": phase, "runId": run} for phase, run in zip(PHASES, ids, strict=True)
            ],
        }
    ):
        raise ValueError("Mounted, saved and reviewed staged run identities differ")

    implementer, reviewer = attempts[2:]
    root = value["workspaceRoot"]
    worktree = implementer["workspace"]
    checkout = observed["checkout"]
    checkpoint = reviewer["checkpoint"]
    implementation = observed["segments"][ids[2]]["message"]
    if (
        implementer["workspaceOwnerRunId"] != ids[2]
        or reviewer["workspaceOwnerRunId"] != ids[2]
        or reviewer["predecessorRunId"] != ids[2]
        or worktree["ownerRunId"] != ids[2]
        or worktree != reviewer["workspace"]
        or any(row.get("workspace") is not None for row in attempts[:2])
        or worktree["root"] != str(Path(root) / ".zoc" / "worktrees" / ids[2])
        or any(checkout[key] != worktree[key] for key in ("root", "device", "inode", "headCommit"))
        or checkout["branch"] != "refs/heads/" + worktree["branch"]
        or checkout["files"] != value["finalFiles"]
        or checkpoint["runId"] != ids[2]
        or checkpoint["assistantMessageId"] != implementation["id"]
        or checkpoint["lastSeq"] != implementation["metadata"]["lastSeq"]
        or integer(checkpoint["transcriptRevision"], "review checkpoint revision")
        > integer(observed["segments"][ids[2]]["revision"], "observed transcript revision")
        or checkpoint["uncertainEffects"] != []
    ):
        raise ValueError(
            "Reviewer did not inspect the retained implementation and its saved checkpoint"
        )
    canonical = observed["canonicalParts"]
    if (
        not isinstance(canonical, list)
        or not all(isinstance(part, str) for part in canonical)
        or json_digest([json.loads(part) for part in canonical])
        != json_digest(implementation["parts"])
        or checkpoint["partsHash"]
        != "sha256:" + hashlib.sha256(("[" + ",".join(canonical) + "]").encode()).hexdigest()
    ):
        raise ValueError("Reviewer checkpoint does not match the saved implementer transcript")

    spec = spec_for(case)
    totals = dict.fromkeys(("steps", "inputTokens", "outputTokens", "iterations", "elapsedMs"), 0)
    requests: set[str] = set()
    clock: str | None = None
    prior_completion = 0
    for phase, run, attempt in zip(PHASES, ids, attempts, strict=True):
        record = observed["segments"][run]
        qualified_admission(record, observed["residentModels"], model)
        message = record["message"]
        metadata, parts, journal = message["metadata"], message["parts"], record["journal"]
        admission = [event for event in journal if event["type"] == "run.admitted"]
        finish = [event for event in journal if event["type"] == "run.finished"]
        lifecycle = [part["data"] for part in parts if part["type"] == "data-zoc-run"]
        seq = integer(metadata["lastSeq"], "staged transcript sequence")
        generation = (
            root
            if len(root.encode("utf-16-le")) <= 512
            else "sha256:" + hashlib.sha256(root.encode()).hexdigest()
        )
        if (
            len(admission) != 1
            or len(finish) != 1
            or len({event["id"] for event in journal}) != len(journal)
            or any(event["runId"] != run for event in journal)
            or message["id"] != "msg_" + run
            or message["role"] != "assistant"
            or metadata["runId"] != run
            or metadata["model"] != model
            or metadata["provider"] != "local-llamacpp"
            or metadata["conversationMode"] != ("agent" if phase == "execute" else "ask")
            or admission[0]["workspaceGeneration"] != generation
            or admission[0]["idempotencyKey"] != f"task:{task_id}:{run}"
            or admission[0]["userMessageId"] != "user-" + run
            or finish[0]["lastSeq"] != seq
            or finish[0]["aborted"] is not False
            or not lifecycle
            or lifecycle[-1]["state"] != "completed"
            or lifecycle[-1]["runId"] != run
            or lifecycle[-1]["messageId"] != message["id"]
            or attempt["parentRunId"] != task_id
            or attempt["state"] != "completed"
        ):
            raise ValueError("Staged transcript and durable run lifecycle do not match")
        receipts = metadata["inferenceReceipts"]
        if len(receipts) < (1 if phase == "plan" else 2):
            raise ValueError("Each staged role requires measured installed local inference")
        for receipt in receipts:
            _, start, _, end = validate_inference(
                {
                    "runId": run,
                    "sessionId": session,
                    "submittedAtNs": observed["submittedAtNs"],
                    "receipt": receipt,
                    "runtimeProcess": observed["runtime"],
                },
                report,
                allow_tool_output=True,
            )
            if (
                start < prior_completion
                or receipt["requestId"] in requests
                or clock not in (None, receipt["clockId"])
            ):
                raise ValueError("Staged inference overlapped, changed clocks or reused a request")
            prior_completion = end
            requests.add(receipt["requestId"])
            clock = receipt["clockId"]
        usage = attempt["usage"]
        for key in totals:
            totals[key] += integer(usage[key], "staged usage", 0)
        if (
            usage["tokensKnown"] is not True
            or usage["steps"] != len(receipts)
            or usage["iterations"] != (1 if phase == "execute" else 0)
            or any(usage[key] != metadata[key] for key in ("inputTokens", "outputTokens"))
            or usage["outputTokens"] != sum(r["outputTokens"] for r in receipts)
        ):
            raise ValueError("Staged inference receipts and durable usage differ")
        calls = tool_calls(parts)
        permissions = [part["data"] for part in parts if part["type"] == "data-zoc-permission"]
        if phase == "execute":
            if set(calls) - WRITING:
                raise ValueError("Software fixture used an unapproved tool")
            verify_tests(attempt, calls, permissions, value, report["fixture"]["tools"])
            continue
        result = attempt["resultEvidence"]
        declared = calls.get("declare_complete", [])
        if (
            set(calls) - READ_ONLY
            or permissions
            or len(declared) != 1
            or declared[0]["input"]["summary"] != attempt["summary"]
            or result["declaredComplete"] is not True
        ):
            raise ValueError("Read-only role has a forbidden effect or lacks its saved declaration")
        completed_output(declared[0])
        if phase != "plan":
            files = value["baselineFiles" if phase == "research" else "finalFiles"]
            verify_read(
                calls.get("workspace_read", []),
                result["receipts"],
                {path: files[path] for path in spec["modified"]},
            )
    if task["usage"] != {**totals, "tokensKnown": True}:
        raise ValueError("Task totals do not aggregate all four staged roles")
