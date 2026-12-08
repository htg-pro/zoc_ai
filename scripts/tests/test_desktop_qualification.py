"""Socket-free fixture/report/transport contracts; these do not qualify a desktop."""

from __future__ import annotations

import base64
import errno
import hashlib
import json
import sys
import time
from pathlib import Path
from typing import Any, ClassVar
from unittest.mock import Mock

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ci_evidence
import desktop_qualification as qualification
import desktop_webdriver as webdriver
import installed_faults as faults
import installed_task_stages as stages
import performance_evidence as performance
import software_fixtures as software
from test_installed_model_faults import contract_input as model_crash_contract_input
from test_installed_runtime_faults import runtime_contract_input
from test_installed_task_budget import contract_input as budget_contract_input
from test_installed_task_continuation import contract_input as continuation_contract_input

PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jFv0AAAAASUVORK5CYII="
)


def h(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def fixture(tmp_path: Path) -> dict[str, Any]:
    model = tmp_path / "fixture.gguf"
    model.write_bytes(b"GGUF" + b"\x00" * 60)
    tools = {}
    for name in qualification.TOOLS:
        path = tmp_path / name
        path.write_bytes(b"fixture tool " + name.encode())
        path.chmod(0o700)
        tools[name] = {
            "path": str(path),
            "version": "1.2.3-fixture",
            "sha256": h(path.read_bytes()),
        }
    return {
        "schemaVersion": 1,
        "fixtureId": "contract-only",
        "model": {
            "path": str(model),
            "sha256": h(model.read_bytes()),
            "label": "Synthetic contract model",
        },
        "expectedBackend": "vulkan",
        "expectedCpuModel": "Contract CPU",
        "performanceHardwareSha256": "c" * 64,
        "tools": tools,
        "budgets": {
            "startupSeconds": 30,
            "caseSeconds": 60,
            "totalSeconds": 180,
            "answerSeconds": 30,
            "completionSeconds": 60,
            "cancelSeconds": 10,
            "uiRoundtripMs": 1000,
            "peakRssMiB": 1024,
            "ttftMs": 1000,
            "minTokensPerSecond": 10,
            "peakVramMiB": 1024,
            "memorySampleIntervalMs": 500,
        },
        "research": {
            "url": "https://example.com/static",
            "expectedQuote": "Expected source quote.",
            "consent": True,
        },
    }


def release(tmp_path: Path, backend: str = "vulkan") -> tuple[dict[str, Any], Path, Path]:
    binaries = tmp_path / "bin"
    binaries.mkdir()
    records = []
    for name in (
        "zoc-studio",
        "zoc-studio-agent",
        "zoc-studio-agent-runtime",
        "zoc-studio-hotpath",
        "llama-server",
    ):
        path = binaries / name
        path.write_bytes(b"fixture executable " + name.encode())
        path.chmod(0o700)
        records.append({"name": name, "bytes": path.stat().st_size, "sha256": h(path.read_bytes())})
    manifest = {
        "source": {"version": "1.2.3", "tag": "v1.2.3", "commit": "a" * 40, "dirty": False},
        "platform": {"target": "x86_64-unknown-linux-gnu"},
        "engine": {"commit": "b" * 40, "backend": backend},
        "qualification": {"updatesEnabled": False},
        "executables": records,
    }
    path = tmp_path / "PROVENANCE.json"
    path.write_text(json.dumps(manifest))
    return manifest, path, binaries


def complete_contract_report(tmp_path: Path, backend: str = "vulkan") -> dict[str, Any]:
    """Synthetic *validator input*, never saved or described as an app qualification."""
    value = fixture(tmp_path)
    manifest, manifest_path, _ = release(tmp_path, "off" if backend == "cpu" else backend)
    report = qualification.pending_report("Contract fixture only", manifest["engine"]["backend"])
    report.update(
        {
            "executed": True,
            "parentMountNamespace": 301,
            "release": {
                "manifestSha256": h(manifest_path.read_bytes()),
                "source": manifest["source"],
                "engine": manifest["engine"],
                "executables": manifest["executables"],
            },
            "fixture": {
                "id": value["fixtureId"],
                "sha256": "c" * 64,
                "model": value["model"],
                "tools": value["tools"],
                "budgets": value["budgets"],
                "expectedCpuModel": "Contract CPU",
                "performanceHardwareSha256": "c" * 64,
                "expectedBackend": backend,
                "research": value["research"],
            },
            "hardware": {
                "cpuModel": "Contract CPU",
                "architecture": "x86_64",
                "cpuCount": 4,
                "memoryBytes": 8 * 1024**3,
                "os": "Contract Linux",
                "gpus": [
                    {"card": "card0", "vendor": "0x1002", "device": "0x1234", "driver": "amdgpu"}
                ],
            },
            "researchExecutionConsent": True,
            "metrics": {
                "answerMs": 20,
                "completionMs": 30,
                "uiRoundtripMs": 5,
                "cancelMs": 10,
                "sampledPeakRssMiB": 20,
            },
            "prerequisites": [
                {"id": name, "status": "passed"}
                for name in (
                    "installed-provenance",
                    "model-tools-hardware",
                    "offline-network-namespace",
                    "offline-mount-namespace",
                    "installed-ui-startup",
                    "software-protected-bundle",
                    "runtime-pidfd",
                )
            ],
        }
    )
    report["fixture"]["performanceHardwareSha256"] = performance.hardware_digest(report["hardware"])
    layers = 0 if backend == "cpu" else 12
    report["residentModel"] = {"loaded_model_id": "local:contract", "n_gpu_layers": layers}
    engine = {"pid": 222, "startTicks": 123, "path": "/usr/bin/llama-server"}
    runtime = {
        "pid": 333,
        "startTicks": 124,
        "path": "/usr/bin/zoc-studio-agent-runtime",
        "sha256": next(
            item["sha256"]
            for item in manifest["executables"]
            if item["name"] == "zoc-studio-agent-runtime"
        ),
    }
    telemetry = {
        "schemaVersion": 1,
        "suite": performance.SUITE,
        "identity": performance.expected_identity(report, engine),
        "scope": performance.memory_scope(report),
        "intervalMs": 500,
        "errors": [],
        "roots": [{"pid": 222, "startTicks": 123}],
        "inference": {
            "runId": "run_contract",
            "sessionId": "session_contract",
            "submittedAtNs": "1000500000",
            "runtimeProcess": runtime,
            "receipt": {
                "source": "runtime-provider-usage",
                "requestId": "request_contract",
                "providerId": "local-llamacpp",
                "modelId": "local:contract",
                "runtimePid": 333,
                "clock": "linux-clock-monotonic-ns",
                "clockId": "contract-lifetime",
                "requestStartedNs": "1001000000",
                "firstOutputNs": "1010000000",
                "completedNs": "1040000000",
                "firstOutputKind": "text",
                "outputTokens": 3,
                "status": "completed",
                "usageComplete": True,
                "providerResponseId": "response_contract",
                "finishReason": "stop",
                "error": None,
                "nativeTimings": {
                    "source": "llama-server-timings",
                    "promptTokens": 10,
                    "promptMs": 5,
                    "predictedTokens": 3,
                    "predictedMs": 30,
                },
                "nativeTimingsUnavailableReason": None,
            },
        },
        "samples": [
            {
                "atNs": at,
                "finishedNs": at + 10,
                "processes": [
                    {"pid": 222, "parentPid": 1, "startTicks": 123, "rssKiB": 10 * 1024},
                    {"pid": 333, "parentPid": 222, "startTicks": 124, "rssKiB": 10 * 1024},
                ],
                "gpus": []
                if backend == "cpu"
                else [
                    {
                        **report["hardware"]["gpus"][0],
                        "devicePath": "/sys/devices/0000:01:00.0",
                        "totalBytes": 1024**3,
                        "usedBytes": 20 * 1024**2,
                    }
                ],
            }
            for at in (1_000_000_000, 1_050_000_000)
        ],
    }
    report["metrics"]["enginePerformance"] = performance.validate_performance(telemetry, report)
    observed_files = {
        name: {"text": text, "sha256": h(text.encode())}
        for name, text in qualification.FIXTURE_FILES.items()
    }
    for name, text in {
        "edit.txt": "after editor save\n",
        "one.txt": "first new value\n",
        "conflict.txt": "resolved conflict value\n",
        "replace-a.txt": "new token first\nold token second\n",
        faults.STALE_PATH: faults.STALE_EXTERNAL,
    }.items():
        observed_files[name] = {"text": text, "sha256": h(text.encode())}
    state = {
        "bodyText": "Observed Instruction applied completed "
        + observed_files["NOTES.md"]["sha256"],
        "assistantText": "392 apricot lantern violet compass",
        "taskText": "completed apricot lantern Completion declared: yes "
        + observed_files["NOTES.md"]["sha256"],
        "driverCapabilities": {"browserName": "MiniBrowser"},
        "files": observed_files,
        "sourceLinks": [value["research"]["url"]],
        "sourceText": value["research"]["expectedQuote"],
        "residentModel": {
            "inference_verified": True,
            "state": "ready",
            "running": True,
            "loaded_model_id": "local:contract",
            "loaded_model_path": value["model"]["path"],
            "port": 13001,
            "n_gpu_layers": layers,
            "gpu_offload_unsupported": False,
            "binary_path": engine["path"],
        },
        "performance": telemetry,
        "vulkanLoad": {
            "device": "using device Vulkan0 (AMD Radeon Contract) (0000:01:00.0) - 100 MiB free",
            "buffer": "Vulkan0 model buffer size = 24.00 MiB",
            "layers": "offloaded 12/64 layers to GPU",
            "port": 13001,
            "modelId": "local:contract",
            "engineProcess": engine,
        }
        if backend == "vulkan"
        else None,
        "modelBinarySha256": next(
            item["sha256"] for item in manifest["executables"] if item["name"] == "llama-server"
        ),
        "editorText": "after editor save",
        "gitBranch": "main",
        "gitRefs": "a" * 40 + " refs/heads/codex/qualification-ui",
        "gitUnmerged": "",
        "mergeInProgress": False,
        "conflictInspectionText": "Base base conflict value Ours ours conflict value Theirs theirs conflict value",
        "terminalBuffer": "[Agent command receipt]\nterminal receipt apricot\n[exit 0]",
    }
    state["bodyText"] += " Recovery checkpoint: contract-fixture"
    before_stale = dict(observed_files)
    before_stale[faults.STALE_PATH] = faults.snapshot(faults.STALE_BASE)
    state["staleProposal"] = {
        "beforeFiles": before_stale,
        "afterFiles": observed_files,
        "proposalText": "Base: sha256:" + before_stale[faults.STALE_PATH]["sha256"],
        "toolSummary": "workspace_apply_hunks · failed",
        "toolInput": {
            "planId": "contract-plan",
            "files": [
                {
                    "path": faults.STALE_PATH,
                    "action": "modify",
                    "baseDigest": "sha256:" + before_stale[faults.STALE_PATH]["sha256"],
                    "unifiedDiff": "@@ -1 +1 @@\n-stale baseline value\n+agent replacement value\n",
                }
            ],
        },
        "toolError": "hunk_stale: stale.txt changed since the diff was generated",
    }
    for case in report["cases"]:
        state["files"] = dict(observed_files)
        if case["id"] == "runtime-effect-recovery":
            state["files"]["runtime-effect.txt"] = faults.snapshot("1\n")
            state["runtimeEffect"] = runtime_contract_input(report, state["files"])[0]
        else:
            state["runtimeEffect"] = None
        state["taskContinuation"] = (
            continuation_contract_input(report, state["files"])
            if case["id"] == qualification.CONTINUATION_CASE
            else None
        )
        state["taskBudget"] = (
            budget_contract_input(report, state["files"])
            if case["id"] == qualification.BUDGET_CASE
            else None
        )
        state["modelCrash"] = (
            model_crash_contract_input(report)[0] if case["id"] == "model-crash" else None
        )
        state["transcriptFault"] = (
            transcript_contract_input(case["id"] == "transcript-backup-recovery")
            if case["id"] in {"transcript-backup-recovery", "transcript-unreadable"}
            else None
        )
        state["transcriptStorage"] = (
            storage_contract_input() if case["id"] == faults.STORAGE_FULL_CASE else None
        )
        state["softwareWorkflow"] = (
            software_contract_input(case["id"], value["tools"], tmp_path)
            if case["id"] in software.SOFTWARE_CASES
            else None
        )
        if state["softwareWorkflow"] is not None:
            state["softwareWorkflow"]["stageEvidence"] = staged_contract_input(
                case["id"], state["softwareWorkflow"], telemetry["inference"]
            )
        screenshot = tmp_path / (case["id"] + ".png")
        screenshot.write_bytes(PNG)
        evidence = tmp_path / (case["id"] + ".json")
        evidence.write_text(json.dumps(state))
        case.update(
            {
                "status": "passed",
                "elapsedMs": 20,
                "assertions": [
                    {
                        "description": "Synthetic observed assertion for validator contract",
                        "observed": True,
                    }
                ],
                "evidence": [
                    {
                        "path": path.name,
                        "bytes": path.stat().st_size,
                        "sha256": h(path.read_bytes()),
                    }
                    for path in (screenshot, evidence)
                ],
            }
        )
    report.update(status="passed", gateReasons=[])
    return report


def transcript_contract_input(recoverable: bool) -> dict[str, Any]:
    """Synthetic fault-validator evidence, not a claim of installed recovery."""
    census = {
        "revision": 5,
        "messageIds": ["user-contract", "assistant-contract"],
        "runIds": ["run-contract"],
        "messagesSha256": "a" * 64,
        "draftSha256": faults.snapshot(faults.RECOVERABLE_DRAFT)["sha256"],
        "draftRecordSha256": "d" * 64,
        "partCount": 4,
        "toolReceiptCount": 1,
        "inferenceReceiptCount": 1,
        "runJournalCount": 1,
        "runJournalSha256": "a" * 64,
        "checkpointsCount": 1,
        "checkpointsSha256": "a" * 64,
    }
    original = {
        **census,
        "revision": 6,
        "draftSha256": faults.snapshot(faults.LATEST_DRAFT)["sha256"],
        "draftRecordSha256": "e" * 64,
    }
    retained = {**census, "draftSha256": faults.snapshot(faults.RETAINED_DRAFT)["sha256"]}
    name = "messages.v1.r000000000005.json"
    selected_id = "contract-corrupt" if recoverable else "contract-retained"
    ui = {
        "requestedSessionId": "contract-corrupt",
        "selectedSessionId": selected_id,
        "alertSessionId": "contract-corrupt",
        "alertText": "Conversation recovered from a backup."
        if recoverable
        else "Conversation unavailable: transcript is corrupt and no readable backup is available. Sending and draft saving are paused.",
        "backupName": name if recoverable else None,
        "draftSha256": (census if recoverable else retained)["draftSha256"],
        "renderedRunIds": ["run-contract"],
        "sendEnabled": recoverable,
        "composerEditable": True,
        "restoreAttempt": None if recoverable else 5,
    }
    return {
        "sessionId": "contract-corrupt",
        "original": original,
        "selectedBackup": {"name": name, "sha256": "b" * 64, **census} if recoverable else None,
        "backupNamesBefore": [name],
        "backupNamesAfter": [name] if recoverable else [],
        "corruptSha256": h(faults.CORRUPT_TRANSCRIPT),
        "primaryAfterSha256": h(faults.CORRUPT_TRANSCRIPT),
        "uiBeforeRetry": ui,
        "uiAfterRetry": None if recoverable else {**ui, "restoreAttempt": 6},
        "recoveredSnapshot": {**census, "revision": 7} if recoverable else None,
        "retainedBefore": None if recoverable else retained,
        "retainedAfter": None if recoverable else dict(retained),
        "retainedSessionId": None if recoverable else "contract-retained",
        "retryCount": 0 if recoverable else 1,
        "backupHashesBefore": {name: "b" * 64},
        "backupHashesAfter": {name: "b" * 64} if recoverable else {},
        "preservedBackupHashesAfter": {} if recoverable else {name: "b" * 64},
        "originalSha256": "c" * 64,
        "preservedOriginalSha256": "c" * 64,
    }


def storage_contract_input() -> dict[str, Any]:
    original = transcript_contract_input(True)["original"]
    wanted = faults.snapshot(faults.STORAGE_RETRY_DRAFT)["sha256"]
    before = {
        "transcript": original,
        "files": {
            "messages.json": "a" * 64,
            "session.json": "b" * 64,
            "backups/messages.v1.r000000000005.json": "c" * 64,
        },
    }
    retried = {
        "transcript": {
            **original,
            "revision": 7,
            "draftSha256": wanted,
            "draftRecordSha256": "f" * 64,
        },
        "files": {
            **before["files"],
            "messages.json": "e" * 64,
            "backups/messages.v1.r000000000006.json": "a" * 64,
        },
    }
    ui = {"sessionId": "contract-storage", "draftSha256": wanted}
    return {
        "sessionId": "contract-storage",
        "mount": {
            "parentNamespace": 301,
            "workerNamespace": 302,
            "originalDevice": 101,
            "volumeDevice": 102,
            "volumeBytes": faults.STORAGE_VOLUME_BYTES,
        },
        "probe": {"availableBefore": 8192, "availableDuring": 0, "errno": errno.ENOSPC},
        "failedUi": {
            **ui,
            "alert": "Draft save failed: Transcript storage could not complete this operation. Unsaved content is retained for retry.",
            "retryAvailable": True,
        },
        "restoredUi": {**ui, "alert": "", "retryAvailable": False},
        "before": before,
        "failed": before,
        "retried": retried,
        "restored": retried,
        "explicitRetryCount": 1,
    }


def software_contract_input(case: str, tools: dict[str, Any], tmp_path: Path) -> dict[str, Any]:
    """Synthetic validator input only; real fixture/compiler checks live in a separate test."""
    spec = software.spec_for(case)
    before = software.snapshots(software.ROOT / "seeds" / spec["id"])
    after = dict(before)
    for name, text in software.source_files(software.ROOT / "reference" / spec["id"]).items():
        after[name] = {"text": text, "sha256": h(text.encode())}
    count = spec["testCount"]
    language = spec["language"]
    workspace, protected, build = (
        tmp_path / "contract-workspace",
        software.installed_bundle_root(tools) / spec["id"],
        tmp_path / "zoc-fixture-contract",
    )
    argv = software.expected_commands(language, tools, workspace, protected, build)
    output = {
        "typescript": f"# tests {count}\n# pass {count}\n# fail 0\n# cancelled 0\n# skipped 0\n# todo 0",
        "python": f"Ran {count} tests in 0.01s\nOK",
        "rust": f"test result: ok. {count} passed; 0 failed; 0 ignored; 0 measured; 0 filtered out;",
    }[language]
    commands = [
        {
            "argv": command,
            "exitCode": 0,
            "stdout": output if index == len(argv) - 1 else "",
            "stdoutSha256": h((output if index == len(argv) - 1 else "").encode()),
            "timedOut": False,
            "overflow": False,
            "elapsedMs": 10,
        }
        for index, command in enumerate(argv)
    ]
    failed_index = 1 if spec["id"] == "rust-refactor" else len(argv) - 1
    baseline_commands = json.loads(json.dumps(commands[: failed_index + 1]))
    baseline_commands[-1].update(
        {
            "exitCode": 1,
            "stdout": spec["baselineNeedle"],
            "stdoutSha256": h(spec["baselineNeedle"].encode()),
        }
    )
    common = {
        "schemaVersion": 1,
        "fixtureId": spec["id"],
        "language": language,
        "verifierCommand": [
            tools["python"]["path"],
            "-I",
            "-B",
            str(protected / "verify.py"),
            "--workspace",
            str(workspace),
        ],
        "provenance": {
            "workspaceRoot": str(workspace),
            "protectedRoot": str(protected),
            "buildRoot": str(build),
            "fixtureMetadataSha256": h(
                json.dumps(software.protected_metadata(spec), sort_keys=True).encode()
            ),
            "toolchainSha256": h(
                json.dumps(
                    {name: tools[name] for name in software.COMPILER_TOOLS}, sort_keys=True
                ).encode()
            ),
            "verifierSha256": h((software.ROOT / "verify.py").read_bytes()),
            "childConfinement": {
                "backend": "landlock",
                "abi": 3,
                "allowedWriteRoot": str(build),
                "metadataRestricted": False,
                "networkRestricted": False,
            },
        },
    }
    return {
        "fixtureDefinitionSha256": software.definition_hash(),
        "baselineFiles": before,
        "finalFiles": after,
        "baselineRun": {**common, "commands": baseline_commands, "verifierExitCode": 1},
        "repairedRun": {**common, "commands": commands, "verifierExitCode": 0},
        "workspaceRoot": str(workspace),
        "protectedRoot": str(protected),
        "taskReceiptText": tools["python"]["path"]
        + " -I -B "
        + str(protected / "verify.py")
        + " --workspace . · exit 0 · passed",
        "taskStatus": "completed",
        "executeRunId": "run_software_contract",
        "mainApplicationText": "Recovery checkpoint: contract-input",
    }


def staged_contract_input(
    case: str, observed: dict[str, Any], sample: dict[str, Any]
) -> dict[str, Any]:
    """Synthetic input for the evidence validator."""
    phases = stages.PHASES
    ids = ["run_plan", "run_research", observed["executeRunId"], "run_verify"]
    task_id = "task_software_contract"
    root = observed["workspaceRoot"]
    model = sample["receipt"]["modelId"]
    endpoint = "http://127.0.0.1:18080"
    target = software.spec_for(case)["modified"][0]
    worktree = {
        "root": str(Path(root) / ".zoc/worktrees" / ids[2]),
        "ownerRunId": ids[2],
        "device": "1",
        "inode": "2",
        "branch": "zoc/contract",
        "headCommit": "b" * 40,
    }
    verify_input = {
        "command": observed["baselineRun"]["verifierCommand"][0],
        "args": [
            "-I",
            "-B",
            str(Path(observed["protectedRoot"]) / "verify.py"),
            "--workspace",
            ".",
        ],
        "timeoutMs": 200000,
    }
    totals = dict.fromkeys(("steps", "inputTokens", "outputTokens", "iterations", "elapsedMs"), 0)
    request = 0
    attempts, segments = [], {}
    for phase, run in zip(phases, ids, strict=True):
        receipts = []
        for _ in range(1 if phase == "plan" else 2):
            request += 1
            start = 1_050_000_000 + request * 50_000_000
            receipts.append(
                {
                    **sample["receipt"],
                    "requestId": f"request-{request}",
                    "requestStartedNs": str(start),
                    "firstOutputNs": str(start + 10_000_000),
                    "completedNs": str(start + 49_000_000),
                }
            )
        usage = {
            "iterations": int(phase == "execute"),
            "steps": len(receipts),
            "inputTokens": 100 * len(receipts),
            "outputTokens": 3 * len(receipts),
            "elapsedMs": 50 * len(receipts),
        }
        for key in totals:
            totals[key] += usage[key]
        parts = [
            {
                "type": "data-zoc-run",
                "data": {
                    "state": "completed",
                    "runId": run,
                    "messageId": "msg_" + run,
                },
            }
        ]
        attempt = {
            "phase": phase,
            "runId": run,
            "parentRunId": task_id,
            "state": "completed",
            "workspace": worktree if phase in ("execute", "verify") else None,
            "usage": {**usage, "tokensKnown": True},
            "summary": "Observed fixture",
            "resultEvidence": {"declaredComplete": phase != "execute", "receipts": []},
        }
        if phase in ("execute", "verify"):
            attempt["workspaceOwnerRunId"] = ids[2]
        if phase == "verify":
            attempt.update(
                predecessorRunId=ids[2],
                checkpoint={
                    "runId": ids[2],
                    "assistantMessageId": "msg_" + ids[2],
                    "lastSeq": 24,
                    "transcriptRevision": 8,
                    "uncertainEffects": [],
                },
            )
        if phase in ("research", "verify"):
            file = observed["baselineFiles" if phase == "research" else "finalFiles"][target]
            digest = "sha256:" + file["sha256"]
            parts.append(
                {
                    "type": "tool-workspace_read",
                    "toolCallId": f"read-{phase}",
                    "state": "output-available",
                    "input": {"path": target},
                    "output": {
                        "ok": True,
                        "path": target,
                        "content": file["text"],
                        "digest": digest,
                        "truncated": False,
                    },
                }
            )
            attempt["resultEvidence"]["receipts"].append(
                {
                    "toolCallId": f"read-{phase}",
                    "toolName": "workspace_read",
                    "kind": "read",
                    "target": target,
                    "sourceHash": digest,
                    "passed": True,
                    "truncated": False,
                }
            )
        if phase == "execute":
            parts.extend(
                [
                    {
                        "type": "tool-workspace_apply_hunks",
                        "toolCallId": "edit",
                        "state": "output-available",
                        "output": {"ok": True},
                    },
                    {
                        "type": "data-zoc-permission",
                        "data": {
                            "toolName": "workspace_run_tests",
                            "toolCallId": "test",
                            "decision": "approve",
                            "decidedScope": "call",
                        },
                    },
                    {
                        "type": "tool-workspace_run_tests",
                        "toolCallId": "test",
                        "state": "output-available",
                        "input": verify_input,
                        "output": {"ok": True, "exitCode": 0, "timedOut": False},
                    },
                ]
            )
            attempt.update(
                verification="passed",
                verificationReceipts=[
                    {
                        "toolName": "workspace_run_tests",
                        "toolCallId": "test",
                        "exitCode": 0,
                        "passed": True,
                        "invocationHash": "sha256:"
                        + faults.json_digest(
                            [
                                "workspace_run_tests",
                                verify_input["command"],
                                verify_input["args"],
                                None,
                            ]
                        ),
                    }
                ],
            )
        else:
            parts.append(
                {
                    "type": "tool-declare_complete",
                    "toolCallId": f"done-{phase}",
                    "state": "output-available",
                    "input": {"summary": attempt["summary"]},
                    "output": {"ok": True},
                }
            )
        attempts.append(attempt)
        segments[run] = {
            "revision": 12,
            "message": {
                "id": "msg_" + run,
                "role": "assistant",
                "parts": parts,
                "metadata": {
                    "runId": run,
                    "lastSeq": 24,
                    "model": model,
                    "provider": "local-llamacpp",
                    "conversationMode": "agent" if phase == "execute" else "ask",
                    "inferenceReceipts": receipts,
                    "inputTokens": usage["inputTokens"],
                    "outputTokens": usage["outputTokens"],
                },
            },
            "journal": [
                {
                    "id": f"{phase}-admit",
                    "runId": run,
                    "type": "run.admitted",
                    "workspaceGeneration": root,
                    "idempotencyKey": f"task:{task_id}:{run}",
                    "userMessageId": "user-" + run,
                    "qualifiedLocalModel": {
                        "provider": "local-llamacpp",
                        "modelId": model,
                        "baseUrl": endpoint + "/v1",
                    },
                },
                {
                    "id": f"{phase}-finish",
                    "runId": run,
                    "type": "run.finished",
                    "lastSeq": 24,
                    "aborted": False,
                },
            ],
        }
    canonical = [
        json.dumps(part, sort_keys=True, separators=(",", ":"))
        for part in segments[ids[2]]["message"]["parts"]
    ]
    attempts[-1]["checkpoint"]["partsHash"] = "sha256:" + h(
        ("[" + ",".join(canonical) + "]").encode()
    )
    return {
        "admitted": ids,
        "canonicalParts": canonical,
        "task": {
            "id": task_id,
            "sessionId": "session_software_contract",
            "status": "completed",
            "access": "write",
            "staged": True,
            "usage": {**totals, "tokensKnown": True},
            "model": {"provider": "local-llamacpp", "modelId": model},
            "attempts": attempts,
        },
        "mounted": {
            "id": task_id,
            "status": "completed",
            "attempts": [
                {"phase": phase, "runId": run} for phase, run in zip(phases, ids, strict=True)
            ],
        },
        "segments": segments,
        "checkout": {
            **worktree,
            "branch": "refs/heads/" + worktree["branch"],
            "files": observed["finalFiles"],
        },
        "runtime": sample["runtimeProcess"],
        "submittedAtNs": sample["submittedAtNs"],
        "residentModels": [
            {
                "model_id": model,
                "state": "ready",
                "running": True,
                "inference_verified": True,
                "base_url": endpoint,
            }
        ],
    }


def test_fixture_accepts_only_exact_user_supplied_model_tool_and_hardware_contract(
    tmp_path: Path,
) -> None:
    value = fixture(tmp_path)
    assert qualification.validate_fixture(value) is value
    value["tools"]["WebKitWebDriver"]["version"] = "latest"
    with pytest.raises(ValueError, match="exact"):
        qualification.validate_fixture(value)


@pytest.mark.parametrize("identity", software.SOFTWARE_CASES)
def test_synthetic_software_gate_contract_accepts_all_six_precise_observations(
    tmp_path: Path, identity: str
) -> None:
    tools = fixture(tmp_path)["tools"]
    software.validate_observation(
        identity, software_contract_input(identity, tools, tmp_path), tools
    )


@pytest.mark.parametrize(
    "change", [None, "command", "args", "timeout", "extra", "relative", "shell", "bool"]
)
def test_software_execution_approval_requires_exact_bounded_tool_input(
    tmp_path: Path, change: str | None
) -> None:
    tools = fixture(tmp_path)["tools"]
    value: dict[str, Any] = {
        "command": tools["python"]["path"],
        "args": ["-I", "-B", str(tmp_path / "verify.py"), "--workspace", "."],
        "timeoutMs": 200000,
    }
    if change == "command":
        value["command"] = "/tmp/pretend-python"
    elif change == "args":
        value["args"].append("--skip-tests")
    elif change == "timeout":
        value["timeoutMs"] = 900000
    elif change == "extra":
        value["env"] = {"PYTHONPATH": "."}
    elif change == "relative":
        value["args"][2] = "verify.py"
    elif change == "shell":
        value["command"] = "sh"
        value["args"] = ["-c", "pretend verification"]
    elif change == "bool":
        value["timeoutMs"] = True
    if change is None:
        software.validate_test_input(value, tools, tmp_path)
    else:
        with pytest.raises(ValueError, match="exact bounded"):
            software.validate_test_input(value, tools, tmp_path)


@pytest.mark.parametrize(
    "tamper",
    [
        "no-baseline",
        "baseline-success",
        "missing-receipt",
        "wrong-verifier",
        "wrong-workspace",
        "changed-config",
        "missing-repair",
        "extra-file",
        "missing-created",
        "metadata",
        "argv",
        "nonzero-repaired",
        "test-count",
        "skipped-tests",
        "incomplete-commands",
        "timeout",
        "overflow",
        "output-hash",
        "missing-checkpoint",
        "uncompleted",
        "no-isolation",
        "widened-isolation",
        "mutable-tests-root",
        "missing-execute-run",
    ],
)
def test_software_gate_rejects_incomplete_or_forged_observation(
    tmp_path: Path, tamper: str
) -> None:
    identity = "software-typescript-refactor"
    tools = fixture(tmp_path)["tools"]
    value = software_contract_input(identity, tools, tmp_path)
    if tamper == "no-baseline":
        value.pop("baselineRun")
    elif tamper == "baseline-success":
        value["baselineRun"] = value["repairedRun"]
    elif tamper == "missing-receipt":
        value["taskReceiptText"] = "The model claims all tests passed"
    elif tamper == "wrong-verifier":
        value["repairedRun"]["verifierCommand"][0] = "/tmp/unpinned-python"
    elif tamper == "wrong-workspace":
        value["workspaceRoot"] = "/other/workspace"
    elif tamper == "changed-config":
        text = "{}"
        value["finalFiles"]["tsconfig.json"] = {"text": text, "sha256": h(text.encode())}
    elif tamper == "missing-repair":
        value["finalFiles"]["src/checkout.ts"] = value["baselineFiles"]["src/checkout.ts"]
    elif tamper == "extra-file":
        value["finalFiles"]["build.js"] = {"text": "", "sha256": h(b"")}
    elif tamper == "missing-created":
        value["finalFiles"].pop("src/pricing.ts")
    elif tamper == "metadata":
        value["repairedRun"]["provenance"]["fixtureMetadataSha256"] = "0" * 64
    elif tamper == "argv":
        value["repairedRun"]["commands"][0]["argv"].append("--noCheck")
    elif tamper == "nonzero-repaired":
        value["repairedRun"]["commands"][-1]["exitCode"] = 1
    elif tamper in {"test-count", "skipped-tests"}:
        command = value["repairedRun"]["commands"][-1]
        count = software.spec_for(identity)["testCount"]
        command["stdout"] = (
            command["stdout"].replace(f"# tests {count}", "# tests 1")
            if tamper == "test-count"
            else command["stdout"].replace("# skipped 0", "# skipped 1")
        )
        command["stdoutSha256"] = h(command["stdout"].encode())
    elif tamper == "incomplete-commands":
        value["repairedRun"]["commands"].pop()
    elif tamper == "timeout":
        value["repairedRun"]["commands"][0]["timedOut"] = True
    elif tamper == "overflow":
        value["repairedRun"]["commands"][0]["overflow"] = True
    elif tamper == "output-hash":
        value["repairedRun"]["commands"][-1]["stdoutSha256"] = "0" * 64
    elif tamper == "missing-checkpoint":
        value["mainApplicationText"] = "The model says applied"
    elif tamper == "uncompleted":
        value["taskStatus"] = "needs-review"
    elif tamper == "no-isolation":
        value["repairedRun"]["provenance"].pop("childConfinement")
    elif tamper == "widened-isolation":
        value["repairedRun"]["provenance"]["childConfinement"]["allowedWriteRoot"] = "/"
    elif tamper == "mutable-tests-root":
        value["protectedRoot"] = str(tmp_path)
    elif tamper == "missing-execute-run":
        value.pop("executeRunId")
    with pytest.raises(ValueError):
        software.validate_observation(identity, value, tools)


@pytest.mark.parametrize(
    "change",
    [
        lambda value: value.update({"schemaVersion": True}),
        lambda value: value.update({"script": "pretend success"}),
        lambda value: value["model"].update({"path": "relative.gguf"}),
        lambda value: value["model"].update({"sha256": "unhashed"}),
        lambda value: value["budgets"].update({"caseSeconds": float("nan")}),
        lambda value: value["budgets"].update({"caseSeconds": True}),
        lambda value: value["research"].update({"consent": "yes"}),
    ],
)
def test_invalid_fixture_fields_fail_closed(tmp_path: Path, change: Any) -> None:
    value = fixture(tmp_path)
    change(value)
    with pytest.raises(ValueError):
        qualification.validate_fixture(value)


@pytest.mark.parametrize(
    "url",
    [
        "http://example.com/page",
        "https://localhost/page",
        "https://127.0.0.1/page",
        "https://a.internal/page",
        "https://example.com/page?token=secret",
        "https://user:secret@example.com/page",
        "https://example.com/page#fragment",
        "https://example.com:9443/page",
        "https://[::1]/page",
    ],
)
def test_research_requires_static_public_credential_free_https(url: str) -> None:
    with pytest.raises(ValueError):
        qualification.research_url(url)


def test_preflight_records_missing_fixture_without_launch_or_socket(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, manifest, binaries = release(tmp_path)

    def forbidden(*args: Any, **kwargs: Any) -> Any:
        raise AssertionError("Preflight attempted process or socket startup")

    monkeypatch.setattr(qualification.subprocess, "Popen", forbidden)
    monkeypatch.setattr(webdriver.socket, "socket", forbidden)
    report = qualification.preflight(None, manifest, binaries)
    assert report["release"] and report["executed"] is False
    assert all(case["status"] == "blocked" for case in report["cases"])
    assert not qualification.qualification_gate(report, tmp_path)[0]


def test_preflight_checks_actual_model_binary_hashes_and_hardware(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    value = fixture(tmp_path)
    hardware = {
        "cpuModel": "Contract CPU",
        "architecture": "x86_64",
        "cpuCount": 4,
        "memoryBytes": 8 * 1024**3,
        "os": "Contract Linux",
        "gpus": [],
    }
    value["performanceHardwareSha256"] = performance.hardware_digest(hardware)
    fixture_path = tmp_path / "fixture.json"
    fixture_path.write_text(json.dumps(value))
    _, manifest, binaries = release(tmp_path)
    monkeypatch.setattr(
        qualification,
        "hardware_snapshot",
        lambda: hardware,
    )
    monkeypatch.setattr(
        qualification,
        "validate_installed_bundle",
        lambda tools: tmp_path / "synthetic-protected-bundle",
    )
    monkeypatch.setattr(qualification, "check_fault_handles", lambda: None)
    report = qualification.preflight(fixture_path, manifest, binaries)
    assert all(item["status"] == "passed" for item in report["prerequisites"])
    Path(value["model"]["path"]).write_bytes(b"GGUF" + b"changed bytes" * 10)
    changed = qualification.preflight(fixture_path, manifest, binaries)
    blocked = next(
        item for item in changed["prerequisites"] if item["id"] == "model-tools-hardware"
    )
    assert blocked["status"] == "blocked"
    assert "model bytes" in blocked["reason"]


def test_preflight_reports_unavailable_fault_handles(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    _, manifest, binaries = release(tmp_path)
    monkeypatch.delattr(qualification.os, "pidfd_open", raising=False)
    report = qualification.preflight(None, manifest, binaries)
    assert any(
        check["id"] == "runtime-pidfd"
        and check["status"] == "blocked"
        and "system Python" in check["reason"]
        for check in report["prerequisites"]
    )


@pytest.mark.parametrize("backend", ["cpu", "vulkan"])
def test_gate_accepts_only_backend_applicable_cases(tmp_path: Path, backend: str) -> None:
    report = complete_contract_report(tmp_path, backend)
    output = tmp_path / "qualification.json"
    qualification.write_report(output, report)
    assert qualification.qualify_report(tmp_path / "PROVENANCE.json", output) == (True, [], report)
    ids = {case["id"] for case in report["cases"]}
    assert ids - {"amd-vulkan"} == set(qualification.CASES) - {"amd-vulkan"}
    assert ("amd-vulkan" in ids) is (backend == "vulkan")
    if backend == "cpu":
        report["cases"].append({**report["cases"][0], "id": "amd-vulkan"})
    else:
        report["cases"] = [case for case in report["cases"] if case["id"] != "amd-vulkan"]
    assert not qualification.qualification_gate(report, tmp_path)[0]


@pytest.mark.parametrize("resident", [True, False])
def test_restart_requires_an_owned_inference_ready_engine(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, resident: bool
) -> None:
    supplied = fixture(tmp_path)
    release_manifest, _, binaries = release(tmp_path)
    desktop = Mock(spec=webdriver.Desktop)
    ui = Mock(spec=webdriver.WebDriver)
    desktop.ui = ui
    desktop.runtime.return_value = {
        "binary_path": str(binaries / "llama-server"),
        "loaded_model_id": "fixture-model",
        "inference_verified": True,
    }
    suite = webdriver.Suite(
        supplied, {"release": release_manifest}, desktop, tmp_path / "report.json"
    )
    monkeypatch.setattr(suite, "process_roots", Mock(return_value={123: 456}))
    ui.find.return_value = {"element": "mounted load control"}
    ui.wait.side_effect = lambda condition, *_: condition()
    identify = Mock(
        side_effect=[{"pid": 124}]
        if resident
        else [ValueError("No owned process for old descriptor"), {"pid": 124}]
    )
    monkeypatch.setattr(webdriver, "identify_engine", identify)

    assert suite.restore_fixture_model("fixture-model") == desktop.runtime.return_value
    assert identify.call_count == (1 if resident else 2)
    assert identify.call_args.args[0] == {123: 456}
    if resident:
        ui.click.assert_not_called()
    else:
        ui.click.assert_called_once()
        assert "@data-model-id='fixture-model'" in ui.click.call_args.args[0]


@pytest.mark.parametrize("backend", ["cpu", "vulkan"])
def test_offline_driver_runs_applicable_cases_in_measurement_order(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, backend: str
) -> None:
    supplied = fixture(tmp_path)
    supplied["expectedBackend"] = backend
    report = qualification.pending_report("contract", "off" if backend == "cpu" else backend)
    suite = Mock(spec=webdriver.Suite)
    suite.case.return_value = True
    monkeypatch.setattr(webdriver, "fixture_workspace", Mock())
    monkeypatch.setattr(webdriver, "software_workspaces", Mock(return_value={}))
    monkeypatch.setattr(webdriver, "Desktop", Mock())
    monkeypatch.setattr(webdriver, "Suite", Mock(return_value=suite))
    webdriver.execute_offline(supplied, report, tmp_path, tmp_path, tmp_path / "schedule.json")
    ran = [call.args[0] for call in suite.case.call_args_list]
    assert sorted(ran) == sorted(
        case["id"] for case in report["cases"] if case["id"] != "research-consent"
    )
    assert ran.index("offline-chat") < ran.index("cancellation") < ran.index("performance")
    if backend == "vulkan":
        assert ran[ran.index("performance") + 1] == "amd-vulkan"
        assert ran.index("amd-vulkan") < ran.index("restart-preservation")


@pytest.mark.parametrize("layers", [None, False, 1])
def test_cpu_offline_chat_requires_zero_observed_gpu_layers(tmp_path: Path, layers: Any) -> None:
    report = complete_contract_report(tmp_path, "cpu")
    state = json.loads((tmp_path / "offline-chat.json").read_bytes())
    state["residentModel"]["n_gpu_layers"] = layers
    with pytest.raises(ValueError, match="zero observed resident GPU layers"):
        qualification.observed_state("offline-chat", state, report)


def test_healthy_model_without_inference_is_not_qualified(tmp_path: Path) -> None:
    report = complete_contract_report(tmp_path, "cpu")
    state = json.loads((tmp_path / "offline-chat.json").read_bytes())
    state["residentModel"]["inference_verified"] = False
    with pytest.raises(ValueError, match="verified inference readiness"):
        qualification.observed_state("offline-chat", state, report)


def test_gate_checks_manifest_contents_even_with_correct_recorded_digest(tmp_path: Path) -> None:
    report = complete_contract_report(tmp_path, "cpu")
    path = tmp_path / "PROVENANCE.json"
    other = json.loads(path.read_bytes())
    other["engine"]["backend"] = "vulkan"
    path.write_text(json.dumps(other))
    report["release"]["manifestSha256"] = h(path.read_bytes())
    output = tmp_path / "qualification.json"
    qualification.write_report(output, report)
    passed, reasons, validated = qualification.qualify_report(path, output)
    assert (
        not passed
        and validated is None
        and "Report differs from the supplied release provenance" in reasons
    )


@pytest.mark.parametrize(
    "change",
    [
        "valid",
        "next-launch",
        "different-model",
        "fallback",
        "unconfirmed-layer-count",
        "no-weights",
        "other-card",
        "restarted",
    ],
)
def test_vulkan_log_proof_binds_current_engine_to_measured_gpu(tmp_path: Path, change: str) -> None:
    status = {
        "binary_path": "/usr/bin/llama-server",
        "loaded_model_path": "/weights/m.gguf",
        "loaded_model_id": "m",
        "port": 13001,
        "n_gpu_layers": 1,
    }
    gpu = {"devicePath": "/sys/devices/0000:01:00.0", "driver": "amdgpu", "vendor": "0x1002"}
    process = {"pid": 121, "startTicks": 294, "path": "/usr/bin/llama-server"}
    telemetry = {"samples": [{"gpus": [gpu]}], "identity": {"engineProcess": dict(process)}}
    spawn = 'now spawn: "/usr/bin/llama-server" (Bundled) -m /weights/m.gguf --alias m -ngl 1 --port 13001'
    lines = [
        spawn,
        "now stderr: 0.00.013.805 I llama_prepare_model_devices: using device Vulkan0 (AMD Radeon) (0000:01:00.0) - 8000 MiB free",
        "now stderr: load_tensors: offloaded 1/64 layers to GPU",
        "now stderr: load_tensors:      Vulkan0 model buffer size =   24.00 MiB",
    ]
    if change == "next-launch":
        lines.append(spawn)
    elif change == "different-model":
        lines[0] = spawn.replace("/weights/m.gguf", "/weights/other.gguf")
    elif change == "fallback":
        lines[2] = lines[2].replace("1/64", "0/64")
    elif change == "unconfirmed-layer-count":
        status["n_gpu_layers"] = 99
    elif change == "no-weights":
        lines[3] = lines[3].replace("24.00", "0.00")
    elif change == "other-card":
        gpu["devicePath"] = "/sys/devices/0000:02:00.0"
    elif change == "restarted":
        process["startTicks"] += 1
    path = tmp_path / "engine.log"
    path.write_text("\n".join(lines))
    if change == "valid":
        receipt = webdriver.vulkan_load_receipt(path, status, telemetry, process)
        qualification.validate_vulkan_load(receipt, status, telemetry)
        assert receipt["layers"] == "offloaded 1/64 layers to GPU"
    else:
        with pytest.raises(ValueError):
            webdriver.vulkan_load_receipt(path, status, telemetry, process)


@pytest.mark.parametrize("cancel_ms,accepted", [(2000, True), (2000.001, False)])
def test_gate_enforces_two_second_cancellation_even_with_longer_fixture_budget(
    tmp_path: Path, cancel_ms: float, accepted: bool
) -> None:
    report = complete_contract_report(tmp_path)
    report["metrics"]["cancelMs"] = cancel_ms
    passed, reasons = qualification.qualification_gate(report, tmp_path)
    assert passed is accepted
    if not accepted:
        assert "Measured cancelMs exceeds the pinned fixture budget" in reasons


@pytest.mark.parametrize(
    "change",
    [
        lambda report: report.update({"executed": False}),
        lambda report: report.update({"suite": "installed-linux-desktop-v2"}),
        lambda report: report.update({"suite": "installed-linux-desktop-v3"}),
        lambda report: report.update({"suite": "installed-linux-desktop-v4"}),
        lambda report: report.update({"suite": "installed-linux-desktop-v5"}),
        lambda report: report.update({"suite": "installed-linux-desktop-v6"}),
        lambda report: report.update({"suite": "installed-linux-desktop-v8"}),
        lambda report: report.update({"suite": "installed-linux-desktop-v9"}),
        lambda report: report.update(status="blocked"),
        lambda report: report.pop("gateReasons"),
        lambda report: report["harness"]["scripts"].pop("installed_task_continuation.py"),
        lambda report: report["harness"]["scripts"].pop("installed_task_budget.py"),
        lambda report: report["harness"]["scripts"].pop("installed_task_stages.py"),
        lambda report: report["harness"]["scripts"].update({"desktop_webdriver.py": "f" * 64}),
        lambda report: report["cases"].pop(),
        lambda report: report["cases"][0].update({"id": "process-health"}),
        lambda report: report["cases"][0].update({"assertions": []}),
        lambda report: report["cases"][0].update({"elapsedMs": None}),
        lambda report: report["cases"][0].update({"elapsedMs": 60001}),
        lambda report: report["cases"][0].update({"id": ["onboarding"]}),
        lambda report: report["cases"][0].update({"evidence": []}),
        lambda report: report["cases"][0]["evidence"][0].update({"path": None}),
        lambda report: report["cases"][0]["assertions"][0].update({"observed": False}),
        lambda report: report["metrics"].update({"answerMs": 500000}),
        lambda report: report["metrics"].update({"answerMs": float("nan")}),
        lambda report: report["fixture"].update({"expectedBackend": "cpu"}),
        lambda report: report.update({"researchExecutionConsent": False}),
        lambda report: report["fixture"]["research"].update({"consent": False}),
        lambda report: report["prerequisites"][2].update({"id": "offline-env-flag"}),
        lambda report: report["prerequisites"][2].update({"id": ["offline-network-namespace"]}),
        lambda report: report["hardware"].update({"gpus": []}),
    ],
)
def test_gate_rejects_missing_evidence_inference_measurements_or_consent(
    tmp_path: Path, change: Any
) -> None:
    report = complete_contract_report(tmp_path)
    change(report)
    assert not qualification.qualification_gate(report, tmp_path)[0]


def test_gate_rejects_rewritten_evidence_and_forged_disk_observation(tmp_path: Path) -> None:
    report = complete_contract_report(tmp_path)
    record = next(case for case in report["cases"] if case["id"] == "editor-save")["evidence"][1]
    path = tmp_path / record["path"]
    state = json.loads(path.read_text())
    state["files"]["edit.txt"] = {"text": "wrong save\n", "sha256": h(b"wrong save\n")}
    path.write_text(json.dumps(state))
    assert not qualification.qualification_gate(report, tmp_path)[0]
    record.update({"bytes": path.stat().st_size, "sha256": h(path.read_bytes())})
    passed, reasons = qualification.qualification_gate(report, tmp_path)
    assert not passed and any("editor-save" in reason for reason in reasons)


@pytest.mark.parametrize(
    "case_id,field,value",
    [
        ("editor-command", "editorText", ""),
        ("local-branch", "gitRefs", ""),
        ("git-conflict", "mergeInProgress", True),
        ("git-conflict", "conflictInspectionText", "ours conflict value theirs conflict value"),
        ("terminal-command", "terminalBuffer", "assistant repeated a command"),
        ("task-completion", "taskText", "completed without a captured source receipt"),
        ("stale-proposal", "staleProposal", None),
        ("transcript-backup-recovery", "transcriptFault", None),
        ("transcript-unreadable", "transcriptFault", None),
        (faults.STORAGE_FULL_CASE, "transcriptStorage", None),
        ("model-crash", "modelCrash", None),
        ("runtime-effect-recovery", "runtimeEffect", None),
        ("amd-vulkan", "vulkanLoad", None),
        (qualification.CONTINUATION_CASE, "taskContinuation", None),
        (qualification.BUDGET_CASE, "taskBudget", None),
    ],
)
def test_new_mounted_workflow_gates_require_real_observed_results(
    tmp_path: Path, case_id: str, field: str, value: Any
) -> None:
    report = complete_contract_report(tmp_path)
    record = next(case for case in report["cases"] if case["id"] == case_id)["evidence"][1]
    path = tmp_path / record["path"]
    state = json.loads(path.read_text())
    state[field] = value
    path.write_text(json.dumps(state))
    record.update({"bytes": path.stat().st_size, "sha256": h(path.read_bytes())})
    assert not qualification.qualification_gate(report, tmp_path)[0]


@pytest.mark.parametrize(
    "alter",
    [
        lambda evidence: evidence["probe"].update(errno=errno.EIO),
        lambda evidence: evidence["mount"].update(workerNamespace=301),
        lambda evidence: evidence["mount"].update(parentNamespace=303),
        lambda evidence: evidence.update(explicitRetryCount=0),
        lambda evidence: evidence["restored"]["transcript"].update(inferenceReceiptCount=0),
        lambda evidence: evidence["failed"]["files"].pop("backups/messages.v1.r000000000005.json"),
    ],
)
def test_full_transcript_gate_rejects_incomplete_recovery_evidence(tmp_path: Path, alter) -> None:
    report = complete_contract_report(tmp_path)
    case = next(case for case in report["cases"] if case["id"] == faults.STORAGE_FULL_CASE)
    record = case["evidence"][1]
    path = tmp_path / record["path"]
    state = json.loads(path.read_bytes())
    alter(state["transcriptStorage"])
    path.write_text(json.dumps(state))
    record.update(bytes=path.stat().st_size, sha256=h(path.read_bytes()))
    passed, reasons = qualification.qualification_gate(report, tmp_path)
    assert not passed and any(faults.STORAGE_FULL_CASE in reason for reason in reasons)


@pytest.mark.parametrize(
    "alter",
    [
        lambda evidence: evidence["admitted"].append("run_unexpected"),
        lambda evidence: evidence["mounted"]["attempts"].reverse(),
        lambda evidence: evidence["task"]["attempts"][3]["checkpoint"].update(
            partsHash="sha256:" + "0" * 64
        ),
        lambda evidence: evidence["checkout"].update(inode="42"),
        lambda evidence: evidence["task"]["usage"].update(steps=3),
        lambda evidence: evidence["segments"]["run_research"]["message"]["metadata"][
            "inferenceReceipts"
        ][0].update(requestStartedNs="1100000000"),
        lambda evidence: evidence["segments"]["run_verify"]["message"]["parts"][1]["output"].update(
            content="unrelated bytes"
        ),
    ],
)
def test_rehashed_report_requires_complete_staged_coding_evidence(tmp_path: Path, alter) -> None:
    report = complete_contract_report(tmp_path)
    case = next(case for case in report["cases"] if case["id"] in software.SOFTWARE_CASES)
    record = case["evidence"][1]
    path = tmp_path / record["path"]
    state = json.loads(path.read_text())
    alter(state["softwareWorkflow"]["stageEvidence"])
    path.write_text(json.dumps(state))
    record.update(bytes=path.stat().st_size, sha256=h(path.read_bytes()))
    assert not qualification.qualification_gate(report, tmp_path)[0]


def test_replacement_gate_rejects_unselected_or_excluded_file_changes(tmp_path: Path) -> None:
    report = complete_contract_report(tmp_path)
    record = next(case for case in report["cases"] if case["id"] == "constrained-replacement")[
        "evidence"
    ][1]
    path = tmp_path / record["path"]
    state = json.loads(path.read_text())
    state["files"]["replace-b.txt"] = {
        "text": "new token excluded\n",
        "sha256": h(b"new token excluded\n"),
    }
    path.write_text(json.dumps(state))
    record.update({"bytes": path.stat().st_size, "sha256": h(path.read_bytes())})
    assert not qualification.qualification_gate(report, tmp_path)[0]


def test_evidence_rejects_symlink_escape_and_incomplete_png(tmp_path: Path) -> None:
    target = tmp_path / "real.png"
    target.write_bytes(b"not a screenshot")
    record = {"path": target.name, "bytes": target.stat().st_size, "sha256": h(target.read_bytes())}
    with pytest.raises((ValueError, OSError)):
        qualification.safe_evidence(tmp_path, record)
    link = tmp_path / "escape.png"
    link.symlink_to(target)
    record["path"] = link.name
    with pytest.raises(ValueError):
        qualification.safe_evidence(tmp_path, record)


class Connection:
    status = 200
    payload: bytes = b'{"value":{"ready":true}}'
    requests: ClassVar[list[tuple[str, str, Any]]] = []
    closed = 0

    def __init__(self, host: str, port: int, timeout: float) -> None:
        assert host == "127.0.0.1" and port == 12345 and 0 < timeout <= 10

    def request(self, method: str, path: str, body: Any, headers: Any) -> None:
        self.requests.append((method, path, None if body is None else json.loads(body)))

    def getresponse(self) -> Connection:
        return self

    def read(self, limit: int) -> bytes:
        return self.payload[:limit]

    def close(self) -> None:
        type(self).closed += 1


def test_w3c_transport_targets_loopback_without_proxy_and_always_closes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    Connection.requests = []
    Connection.closed = 0
    monkeypatch.setenv("HTTP_PROXY", "https://must-not-receive-commands.invalid")
    monkeypatch.setattr(webdriver.http.client, "HTTPConnection", Connection)
    driver = webdriver.WebDriver(12345, time.monotonic() + 30)
    assert driver.request("GET", "/status") == {"ready": True}
    assert Connection.requests == [("GET", "/status", None)] and Connection.closed == 1


def test_inference_collector_uses_existing_native_endpoint_and_returns_only_response(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    expected = {
        "schemaVersion": 1,
        "workspaceRoot": "/fixture",
        "runId": "run-fixture",
        "sessionId": "session-fixture",
        "state": "completed",
        "inferenceReceipts": [],
    }
    monkeypatch.setattr(
        Connection, "payload", json.dumps({"value": {"ok": True, "value": expected}}).encode()
    )
    monkeypatch.setattr(webdriver.http.client, "HTTPConnection", Connection)
    Connection.requests = []
    driver = webdriver.WebDriver(12345, time.monotonic() + 30)
    driver.session = "session-w3c"
    assert driver.inference("run-fixture") == expected
    method, path, body = Connection.requests[0]
    assert method == "POST" and path == "/session/session-w3c/execute/async"
    assert body["args"] == ["run-fixture"]
    assert "agent_runtime_endpoint" in body["script"]
    assert "done({ok:true,value:" in body["script"]
    assert "done({ok:false})" in body["script"]


@pytest.mark.parametrize(
    "result", [{"ok": False}, {"ok": True}, {"ok": True, "value": {}, "token": "must-not-escape"}]
)
def test_inference_collector_rejects_missing_or_credential_bearing_envelope(
    monkeypatch: pytest.MonkeyPatch, result: dict[str, Any]
) -> None:
    monkeypatch.setattr(Connection, "payload", json.dumps({"value": result}).encode())
    monkeypatch.setattr(webdriver.http.client, "HTTPConnection", Connection)
    driver = webdriver.WebDriver(12345, time.monotonic() + 30)
    driver.session = "session-w3c"
    with pytest.raises(webdriver.DriverError, match="canonical inference receipt"):
        driver.inference("run-fixture")


@pytest.mark.parametrize(
    "status,payload",
    [
        (302, b"{}"),
        (500, b"{}"),
        (200, b"bad JSON"),
        (200, b"[]"),
        (200, b"{}"),
        (200, b'{"value":{"error":"session not created","message":"unsupported installed app"}}'),
        (200, b"x" * (webdriver.MAX_RESPONSE + 1)),
    ],
)
def test_w3c_rejects_redirects_protocol_errors_and_oversize_responses(
    monkeypatch: pytest.MonkeyPatch, status: int, payload: bytes
) -> None:
    monkeypatch.setattr(Connection, "status", status)
    monkeypatch.setattr(Connection, "payload", payload)
    monkeypatch.setattr(webdriver.http.client, "HTTPConnection", Connection)
    with pytest.raises((webdriver.DriverError, ValueError)):
        webdriver.WebDriver(12345, time.monotonic() + 30).request("GET", "/status")


def test_driver_capabilities_launch_exact_installed_binary_without_store_injection(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    calls = []
    driver = webdriver.WebDriver(12345, time.monotonic() + 30)

    def request(method: str, path: str, data: Any = None) -> Any:
        calls.append((method, path, data))
        return (
            {"sessionId": "real-session", "capabilities": {"browserName": "MiniBrowser"}}
            if path == "/session"
            else None
        )

    monkeypatch.setattr(driver, "request", request)
    driver.start(Path("/usr/bin/zoc-studio"))
    options = calls[0][2]["capabilities"]["alwaysMatch"]["webkitgtk:browserOptions"]
    assert options == {"binary": "/usr/bin/zoc-studio", "args": []}
    assert calls[1][1] == "/session/real-session/timeouts"


def test_timeout_and_xpath_quoting_are_bounded_without_socket() -> None:
    driver = webdriver.WebDriver(12345, time.monotonic() - 1)
    with pytest.raises(webdriver.DriverError, match="deadline"):
        driver.request("GET", "/status")
    assert webdriver.literal("a'b\"c") == "concat('a',\"'\",'b\"c')"


def test_offline_network_proof_requires_up_loopback_only_and_no_default_route(
    tmp_path: Path,
) -> None:
    network = tmp_path / "network"
    (network / "lo").mkdir(parents=True)
    (network / "lo/flags").write_text("0x9")
    routes = tmp_path / "route"
    routes.write_text("Iface Destination Gateway Flags\n")
    assert qualification.network_is_offline(network, routes)
    (network / "eth0").mkdir()
    assert not qualification.network_is_offline(network, routes)
    (network / "eth0").rmdir()
    routes.write_text("Iface Destination Gateway Flags\nlo 00000000 00000000 1\n")
    assert not qualification.network_is_offline(network, routes)
    routes.write_text("Iface Destination Gateway Flags\n")
    (network / "lo/flags").write_text("0x8")
    assert not qualification.network_is_offline(network, routes)


def test_report_publication_is_atomic_and_does_not_follow_symlink(tmp_path: Path) -> None:
    path = tmp_path / "report.json"
    qualification.write_report(path, {"status": "blocked"})
    assert json.loads(path.read_text()) == {"status": "blocked"}
    assert not path.with_suffix(".json.tmp").exists()
    link = tmp_path / "link.json"
    link.symlink_to(path)
    with pytest.raises(ValueError, match="symlink"):
        qualification.write_report(link, {"status": "passed"})
    assert json.loads(path.read_text())["status"] == "blocked"


def test_interrupted_final_publication_cannot_qualify_completed_case_snapshots(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    final = complete_contract_report(tmp_path)
    pending = {**final, "status": "blocked"}
    pending.pop("gateReasons")
    path = tmp_path / "qualification.json"
    qualification.write_report(path, pending)

    def no_space(*args: Any) -> None:
        raise OSError("no space for final report")

    with monkeypatch.context() as patch:
        patch.setattr(ci_evidence.os, "replace", no_space)
        with pytest.raises(OSError, match="no space"):
            qualification.write_report(path, final)
    observed = json.loads(path.read_bytes())
    assert all(case["status"] == "passed" for case in observed["cases"])
    assert not qualification.qualification_gate(observed, tmp_path)[0]
    assert not list(tmp_path.glob("qualification.json.*.pending"))
    qualification.write_report(path, final)
    assert qualification.qualification_gate(json.loads(path.read_bytes()), tmp_path)[0]


@pytest.mark.parametrize("failure", ["launch", "teardown", "report"])
def test_offline_worker_failures_preserve_truthful_unqualified_report(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    completed = complete_contract_report(tmp_path)
    supplied = fixture(tmp_path)
    fixture_path = tmp_path / "fixture.json"
    fixture_path.write_text(json.dumps(supplied))
    output = tmp_path / "QUALIFICATION.json"
    preflight_report = qualification.pending_report("Not executed")
    preflight_report["prerequisites"] = [{"id": "contract-preflight", "status": "passed"}]
    monkeypatch.setattr(qualification, "preflight", lambda *args: preflight_report)
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "qualification",
            "--execute",
            "--manifest",
            str(tmp_path / "PROVENANCE.json"),
            "--fixture",
            str(fixture_path),
            "--output",
            str(output),
            "--state-root",
            str(tmp_path / "private-state"),
        ],
    )

    class Worker:
        def wait(self, timeout: float) -> int:
            assert timeout == supplied["budgets"]["totalSeconds"]
            qualification.write_report(output, {} if failure == "report" else completed)
            return 0

    def fake_launch(command: list[str], **kwargs: Any) -> Worker:
        assert command[0] == supplied["tools"]["unshare"]["path"]
        assert kwargs["start_new_session"] is True
        if failure == "launch":
            raise OSError("fixture launch refused")
        return Worker()

    def fake_stop(process: Any) -> None:
        if failure == "teardown":
            raise OSError("fixture teardown failed")

    monkeypatch.setattr(qualification.subprocess, "Popen", fake_launch)
    monkeypatch.setattr(qualification, "stop_process", fake_stop)
    assert qualification.main() != 0
    report = json.loads(output.read_text())
    result = next(
        item for item in report["prerequisites"] if item["id"] == "offline-worker-" + failure
    )
    assert result["status"] == ("failed" if failure == "teardown" else "blocked")
    assert not qualification.qualification_gate(report, tmp_path)[0]
