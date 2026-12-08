#!/usr/bin/env python3
"""Fail-closed installed Linux desktop qualification with a supplied, pinned fixture.

Preflight never opens a socket or starts the desktop. Execution is for unrestricted
trusted Linux CI only. Offline cases run in a private network namespace; research
requires both fixture consent and the separate --allow-research flag. No downloads,
installation, release publishing, or update enabling occurs here.
"""

from __future__ import annotations

import argparse
import hashlib
import ipaddress
import json
import math
import os
import re
import signal
import subprocess
import sys
import time
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from ci_evidence import atomic_write
from installed_app_smoke import stop_process, verify_installed_binaries
from installed_faults import (
    STALE_BASE,
    STALE_PATH,
    STORAGE_FULL_CASE,
    validate_stale_proposal,
    validate_storage_full,
    validate_transcript_fault,
)
from installed_model_faults import validate_model_crash
from installed_runtime_faults import EFFECT_BEFORE, EFFECT_PATH, validate_runtime_effect
from installed_task_budget import CASE as BUDGET_CASE
from installed_task_budget import validate as validate_task_budget
from installed_task_continuation import CASE as CONTINUATION_CASE
from installed_task_continuation import validate_continuation
from installed_task_stages import validate as validate_task_stages
from performance_evidence import bounded_read, hardware_digest, validate_performance
from release_manifest import digest, installed_executables, regular_file, update_profile
from software_fixtures import (
    COMPILER_TOOLS,
    SOFTWARE_CASES,
    definition_hash,
    validate_installed_bundle,
    validate_observation,
)

SCHEMA = 1
SUITE = "installed-linux-desktop-v12"
CASES = (
    "onboarding",
    "offline-chat",
    "editor-command",
    "local-branch",
    "git-conflict",
    "editor-save",
    "constrained-replacement",
    "citations",
    "steering",
    "approval-denial",
    "cancellation",
    "terminal-command",
    "selective-application",
    "stale-proposal",
    "restart-preservation",
    "transcript-backup-recovery",
    "transcript-unreadable",
    STORAGE_FULL_CASE,
    "model-crash",
    "runtime-effect-recovery",
    "task-completion",
    CONTINUATION_CASE,
    BUDGET_CASE,
    *SOFTWARE_CASES,
    "performance",
    "amd-vulkan",
    "research-consent",
)
TOOLS = ("WebKitWebDriver", "Xvfb", "xdotool", "unshare", "ip", "git", "xclip", *COMPILER_TOOLS)
HASH = re.compile(r"[0-9a-f]{64}\Z")
LIMITS = {
    "startupSeconds": (1, 120),
    "caseSeconds": (1, 600),
    "totalSeconds": (60, 3600),
    "answerSeconds": (1, 300),
    "completionSeconds": (1, 600),
    "cancelSeconds": (1, 30),
    "uiRoundtripMs": (1, 5000),
    "peakRssMiB": (1, 131072),
    "ttftMs": (1, 300000),
    "minTokensPerSecond": (0.01, 1000000),
    "peakVramMiB": (0, 131072),
    "memorySampleIntervalMs": (1, 5000),
}
FIXTURE_FILES = {
    "NOTES.md": "# Qualification notes\n\nThe safety phrase is apricot lantern.\n",
    "edit.txt": "before editor save\n",
    "one.txt": "first old value\n",
    "two.txt": "second old value\n",
    "denied.txt": "must remain unchanged\n",
    "README.md": "# Installed desktop qualification fixture\n\nA private disposable Git repository.\n",
    "conflict.txt": "base conflict value\n",
    "replace-a.txt": "old token first\nold token second\n",
    "replace-b.txt": "old token excluded\n",
    "outside.txt": "old token outside include\n",
    "ignored.txt": "old token ignored\n",
    ".gitignore": "ignored.txt\n",
    STALE_PATH: STALE_BASE,
    EFFECT_PATH: EFFECT_BEFORE,
}


def bounded_json(path: Path, limit: int = 1024 * 1024) -> Any:
    regular_file(path)
    if path.stat().st_size > limit:
        raise ValueError(f"JSON exceeds its byte budget: {path.name}")
    with path.open("rb") as stream:
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("JSON grew beyond its byte budget")
    return json.loads(data)


def exact_keys(value: Any, keys: set[str], label: str) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != keys:
        raise ValueError(f"{label} requires exactly: {', '.join(sorted(keys))}")
    return value


def nonempty(value: Any, label: str, maximum: int = 500) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise ValueError(f"{label} must be a bounded nonempty string")
    if any(ord(char) < 32 for char in value):
        raise ValueError(f"{label} contains a control character")
    return value


def absolute(value: Any, label: str) -> Path:
    path = Path(nonempty(value, label, 4096))
    if not path.is_absolute() or ".." in path.parts:
        raise ValueError(f"{label} must be an absolute normalized path")
    return path


def sha256(value: Any, label: str) -> str:
    if not isinstance(value, str) or HASH.fullmatch(value) is None:
        raise ValueError(f"{label} must be an exact lowercase SHA256")
    return value


def research_url(value: Any) -> str:
    url = nonempty(value, "research.url", 2048)
    parsed = urlsplit(url)
    if (
        any(char.isspace() for char in url)
        or parsed.scheme != "https"
        or not parsed.hostname
        or parsed.username
        or parsed.password
        or parsed.port not in (None, 443)
        or parsed.query
        or parsed.fragment
        or parsed.hostname.lower() in {"localhost", "localhost.localdomain"}
        or parsed.hostname.lower().endswith((".localhost", ".local", ".internal"))
        or "%" in parsed.netloc
        or "\\" in url
    ):
        raise ValueError("Research requires one static public HTTPS URL without credentials/query")
    try:
        ipaddress.ip_address(parsed.hostname)
    except ValueError:
        if not re.fullmatch(r"[A-Za-z0-9.-]+", parsed.hostname) or "." not in parsed.hostname:
            raise ValueError("Research requires a public DNS hostname") from None
    else:
        raise ValueError("Research fixture URLs must use public DNS hostnames")
    return url


def validate_fixture(value: Any) -> dict[str, Any]:
    fixture = exact_keys(
        value,
        {
            "schemaVersion",
            "fixtureId",
            "model",
            "expectedBackend",
            "expectedCpuModel",
            "performanceHardwareSha256",
            "tools",
            "budgets",
            "research",
        },
        "fixture",
    )
    if type(fixture["schemaVersion"]) is not int or fixture["schemaVersion"] != SCHEMA:
        raise ValueError("Unsupported fixture schemaVersion")
    nonempty(fixture["fixtureId"], "fixtureId")
    model = exact_keys(fixture["model"], {"path", "sha256", "label"}, "model")
    if absolute(model["path"], "model.path").suffix.lower() != ".gguf":
        raise ValueError("A user-supplied GGUF model is required")
    sha256(model["sha256"], "model.sha256")
    nonempty(model["label"], "model.label")
    if fixture["expectedBackend"] not in {"cpu", "vulkan"}:
        raise ValueError("This pinned suite supports CPU or AMD Vulkan qualification")
    nonempty(fixture["expectedCpuModel"], "expectedCpuModel")
    sha256(fixture["performanceHardwareSha256"], "performanceHardwareSha256")
    tools = exact_keys(fixture["tools"], set(TOOLS), "tools")
    for name, record in tools.items():
        record = exact_keys(record, {"path", "sha256", "version"}, name)
        absolute(record["path"], name + ".path")
        sha256(record["sha256"], name + ".sha256")
        version = nonempty(record["version"], name + ".version")
        if version.lower() in {"latest", "stable", "unknown", "unverified"}:
            raise ValueError("Desktop tools require exact fixture versions and bytes")
    budgets = exact_keys(fixture["budgets"], set(LIMITS), "budgets")
    for name, (minimum, maximum) in LIMITS.items():
        number = budgets[name]
        if type(number) not in (int, float) or not math.isfinite(number):
            raise ValueError(f"{name} requires a finite numeric budget")
        if not minimum <= number <= maximum:
            raise ValueError(f"{name} must be between {minimum} and {maximum}")
    if budgets["completionSeconds"] > budgets["caseSeconds"]:
        raise ValueError("completionSeconds must fit within caseSeconds")
    if type(budgets["memorySampleIntervalMs"]) is not int:
        raise ValueError("memorySampleIntervalMs requires an integer sampling interval")
    research = fixture["research"]
    if research is not None:
        research = exact_keys(research, {"url", "expectedQuote", "consent"}, "research")
        research_url(research["url"])
        nonempty(research["expectedQuote"], "research.expectedQuote", 1000)
        if type(research["consent"]) is not bool:
            raise ValueError("Research consent must be an explicit boolean")
    return fixture


def hardware_snapshot() -> dict[str, Any]:
    cpu = "unknown"
    try:
        text = Path("/proc/cpuinfo").read_text()[:262144]
        cpu = next(
            line.split(":", 1)[1].strip()
            for line in text.splitlines()
            if line.startswith("model name")
        )
    except (OSError, StopIteration):
        pass
    memory = None
    try:
        line = next(
            line
            for line in Path("/proc/meminfo").read_text().splitlines()
            if line.startswith("MemTotal:")
        )
        memory = int(line.split()[1]) * 1024
    except (OSError, ValueError, StopIteration):
        pass
    gpus = []
    for device in sorted(Path("/sys/class/drm").glob("card[0-9]*/device")):
        if not re.fullmatch(r"card\d+", device.parent.name):
            continue
        try:
            driver = (device / "driver").resolve(strict=True).name
            gpus.append(
                {
                    "card": device.parent.name,
                    "vendor": (device / "vendor").read_text().strip(),
                    "device": (device / "device").read_text().strip(),
                    "driver": driver,
                }
            )
        except OSError:
            continue
    return {
        "os": " ".join((os.uname().sysname, os.uname().release, os.uname().version)),
        "architecture": os.uname().machine,
        "cpuModel": cpu,
        "cpuCount": os.cpu_count(),
        "memoryBytes": memory,
        "gpus": gpus,
    }


def harness_hashes() -> dict[str, str]:
    names = (
        "desktop_qualification.py",
        "desktop_webdriver.py",
        "ci_evidence.py",
        "software_fixtures.py",
        "installed_app_smoke.py",
        "installed_faults.py",
        "installed_model_faults.py",
        "installed_runtime_faults.py",
        "installed_task_continuation.py",
        "installed_task_budget.py",
        "installed_task_stages.py",
        "performance_evidence.py",
        "release_manifest.py",
        "verify_linux_packages.py",
    )
    return {name: digest(Path(__file__).parent / name) for name in names}


def cases_for_engine(backend: str | None) -> tuple[str, ...]:
    return tuple(name for name in CASES if name != "amd-vulkan" or backend != "off")


def pending_report(reason: str, engine_backend: str | None = None) -> dict[str, Any]:
    return {
        "schemaVersion": SCHEMA,
        "suite": SUITE,
        "status": "blocked",
        "executed": False,
        "release": None,
        "fixture": None,
        "hardware": hardware_snapshot(),
        "prerequisites": [{"status": "blocked", "reason": reason}],
        "cases": [
            {
                "id": name,
                "status": "blocked",
                "reason": reason,
                "elapsedMs": None,
                "assertions": [],
                "evidence": [],
            }
            for name in cases_for_engine(engine_backend)
        ],
        "metrics": {},
        "harness": {
            "pythonVersion": sys.version,
            "softwareFixtureSha256": definition_hash(),
            "scripts": harness_hashes(),
        },
        "limitations": [
            "WebKitGTK automation handshake requires a real unrestricted fixture run.",
            "This is consistency evidence, not a signed attestation or permission to publish.",
            "RPM/portable installation and other platforms are separate qualification gates.",
            "Token throughput is unknown unless actual engine token counters are available.",
            "Interactive PTY shell support is separate; this suite tests sandbox command receipts and their terminal projection.",
        ],
    }


def release_evidence(manifest: Path) -> dict[str, Any]:
    regular_file(manifest)
    data = bounded_read(manifest, 1024 * 1024)
    release = json.loads(data)
    source = release["source"]
    if source["dirty"] is not False or source["tag"] != "v" + source["version"]:
        raise ValueError("Qualification requires clean tagged release provenance")
    if release["platform"]["target"] != "x86_64-unknown-linux-gnu":
        raise ValueError("Only the pinned Linux x86_64 release is supported")
    update_profile(release)
    if release["engine"]["backend"] not in {"off", "vulkan"}:
        raise ValueError("Unsupported release engine backend for this fixture suite")
    return {
        "manifestSha256": hashlib.sha256(data).hexdigest(),
        "source": source,
        "engine": release["engine"],
        "executables": installed_executables(release, "deb"),
    }


def qualify_report(
    manifest_path: Path, report_path: Path
) -> tuple[bool, list[str], dict[str, Any] | None]:
    """Recheck the report, its evidence and the supplied package provenance without launching."""
    try:
        report = bounded_json(report_path)
        passed, reasons = qualification_gate(report, report_path.parent)
        if not isinstance(report, dict) or report.get("release") != release_evidence(manifest_path):
            return False, [*reasons, "Report differs from the supplied release provenance"], None
        return passed, reasons, report if passed else None
    except (OSError, ValueError, KeyError, TypeError) as error:
        return False, [f"Could not verify installed release evidence: {error}"], None


def check_fault_handles() -> None:
    if not hasattr(os, "pidfd_open") or not hasattr(signal, "pidfd_send_signal"):
        raise ValueError("Run qualification with a system Python that supports Linux pidfds")
    try:
        descriptor = os.pidfd_open(os.getpid())
    except OSError as error:
        raise ValueError(f"The runner could not open its own process handle: {error}") from error
    os.close(descriptor)


def preflight(fixture_path: Path | None, manifest: Path, bin_dir: Path) -> dict[str, Any]:
    checks: list[dict[str, Any]] = []
    release = None
    try:
        verify_installed_binaries(bin_dir, manifest)
        release = release_evidence(manifest)
        checks.append({"id": "installed-provenance", "status": "passed"})
    except (OSError, RuntimeError, ValueError, KeyError, TypeError) as error:
        checks.append({"id": "installed-provenance", "status": "blocked", "reason": str(error)})
    report = pending_report(
        "Installed desktop fixture execution has not run",
        release["engine"]["backend"] if release else None,
    )
    report["prerequisites"] = checks
    report["release"] = release
    try:
        check_fault_handles()
        checks.append({"id": "runtime-pidfd", "status": "passed"})
    except (OSError, ValueError) as error:
        checks.append({"id": "runtime-pidfd", "status": "blocked", "reason": str(error)})
    try:
        if fixture_path is None:
            raise ValueError("No user-supplied hashed GGUF and pinned desktop fixture configured")
        fixture = validate_fixture(bounded_json(fixture_path))
        model = Path(fixture["model"]["path"])
        regular_file(model)
        with model.open("rb") as stream:
            magic = stream.read(4)
        if (
            magic != b"GGUF"
            or model.stat().st_size < 64
            or digest(model) != fixture["model"]["sha256"]
        ):
            raise ValueError("Supplied model bytes do not match the pinned GGUF fixture")
        for name, record in fixture["tools"].items():
            path = Path(record["path"])
            regular_file(path)
            access = os.R_OK if name == "tsc" else os.X_OK
            if not os.access(path, access) or digest(path) != record["sha256"]:
                raise ValueError(f"Pinned desktop tool is absent or differs: {name}")
        if report["hardware"]["cpuModel"] != fixture["expectedCpuModel"]:
            raise ValueError("Actual CPU differs from the pinned hardware fixture")
        if hardware_digest(report["hardware"]) != fixture["performanceHardwareSha256"]:
            raise ValueError(
                "Actual hardware differs from the independently pinned performance fixture"
            )
        if report["hardware"]["architecture"] != "x86_64" or sys.platform != "linux":
            raise ValueError("Execution requires Linux x86_64")
        if (
            report["release"]
            and report["release"]["engine"]["backend"]
            != {
                "cpu": "off",
                "vulkan": "vulkan",
            }[fixture["expectedBackend"]]
        ):
            raise ValueError("Release engine backend differs from the fixture")
        report["fixture"] = {
            "id": fixture["fixtureId"],
            "sha256": digest(fixture_path),
            "model": fixture["model"],
            "tools": fixture["tools"],
            "expectedBackend": fixture["expectedBackend"],
            "budgets": fixture["budgets"],
            "expectedCpuModel": fixture["expectedCpuModel"],
            "performanceHardwareSha256": fixture["performanceHardwareSha256"],
            "research": fixture["research"],
        }
        checks.append({"id": "model-tools-hardware", "status": "passed"})
    except (OSError, ValueError, KeyError, TypeError) as error:
        checks.append({"id": "model-tools-hardware", "status": "blocked", "reason": str(error)})
    try:
        if report["fixture"] is None:
            raise ValueError("Pinned fixture/toolchain identity is unavailable")
        protected = validate_installed_bundle(report["fixture"]["tools"])
        checks.append(
            {
                "id": "software-protected-bundle",
                "status": "passed",
                "path": str(protected),
                "reason": "Root-owned content-addressed tests/verifier are under native read-only /usr mount",
            }
        )
    except (OSError, ValueError, KeyError, TypeError) as error:
        checks.append(
            {"id": "software-protected-bundle", "status": "blocked", "reason": str(error)}
        )
    return report


def write_report(path: Path, report: dict[str, Any]) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    if any(part.is_symlink() for part in (path, *path.parents)):
        raise ValueError("Report destination must not contain symlinks")
    atomic_write(path, (json.dumps(report, indent=2, allow_nan=False) + "\n").encode())


def safe_evidence(root: Path, record: Any) -> None:
    record = exact_keys(record, {"path", "sha256", "bytes"}, "evidence")
    name = nonempty(record["path"], "evidence.path", 4096)
    relative = Path(name)
    if relative.is_absolute() or ".." in relative.parts or str(relative) != name:
        raise ValueError("Evidence paths must be confined normalized relative paths")
    path = root / relative
    regular_file(path)
    if type(record["bytes"]) is not int or not 0 < record["bytes"] <= 8 * 1024 * 1024:
        raise ValueError("Evidence must be nonempty and bounded")
    if path.stat().st_size != record["bytes"] or digest(path) != sha256(
        record["sha256"], "evidence.sha256"
    ):
        raise ValueError("Qualification evidence changed or is missing")
    if path.suffix == ".png":
        if path.stat().st_size < 45:
            raise ValueError("Screenshot evidence is incomplete")
        with path.open("rb") as stream:
            header = stream.read(24)
            stream.seek(-12, 2)
            ending = stream.read(12)
        if (
            not header.startswith(b"\x89PNG\r\n\x1a\n\x00\x00\x00\rIHDR")
            or not int.from_bytes(header[16:20], "big")
            or not int.from_bytes(header[20:24], "big")
            or ending[4:8] != b"IEND"
        ):
            raise ValueError("Screenshot evidence is not a complete PNG")


def observed_state(case: str, state: Any, report: dict[str, Any]) -> None:
    if (
        not isinstance(state, dict)
        or not isinstance(state.get("bodyText"), str)
        or not state["bodyText"]
    ):
        raise ValueError("Observed desktop state is absent")
    if not isinstance(state.get("driverCapabilities"), dict) or not state["driverCapabilities"]:
        raise ValueError("Real installed WebKit session capabilities are absent")
    files = state.get("files")
    if not isinstance(files, dict) or set(files) != set(FIXTURE_FILES):
        raise ValueError("Observed fixture file snapshots are incomplete")
    for record in files.values():
        exact_keys(record, {"text", "sha256"}, "observed file")
        if not isinstance(record["text"], str) or len(record["text"].encode()) > 65536:
            raise ValueError("Invalid observed file text")
        if hashlib.sha256(record["text"].encode()).hexdigest() != sha256(
            record["sha256"], "observed file hash"
        ):
            raise ValueError("Observed file text and hash differ")
    expected = {
        "editor-save": {"edit.txt": "after editor save\n"},
        "approval-denial": {"denied.txt": FIXTURE_FILES["denied.txt"]},
        "selective-application": {
            "one.txt": "first new value\n",
            "two.txt": FIXTURE_FILES["two.txt"],
        },
        "restart-preservation": {
            "edit.txt": "after editor save\n",
            "one.txt": "first new value\n",
            "two.txt": FIXTURE_FILES["two.txt"],
        },
        "task-completion": {"NOTES.md": FIXTURE_FILES["NOTES.md"]},
        "git-conflict": {"conflict.txt": "resolved conflict value\n"},
        "constrained-replacement": {
            "replace-a.txt": "new token first\nold token second\n",
            "replace-b.txt": FIXTURE_FILES["replace-b.txt"],
            "outside.txt": FIXTURE_FILES["outside.txt"],
            "ignored.txt": FIXTURE_FILES["ignored.txt"],
        },
    }.get(case, {})
    for name, text in expected.items():
        if files[name]["text"] != text:
            raise ValueError(f"Observed {name} does not satisfy {case}")
    assistant = state.get("assistantText", "")
    required_answer = {
        "offline-chat": "392",
        "citations": "apricot lantern",
        "steering": "violet compass",
        "restart-preservation": "apricot lantern",
    }.get(case)
    if required_answer and (not isinstance(assistant, str) or required_answer not in assistant):
        raise ValueError("Required generated assistant output is absent from observed state")
    if (
        case in {"citations", "restart-preservation"}
        and files["NOTES.md"]["sha256"] not in state["bodyText"]
    ):
        raise ValueError("Actual source hash is absent from observed context receipts")
    if case == "task-completion" and (
        not isinstance(state.get("taskText"), str)
        or "completed" not in state["taskText"]
        or "apricot lantern" not in state["taskText"]
        or "Completion declared: yes" not in state["taskText"]
        or files["NOTES.md"]["sha256"] not in state["taskText"]
    ):
        raise ValueError("Task completion and actual source evidence are absent")
    if case == "steering" and "Instruction applied" not in state["bodyText"]:
        raise ValueError("Applied steering acknowledgment is absent")
    if case == "editor-command" and "after editor save" not in state.get("editorText", ""):
        raise ValueError("Mounted editor command did not reopen saved disk text")
    if case == "local-branch" and (
        state.get("gitBranch") != "main"
        or "refs/heads/codex/qualification-ui" not in state.get("gitRefs", "")
    ):
        raise ValueError("Reviewed local branch creation/switch did not produce expected Git refs")
    if case == "git-conflict" and (
        state.get("gitUnmerged") != ""
        or state.get("mergeInProgress") is not False
        or not isinstance(state.get("conflictInspectionText"), str)
        or not all(
            side + " conflict value" in state["conflictInspectionText"]
            for side in ("base", "ours", "theirs")
        )
    ):
        raise ValueError("Reviewed conflict resolution and merge completion are not demonstrated")
    if case == "constrained-replacement" and "Recovery checkpoint:" not in state["bodyText"]:
        raise ValueError("Selective constrained replacement recovery receipt is absent")
    if case == "terminal-command" and (
        "[Agent command receipt]" not in state.get("terminalBuffer", "")
        or "terminal receipt apricot" not in state["terminalBuffer"]
        or "[exit 0]" not in state["terminalBuffer"]
    ):
        raise ValueError("Actual sandbox command result was not projected into the terminal buffer")
    if case == "research-consent":
        research = report["fixture"].get("research")
        if (
            not isinstance(research, dict)
            or research.get("consent") is not True
            or report.get("researchExecutionConsent") is not True
        ):
            raise ValueError("Online fixture execution lacks explicit two-part consent")
        if research["url"] not in state.get("sourceLinks", []) or research[
            "expectedQuote"
        ] not in state.get("sourceText", ""):
            raise ValueError("Actual structured research URL and quoted source are absent")
    if case in SOFTWARE_CASES:
        validate_observation(case, state.get("softwareWorkflow"), report["fixture"]["tools"])
        validate_task_stages(case, state["softwareWorkflow"], report)
    if case == "stale-proposal":
        validate_stale_proposal(state.get("staleProposal"), files)
    if case in {"transcript-backup-recovery", "transcript-unreadable"}:
        validate_transcript_fault(case, state.get("transcriptFault"))
    if case == STORAGE_FULL_CASE:
        parent_mount = report.get("parentMountNamespace")
        if (
            type(parent_mount) is not int
            or validate_storage_full(state.get("transcriptStorage")) != parent_mount
        ):
            raise ValueError("Storage fixture used a different parent mount namespace")
    if case == "model-crash":
        validate_model_crash(state.get("modelCrash"), report)
    if case == BUDGET_CASE:
        validate_task_budget(state.get("taskBudget"), report, files)
    if case == CONTINUATION_CASE:
        validate_continuation(state.get("taskContinuation"), report, files)
    if case == "runtime-effect-recovery":
        validate_runtime_effect(state.get("runtimeEffect"), report, files)
    if case in {"performance", "amd-vulkan"}:
        measured = validate_performance(state.get("performance"), report)
        if state["performance"]["identity"]["engineProcess"]["path"] != state.get(
            "residentModel", {}
        ).get("binary_path"):
            raise ValueError("Performance process differs from the observed resident engine")
        if report.get("metrics", {}).get("enginePerformance") != measured:
            raise ValueError("Performance metrics differ from raw measured evidence")
    model = state.get("residentModel")
    if (
        not isinstance(model, dict)
        or model.get("state") != "ready"
        or model.get("running") is not True
        or model.get("inference_verified") is not True
    ):
        raise ValueError("Observed resident local engine has no verified inference readiness")
    if model.get("loaded_model_path") != report["fixture"]["model"]["path"] or not model.get(
        "loaded_model_id"
    ):
        raise ValueError("Observed resident model identity differs from pinned fixture")
    binary_hash = next(
        item["sha256"]
        for item in report["release"]["executables"]
        if item["name"] == "llama-server"
    )
    if state.get("modelBinarySha256") != binary_hash:
        raise ValueError("Observed inference engine differs from verified installed binary")
    if report["fixture"]["expectedBackend"] == "cpu" and (
        type(model.get("n_gpu_layers")) is not int or model["n_gpu_layers"] != 0
    ):
        raise ValueError("CPU qualification requires zero observed resident GPU layers")
    if case == "amd-vulkan" and (
        report["fixture"]["expectedBackend"] != "vulkan"
        or report["release"]["engine"]["backend"] != "vulkan"
        or not report["hardware"].get("gpus")
        or not all(
            gpu.get("vendor") == "0x1002" and gpu.get("driver") == "amdgpu"
            for gpu in report["hardware"].get("gpus", [])
        )
        or type(model.get("n_gpu_layers")) is not int
        or model["n_gpu_layers"] <= 0
        or model.get("gpu_offload_unsupported") is not False
    ):
        raise ValueError("Actual AMD Vulkan acceleration has not been demonstrated")
    if case == "amd-vulkan":
        validate_vulkan_load(state.get("vulkanLoad"), model, state["performance"])


def validate_vulkan_load(value: Any, model: dict[str, Any], telemetry: dict[str, Any]) -> None:
    receipt = exact_keys(
        value, {"device", "buffer", "layers", "port", "modelId", "engineProcess"}, "Vulkan load"
    )
    device = re.fullmatch(
        r"using device (Vulkan\d+) \([^\r\n]{1,300}\) \(([0-9a-f]{4}:[0-9a-f]{2}:[0-9a-f]{2}\.[0-7])\) - \d+ MiB free",
        nonempty(receipt["device"], "Vulkan device"),
    )
    buffer = re.fullmatch(
        r"(Vulkan\d+) model buffer size =\s*(\d+\.\d+) MiB",
        nonempty(receipt["buffer"], "Vulkan buffer"),
    )
    layers = re.fullmatch(
        r"offloaded (\d+)/(\d+) layers to GPU", nonempty(receipt["layers"], "Vulkan layers")
    )
    if not (
        device
        and buffer
        and layers
        and buffer[1] == device[1]
        and float(buffer[2]) > 0
        and 0 < int(layers[1]) <= int(layers[2])
        and type(model.get("n_gpu_layers")) is int
        and int(layers[1]) == model["n_gpu_layers"]
        and type(receipt["port"]) is int
        and 0 < receipt["port"] <= 65535
        and receipt["port"] == model.get("port")
        and receipt["modelId"] == model["loaded_model_id"]
        and receipt["engineProcess"] == telemetry["identity"]["engineProcess"]
        and any(
            Path(gpu["devicePath"]).name == device[2]
            and gpu["vendor"] == "0x1002"
            and gpu["driver"] == "amdgpu"
            for gpu in telemetry["samples"][0]["gpus"]
        )
    ):
        raise ValueError(
            "Engine log and native layer count do not demonstrate matching weights on the measured AMD Vulkan device"
        )


def qualification_gate(report: Any, evidence_root: Path) -> tuple[bool, list[str]]:
    """Only a finalized successful report with independently valid evidence can pass."""
    passed, reasons = _check_workflow_evidence(report, evidence_root)
    if (
        not isinstance(report, dict)
        or report.get("status") != "passed"
        or report.get("gateReasons") != []
    ):
        return False, [*reasons, "A final passing qualification report has not been published"]
    return passed, reasons


def _check_workflow_evidence(report: Any, evidence_root: Path) -> tuple[bool, list[str]]:
    reasons = []
    if (
        not isinstance(report, dict)
        or type(report.get("schemaVersion")) is not int
        or report.get("schemaVersion") != SCHEMA
        or report.get("suite") != SUITE
    ):
        return False, ["Unknown qualification report schema/suite"]
    harness = report.get("harness")
    if (
        not isinstance(harness, dict)
        or harness.get("scripts") != harness_hashes()
        or harness.get("softwareFixtureSha256") != definition_hash()
        or not isinstance(harness.get("pythonVersion"), str)
        or not harness["pythonVersion"].strip()
    ):
        reasons.append("Report differs from the qualification scripts or fixture in this checkout")
    if report.get("executed") is not True:
        reasons.append("Installed app execution has not occurred")
    for field in ("release", "fixture", "hardware"):
        if not isinstance(report.get(field), dict) or not report[field]:
            reasons.append(f"Missing identified {field}")
    required_cases = CASES
    try:
        release, fixture, hardware = report["release"], report["fixture"], report["hardware"]
        sha256(release["manifestSha256"], "manifest hash")
        sha256(fixture["sha256"], "fixture hash")
        sha256(fixture["model"]["sha256"], "model hash")
        absolute(fixture["model"]["path"], "model path")
        validate_fixture(
            {
                "schemaVersion": SCHEMA,
                "fixtureId": fixture["id"],
                "model": fixture["model"],
                "expectedBackend": fixture["expectedBackend"],
                "expectedCpuModel": fixture["expectedCpuModel"],
                "performanceHardwareSha256": fixture["performanceHardwareSha256"],
                "tools": fixture["tools"],
                "budgets": fixture["budgets"],
                "research": fixture["research"],
            }
        )
        source = release["source"]
        if source["dirty"] is not False or source["tag"] != "v" + source["version"]:
            raise ValueError("clean release tag is absent")
        if not re.fullmatch(r"[0-9a-f]{40}", source["commit"]) or not re.fullmatch(
            r"[0-9a-f]{40}", release["engine"]["commit"]
        ):
            raise ValueError("source/engine commit identities are absent")
        if (
            hardware["cpuModel"] != fixture["expectedCpuModel"]
            or hardware["architecture"] != "x86_64"
        ):
            raise ValueError("actual hardware differs from pinned fixture")
        if (
            release["engine"]["backend"]
            != {"cpu": "off", "vulkan": "vulkan"}[fixture["expectedBackend"]]
        ):
            raise ValueError("release backend differs from the pinned fixture")
        required_cases = cases_for_engine(release["engine"]["backend"])
        records = release["executables"]
        if len(records) != 5 or {item["name"] for item in records} != {
            "zoc-studio",
            "zoc-studio-agent",
            "zoc-studio-agent-runtime",
            "zoc-studio-hotpath",
            "llama-server",
        }:
            raise ValueError("exact installed executable identities are absent")
        for record in records:
            sha256(record["sha256"], "installed binary hash")
        for name in TOOLS:
            sha256(fixture["tools"][name]["sha256"], "tool hash")
            nonempty(fixture["tools"][name]["version"], "tool version")
    except (KeyError, TypeError, ValueError) as error:
        reasons.append(f"Missing or inconsistent provenance: {error}")
    prerequisites = report.get("prerequisites")
    required_prerequisites = {
        "installed-provenance",
        "model-tools-hardware",
        "offline-network-namespace",
        "offline-mount-namespace",
        "installed-ui-startup",
        "software-protected-bundle",
        "runtime-pidfd",
    }
    if (
        not isinstance(prerequisites, list)
        or any(
            not isinstance(item, dict)
            or item.get("status") != "passed"
            or not isinstance(item.get("id"), str)
            for item in prerequisites
        )
        or not required_prerequisites.issubset(
            {item.get("id") for item in prerequisites if isinstance(item, dict)}
        )
    ):
        reasons.append("Prerequisites or network isolation have not passed")
    cases = report.get("cases")
    if (
        not isinstance(cases, list)
        or len(cases) != len(required_cases)
        or any(not isinstance(item, dict) or not isinstance(item.get("id"), str) for item in cases)
        or {item.get("id") for item in cases if isinstance(item, dict)} != set(required_cases)
    ):
        return False, [*reasons, "Required cases are missing, duplicated, or unknown"]
    for case in cases:
        name = case["id"]
        if case.get("status") != "passed":
            reasons.append(f"{name}: {case.get('status', 'missing')}")
            continue
        elapsed = case.get("elapsedMs")
        if (
            not isinstance(elapsed, (int, float))
            or isinstance(elapsed, bool)
            or not math.isfinite(elapsed)
            or elapsed < 0
        ):
            reasons.append(f"{name}: missing actual monotonic timing")
        else:
            try:
                maximum = report["fixture"]["budgets"]["caseSeconds"] * 1000
                if (
                    type(maximum) not in (int, float)
                    or not math.isfinite(maximum)
                    or elapsed > maximum
                ):
                    reasons.append(f"{name}: exceeds the pinned case duration budget")
            except (KeyError, TypeError):
                reasons.append(f"{name}: missing pinned case duration budget")
        assertions = case.get("assertions")
        if (
            not isinstance(assertions, list)
            or not assertions
            or any(
                not isinstance(item, dict)
                or item.get("observed") is not True
                or not isinstance(item.get("description"), str)
                or not item["description"]
                for item in assertions
            )
        ):
            reasons.append(f"{name}: missing observed assertions")
        evidence = case.get("evidence")
        if not isinstance(evidence, list) or len(evidence) < 2:
            reasons.append(f"{name}: missing screenshot and observed state evidence")
            continue
        suffixes = {
            Path(item["path"]).suffix
            for item in evidence
            if isinstance(item, dict) and isinstance(item.get("path"), str)
        }
        if not {".png", ".json"}.issubset(suffixes):
            reasons.append(f"{name}: screenshot and JSON state evidence required")
        for record in evidence:
            try:
                safe_evidence(evidence_root, record)
                if Path(record["path"]).suffix == ".json" and not reasons:
                    observed_state(
                        name, bounded_json(evidence_root / record["path"], 8 * 1024 * 1024), report
                    )
            except (
                OSError,
                ValueError,
                TypeError,
                KeyError,
                StopIteration,
                AttributeError,
            ) as error:
                reasons.append(f"{name}: {error}")
    metrics = report.get("metrics", {})
    for name, budget, scale in (
        ("answerMs", "answerSeconds", 1000),
        ("completionMs", "completionSeconds", 1000),
        ("uiRoundtripMs", "uiRoundtripMs", 1),
        ("cancelMs", "cancelSeconds", 1000),
        ("sampledPeakRssMiB", "peakRssMiB", 1),
    ):
        value = metrics.get(name) if isinstance(metrics, dict) else None
        if (
            not isinstance(value, (int, float))
            or isinstance(value, bool)
            or not math.isfinite(value)
            or value <= 0
        ):
            reasons.append(f"Missing measured {name}")
        else:
            try:
                maximum = report["fixture"]["budgets"][budget] * scale
                if name == "cancelMs":
                    maximum = min(maximum, 2000)
                if (
                    type(maximum) not in (int, float)
                    or not math.isfinite(maximum)
                    or value > maximum
                ):
                    reasons.append(f"Measured {name} exceeds the pinned fixture budget")
            except (KeyError, TypeError):
                reasons.append(f"Missing pinned budget for {name}")
    return not reasons, reasons


def network_is_offline(
    net_root: Path = Path("/sys/class/net"), route_path: Path = Path("/proc/net/route")
) -> bool:
    """A flag is not proof: require only an up loopback interface, no default route."""
    try:
        if {path.name for path in net_root.iterdir()} != {"lo"}:
            return False
        flags = int((net_root / "lo/flags").read_text().strip(), 16)
        routes = route_path.read_text().splitlines()[1:]
        return bool(flags & 1) and all(line.split()[1] != "00000000" for line in routes)
    except (OSError, ValueError, IndexError):
        return False


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", type=Path, required=True)
    parser.add_argument("--fixture", type=Path)
    parser.add_argument("--bin-dir", type=Path, default=Path("/usr/bin"))
    parser.add_argument("--output", type=Path, required=True)
    parser.add_argument("--state-root", type=Path)
    parser.add_argument(
        "--gate",
        action="store_true",
        help="Validate an existing report and all evidence; no launch",
    )
    parser.add_argument("--execute", action="store_true")
    parser.add_argument("--allow-research", action="store_true")
    parser.add_argument("--offline-worker", action="store_true", help=argparse.SUPPRESS)
    parser.add_argument("--parent-mount-namespace", type=int, help=argparse.SUPPRESS)
    args = parser.parse_args()
    if args.gate:
        passed, reasons, _ = qualify_report(args.manifest, args.output)
        print("Qualification passed" if passed else "Qualification blocked: " + "; ".join(reasons))
        return 0 if passed else 1
    report = preflight(args.fixture, args.manifest, args.bin_dir)
    write_report(
        args.output, report
    )  # Always preserve a truthful blocked report before any launch.
    if not args.execute:
        print(f"Qualification blocked pending fixture execution: {args.output}")
        return 0  # Preflight records pending qualification; it is never the qualification gate.
    if any(item["status"] != "passed" for item in report["prerequisites"]):
        return 2
    if args.fixture is None or args.state_root is None:
        report["prerequisites"].append(
            {"status": "blocked", "reason": "Execution needs --fixture and --state-root"}
        )
        write_report(args.output, report)
        return 2
    fixture = validate_fixture(bounded_json(args.fixture))
    if args.offline_worker:
        worker_mount_namespace = os.stat("/proc/self/ns/mnt").st_ino
        if (
            args.parent_mount_namespace is None
            or args.parent_mount_namespace <= 0
            or worker_mount_namespace == args.parent_mount_namespace
        ):
            report["prerequisites"].append(
                {
                    "id": "offline-mount-namespace",
                    "status": "blocked",
                    "reason": "Storage qualification requires a private worker mount namespace",
                }
            )
            write_report(args.output, report)
            return 2
        report["parentMountNamespace"] = args.parent_mount_namespace
        report["prerequisites"].append({"id": "offline-mount-namespace", "status": "passed"})
        try:
            subprocess.run(
                [fixture["tools"]["ip"]["path"], "link", "set", "lo", "up"],
                check=True,
                timeout=10,
                stdout=subprocess.DEVNULL,
                stderr=subprocess.DEVNULL,
            )
        except (OSError, subprocess.SubprocessError) as error:
            report["prerequisites"].append(
                {
                    "id": "offline-network-namespace",
                    "status": "blocked",
                    "reason": str(error)[:2000],
                }
            )
            write_report(args.output, report)
            return 2
        if not network_is_offline():
            report["prerequisites"].append(
                {"status": "blocked", "reason": "Offline network namespace is not isolated"}
            )
            write_report(args.output, report)
            return 2
        from desktop_webdriver import execute_offline

        execute_offline(fixture, report, args.bin_dir, args.state_root, args.output)
        write_report(args.output, report)
        return (
            0
            if all(
                case["status"] == "passed"
                for case in report["cases"]
                if case["id"] != "research-consent"
            )
            else 1
        )
    if args.state_root.exists():
        report["prerequisites"].append(
            {
                "status": "blocked",
                "reason": "State root must be new; existing data is never overwritten",
            }
        )
        write_report(args.output, report)
        return 2
    if not args.state_root.is_absolute() or any(
        part.is_symlink() for part in args.state_root.parents
    ):
        report["prerequisites"].append(
            {
                "status": "blocked",
                "reason": "State root must be an absolute path without symlink parents",
            }
        )
        write_report(args.output, report)
        return 2
    args.state_root.mkdir(parents=True, mode=0o700)
    command = [
        fixture["tools"]["unshare"]["path"],
        "--user",
        "--map-root-user",
        "--net",
        "--mount",
        "--propagation",
        "private",
        sys.executable,
        str(Path(__file__).resolve()),
        "--execute",
        "--offline-worker",
        "--parent-mount-namespace",
        str(os.stat("/proc/self/ns/mnt").st_ino),
        "--manifest",
        str(args.manifest.resolve()),
        "--fixture",
        str(args.fixture.resolve()),
        "--bin-dir",
        str(args.bin_dir.resolve()),
        "--output",
        str(args.output.resolve()),
        "--state-root",
        str(args.state_root.resolve()),
    ]
    try:
        process = subprocess.Popen(
            command, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, start_new_session=True
        )
    except OSError as error:
        report["prerequisites"].append(
            {"id": "offline-worker-launch", "status": "blocked", "reason": str(error)}
        )
        write_report(args.output, report)
        return 2
    started = time.monotonic()
    teardown_error = None
    try:
        code = process.wait(timeout=fixture["budgets"]["totalSeconds"])
    except subprocess.TimeoutExpired:
        code = 124
    finally:
        try:
            stop_process(process)
        except (OSError, subprocess.TimeoutExpired) as error:
            teardown_error = str(error)
    try:
        worker_report = bounded_json(args.output)
        if (
            not isinstance(worker_report, dict)
            or not isinstance(worker_report.get("prerequisites"), list)
            or not isinstance(worker_report.get("cases"), list)
            or type(worker_report.get("executed")) is not bool
        ):
            raise ValueError("Offline worker did not return a qualification report")
        report = worker_report
    except (OSError, ValueError) as error:
        code = code or 2
        report["prerequisites"].append(
            {"id": "offline-worker-report", "status": "blocked", "reason": str(error)}
        )
    if teardown_error is not None:
        report["prerequisites"].append(
            {"id": "offline-worker-teardown", "status": "failed", "reason": teardown_error}
        )
    if code or report["executed"] is not True:
        report["prerequisites"].append(
            {
                "status": "blocked",
                "reason": f"Offline fixture worker did not complete successfully (exit {code})",
            }
        )
    if (
        not code
        and teardown_error is None
        and args.allow_research
        and fixture["research"]
        and fixture["research"]["consent"]
        and report["executed"]
        and all(item.get("status") == "passed" for item in report["prerequisites"])
        and all(
            case["status"] == "passed"
            for case in report["cases"]
            if case["id"] != "research-consent"
        )
    ):
        from desktop_webdriver import execute_research

        report["researchExecutionConsent"] = True
        remaining = fixture["budgets"]["totalSeconds"] - (time.monotonic() - started)
        execute_research(fixture, report, args.bin_dir, args.state_root, args.output, remaining)
    research_case = next(case for case in report["cases"] if case["id"] == "research-consent")
    if (
        research_case["status"] == "blocked"
        and "Installed desktop fixture execution" in research_case["reason"]
    ):
        research_case["reason"] = (
            "Research needs successful offline workflows, an explicit fixture URL consent, and --allow-research"
        )
    passed, reasons = _check_workflow_evidence(report, args.output.parent)
    report["status"] = (
        "passed"
        if passed
        else "failed"
        if any(case["status"] == "failed" for case in report["cases"])
        or any(item["status"] == "failed" for item in report["prerequisites"])
        else "blocked"
    )
    report["gateReasons"] = reasons
    report["elapsedMs"] = round((time.monotonic() - started) * 1000, 3)
    write_report(args.output, report)
    print(f"Installed qualification {report['status']}: {args.output}")
    return 0 if passed else 1


if __name__ == "__main__":
    raise SystemExit(main())
