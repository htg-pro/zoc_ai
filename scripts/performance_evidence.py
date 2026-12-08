"""Passive Linux performance telemetry and socket-free consistency validation.

RSS is a sampled sum (shared pages can be counted more than once). AMD VRAM is
device-global, including other processes. Neither is an exact physical peak.
Provider request timestamps establish first-output latency and whole-request
throughput using provider token totals. UI text/chunk/character counts cannot.
"""

from __future__ import annotations

import hashlib
import json
import math
import os
import re
import stat
import threading
import time
from pathlib import Path
from typing import Any

SUITE = "installed-linux-performance-v1"
MAX_SAMPLES = 16_384
MAX_PROCESSES = 32_768
MAX_OUTPUT_TOKENS = 10_000_000
HASH = re.compile(r"[0-9a-f]{64}\Z")
SCOPE = {"ram": "process-tree-rss-sum", "vram": "device-global-amdgpu"}


def memory_scope(report: dict[str, Any]) -> dict[str, str]:
    backend = report["fixture"]["expectedBackend"]
    if report["release"]["engine"]["backend"] != ("off" if backend == "cpu" else backend):
        raise ValueError("Performance backend differs from the pinned release")
    if backend == "cpu":
        if (
            type(report["residentModel"].get("n_gpu_layers")) is not int
            or report["residentModel"]["n_gpu_layers"] != 0
        ):
            raise ValueError("CPU performance requires zero resident GPU layers")
        return {"ram": SCOPE["ram"], "vram": "not-applicable-cpu"}
    if backend != "vulkan":
        raise ValueError("Unsupported performance backend")
    return SCOPE.copy()


def hardware_digest(hardware: dict[str, Any]) -> str:
    return hashlib.sha256(
        json.dumps(hardware, sort_keys=True, allow_nan=False, separators=(",", ":")).encode()
    ).hexdigest()


def integer(value: Any, label: str, minimum: int = 1, maximum: int = 2**63 - 1) -> int:
    if type(value) is not int or not minimum <= value <= maximum:
        raise ValueError(f"Invalid measured {label}")
    return value


def fields(value: Any, keys: set[str], label: str) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != keys:
        raise ValueError(f"Incomplete {label} evidence")
    return value


def bounded_read(path: Path, limit: int = 65_536) -> bytes:
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as stream:
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > limit:
            raise ValueError("Telemetry exceeds regular file bounds")
        data = stream.read(limit + 1)
    if len(data) > limit:
        raise ValueError("Telemetry grew beyond its byte bound")
    return data


def file_digest_and_identity(path: Path) -> tuple[str, os.stat_result]:
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    hasher = hashlib.sha256()
    with os.fdopen(descriptor, "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > 64 * 1024**3:
            raise ValueError("Model/engine identity requires bounded regular bytes")
        size = 0
        while chunk := stream.read(1024 * 1024):
            size += len(chunk)
            if size > before.st_size:
                raise ValueError("Model/engine changed while hashing")
            hasher.update(chunk)
        after = os.fstat(stream.fileno())
    current = path.stat(follow_symlinks=False)

    def identity(item: os.stat_result) -> tuple[int, int, int, int, int]:
        return item.st_dev, item.st_ino, item.st_size, item.st_mtime_ns, item.st_ctime_ns

    if (
        size != before.st_size
        or identity(before) != identity(after)
        or identity(after) != identity(current)
    ):
        raise ValueError("Model/engine changed while hashing")
    return hasher.hexdigest(), current


def file_digest(path: Path) -> str:
    return file_digest_and_identity(path)[0]


def gpu_inventory(report: dict[str, Any]) -> list[dict[str, Any]]:
    gpus = report["hardware"]["gpus"]
    if not isinstance(gpus, list) or len(gpus) > 64:
        raise ValueError("GPU inventory must be bounded")
    cards = set()
    for gpu in gpus:
        gpu = fields(gpu, {"card", "vendor", "device", "driver"}, "hardware GPU")
        card = bounded_string(gpu["card"], "GPU card identity", 32)
        if re.fullmatch(r"card[0-9]+", card) is None or card in cards:
            raise ValueError("GPU inventory requires distinct card identities")
        cards.add(card)
    return gpus


def process_identity(proc: Path, pid: int) -> tuple[int, int]:
    raw = bounded_read(proc / str(pid) / "stat").decode()
    prefix, separator, tail = raw.rpartition(") ")
    if not separator or prefix.split(" (", 1)[0] != str(pid):
        raise ValueError("Malformed process identity")
    parts = tail.split()
    if len(parts) < 20:
        raise ValueError("Incomplete process identity")
    return integer(int(parts[1]), "parent PID", 0), integer(int(parts[19]), "process start ticks")


def expected_identity(report: dict[str, Any], engine: dict[str, Any]) -> dict[str, Any]:
    release, fixture = report["release"], report["fixture"]
    return {
        "manifestSha256": release["manifestSha256"],
        "model": fixture["model"],
        "engineCommit": release["engine"]["commit"],
        "backend": release["engine"]["backend"],
        "engineSha256": next(
            item["sha256"] for item in release["executables"] if item["name"] == "llama-server"
        ),
        "hardwareSha256": hardware_digest(report["hardware"]),
        "engineProcess": engine,
    }


def validate_budgets(budgets: dict[str, Any]) -> None:
    for name in (
        "ttftMs",
        "minTokensPerSecond",
        "peakRssMiB",
        "peakVramMiB",
        "memorySampleIntervalMs",
    ):
        value: Any = budgets.get(name)
        if (
            type(value) not in (int, float)
            or not math.isfinite(value)
            or value < (0 if name == "peakVramMiB" else 0.000001)
        ):
            raise ValueError("Performance requires finite independently pinned budgets")
    integer(budgets["memorySampleIntervalMs"], "sampling interval budget", 1, 5000)


def timestamp(value: Any, label: str, minimum: int = 1) -> int:
    if not isinstance(value, str) or re.fullmatch(r"[1-9][0-9]{0,18}", value) is None:
        raise ValueError(f"Invalid decimal-string measured {label}")
    return integer(int(value), label, minimum)


def bounded_string(value: Any, label: str, maximum: int) -> str:
    if not isinstance(value, str) or not value.strip() or len(value) > maximum:
        raise ValueError(f"Invalid measured {label}")
    return value


def inference_for_run(
    value: Any, scope: dict[str, str], *, expected_run_state: str = "completed"
) -> dict[str, Any]:
    response = fields(
        value,
        {"schemaVersion", "workspaceRoot", "runId", "sessionId", "state", "inferenceReceipts"},
        "selected run inference response",
    )
    if type(response["schemaVersion"]) is not int or response["schemaVersion"] != 1:
        raise ValueError("Unsupported selected run inference schema")
    if any(response[key] != scope[key] for key in ("runId", "sessionId", "workspaceRoot")):
        raise ValueError("Inference response differs from the mounted run scope")
    if response["state"] != expected_run_state:
        raise ValueError("Selected inference run ended in a different state")
    receipts = response["inferenceReceipts"]
    if not isinstance(receipts, list) or len(receipts) != 1 or not isinstance(receipts[0], dict):
        raise ValueError("Selected inference run requires exactly one actual provider request")
    return receipts[0]


def validate_inference(
    value: Any, report: dict[str, Any], *, allow_tool_output: bool = False
) -> tuple[dict[str, Any], int, int, int]:
    inference = fields(
        value,
        {"runId", "sessionId", "submittedAtNs", "runtimeProcess", "receipt"},
        "inference request",
    )
    bounded_string(inference["runId"], "run identity", 256)
    bounded_string(inference["sessionId"], "session identity", 256)
    runtime = fields(
        inference["runtimeProcess"], {"pid", "startTicks", "path", "sha256"}, "runtime process"
    )
    integer(runtime["pid"], "runtime PID")
    integer(runtime["startTicks"], "runtime start ticks")
    path = runtime["path"]
    if not isinstance(path, str) or not Path(path).is_absolute() or ".." in Path(path).parts:
        raise ValueError("Runtime executable path is absent")
    if Path(path).name != "zoc-studio-agent-runtime" or runtime["sha256"] != next(
        item["sha256"]
        for item in report["release"]["executables"]
        if item["name"] == "zoc-studio-agent-runtime"
    ):
        raise ValueError("Runtime process differs from installed release provenance")
    receipt = fields(
        inference["receipt"],
        {
            "requestId",
            "providerId",
            "modelId",
            "runtimePid",
            "clock",
            "clockId",
            "requestStartedNs",
            "firstOutputNs",
            "completedNs",
            "firstOutputKind",
            "outputTokens",
            "source",
            "status",
            "usageComplete",
            "providerResponseId",
            "finishReason",
            "error",
            "nativeTimings",
            "nativeTimingsUnavailableReason",
        },
        "runtime inference receipt",
    )
    bounded_string(receipt["requestId"], "provider request identity", 256)
    bounded_string(receipt["clockId"], "runtime clock identity", 256)
    if (
        receipt["source"] != "runtime-provider-usage"
        or receipt["clock"] != "linux-clock-monotonic-ns"
        or type(receipt["runtimePid"]) is not int
        or receipt["runtimePid"] != runtime["pid"]
        or receipt["providerId"] != "local-llamacpp"
        or receipt["modelId"] != report["residentModel"]["loaded_model_id"]
    ):
        raise ValueError("Inference receipt clock/provider/model/process identity differs")
    output_kinds = {"text", "reasoning"}
    if allow_tool_output:
        output_kinds.update(("tool-input", "tool-call"))
    if (
        receipt["status"] != "completed"
        or receipt["usageComplete"] is not True
        or receipt["error"] is not None
        or receipt["firstOutputKind"] not in output_kinds
    ):
        raise ValueError("Complete provider usage and nonempty output are required")
    integer(receipt["outputTokens"], "provider output token count", 1, MAX_OUTPUT_TOKENS)
    bounded_string(receipt["finishReason"], "provider finish reason", 128)
    if receipt["providerResponseId"] is not None:
        bounded_string(receipt["providerResponseId"], "provider response identity", 1024)
    submitted = timestamp(inference["submittedAtNs"], "fresh request submission")
    start = timestamp(receipt["requestStartedNs"], "request start", submitted)
    first = timestamp(receipt["firstOutputNs"], "first nonempty output", start)
    completion = timestamp(receipt["completedNs"], "completion", max(start + 1, first))
    native = receipt["nativeTimings"]
    reason = receipt["nativeTimingsUnavailableReason"]
    if native is None:
        bounded_string(reason, "native timing unavailability reason", 1024)
    else:
        bounded_string(receipt["providerResponseId"], "native provider response identity", 1024)
        native = fields(
            native,
            {"source", "promptTokens", "promptMs", "predictedTokens", "predictedMs"},
            "native timing",
        )
        if native["source"] != "llama-server-timings" or reason is not None:
            raise ValueError("Native timing source or availability is inconsistent")
        integer(native["promptTokens"], "native prompt token count", 0, MAX_OUTPUT_TOKENS)
        if (
            integer(native["predictedTokens"], "native predicted token count", 1, MAX_OUTPUT_TOKENS)
            != receipt["outputTokens"]
        ):
            raise ValueError("Native and provider generated token counts differ")
        for name in ("promptMs", "predictedMs"):
            measured = native[name]
            if (
                type(measured) not in (int, float)
                or not math.isfinite(measured)
                or measured < (0 if name == "promptMs" else 0.000001)
            ):
                raise ValueError("Native timing requires finite nonnegative durations")
        if native["promptMs"] + native["predictedMs"] > (completion - start) / 1_000_000:
            raise ValueError("Native timing duration exceeds the observed provider request")
    return receipt, start, first, completion


class LinuxSampler:
    """Read proc/sysfs only. No process launch, signalling, network or model inference."""

    def __init__(
        self,
        report: dict[str, Any],
        roots: list[int],
        engine_pid: int,
        engine_path: Path,
        *,
        proc: Path = Path("/proc"),
        drm: Path = Path("/sys/class/drm"),
        clock: Any = time.monotonic_ns,
    ) -> None:
        self.proc, self.drm, self.clock, self.report = proc, drm, clock, report
        if not roots or len(set(roots)) != len(roots) or len(roots) > 64:
            raise ValueError("Telemetry requires bounded distinct process roots")
        self.roots = {integer(pid, "root PID"): process_identity(proc, pid)[1] for pid in roots}
        model = report["fixture"]["model"]
        model_digest, self.model_identity = file_digest_and_identity(Path(model["path"]))
        if model_digest != model["sha256"]:
            raise ValueError("Telemetry model differs from pinned bytes")
        engine = {
            "pid": integer(engine_pid, "engine PID"),
            "startTicks": process_identity(proc, engine_pid)[1],
            "path": str(engine_path),
        }
        self.identity = expected_identity(report, engine)
        engine_digest, self.executable_identity = file_digest_and_identity(engine_path)
        if engine_digest != self.identity["engineSha256"]:
            raise ValueError("Telemetry engine differs from installed bytes")
        self.engine_path = engine_path
        self.scope = memory_scope(report)
        inventory = gpu_inventory(report)
        self.gpus = inventory if self.scope["vram"] != "not-applicable-cpu" else []
        validate_budgets(report["fixture"]["budgets"])
        self.interval_ms = max(1, report["fixture"]["budgets"]["memorySampleIntervalMs"] // 2)
        self.samples: list[dict[str, Any]] = []
        self.errors: list[str] = []
        self.runtime_process: dict[str, Any] | None = None
        self.lock = threading.Lock()
        self.sample(force=True)

    def bind_runtime(self, pid: int, path: Path) -> None:
        expected = next(
            item["sha256"]
            for item in self.report["release"]["executables"]
            if item["name"] == "zoc-studio-agent-runtime"
        )
        runtime_digest, runtime_identity = file_digest_and_identity(path)
        if path.name != "zoc-studio-agent-runtime" or runtime_digest != expected:
            raise ValueError("Runtime telemetry differs from installed release provenance")
        ticks = process_identity(self.proc, integer(pid, "runtime PID"))[1]
        if not self.samples or not any(
            item["pid"] == pid and item["startTicks"] == ticks
            for item in self.samples[0]["processes"]
        ):
            raise ValueError("Runtime was absent from the initial installed process tree")
        self.runtime_process = {
            "pid": pid,
            "startTicks": ticks,
            "path": str(path),
            "sha256": expected,
        }
        if os.readlink(self.proc / str(pid) / "exe") != str(path):
            raise ValueError("Runtime executable differs from pinned bytes")
        self.runtime_file_identity = runtime_identity

    def sample(self, *, force: bool = False) -> None:
        with self.lock:
            self._sample(force=force)

    def _sample(self, *, force: bool = False) -> None:
        started = integer(self.clock(), "monotonic clock")
        if (
            self.samples
            and not force
            and started - self.samples[-1]["atNs"] < self.interval_ms * 1_000_000
        ):
            return
        if len(self.samples) >= MAX_SAMPLES:
            if not self.errors:
                self.errors.append("Telemetry sample bound exceeded")
            return
        try:
            engine = self.identity["engineProcess"]
            if process_identity(self.proc, engine["pid"])[1] != engine["startTicks"]:
                raise ValueError("Engine PID was reused or restarted")
            if os.readlink(self.proc / str(engine["pid"]) / "exe") != str(self.engine_path):
                raise ValueError("Resident engine executable changed")
            runtime = self.runtime_process
            if runtime is not None:
                if process_identity(self.proc, runtime["pid"])[1] != runtime["startTicks"]:
                    raise ValueError("Runtime PID was reused or restarted")
                if os.readlink(self.proc / str(runtime["pid"]) / "exe") != runtime["path"]:
                    raise ValueError("Runtime executable changed")
            argv = bounded_read(self.proc / str(engine["pid"]) / "cmdline").split(b"\0")
            if self.identity["model"]["path"].encode() not in argv:
                raise ValueError("Resident engine command does not identify the pinned model")
            for path, original in (
                (self.engine_path, self.executable_identity),
                (Path(self.identity["model"]["path"]), self.model_identity),
                *(([(Path(runtime["path"]), self.runtime_file_identity)]) if runtime else []),
            ):
                current = path.stat(follow_symlinks=False)
                if (
                    current.st_dev,
                    current.st_ino,
                    current.st_size,
                    current.st_mtime_ns,
                    current.st_ctime_ns,
                ) != (
                    original.st_dev,
                    original.st_ino,
                    original.st_size,
                    original.st_mtime_ns,
                    original.st_ctime_ns,
                ):
                    raise ValueError("Pinned model/engine bytes changed after binding")
            identities = {}
            pid_count = 0
            for index, entry in enumerate(self.proc.iterdir()):
                if index >= MAX_PROCESSES + 4096:
                    raise ValueError("Process inventory exceeds its bound")
                if entry.name.isdigit():
                    pid_count += 1
                    if pid_count > MAX_PROCESSES:
                        raise ValueError("Process inventory exceeds its PID bound")
                    try:
                        identities[int(entry.name)] = process_identity(self.proc, int(entry.name))
                    except FileNotFoundError:
                        continue  # unrelated process disappeared before the selected tree was known
            selected = set(self.roots)
            for pid, ticks in self.roots.items():
                if identities.get(pid, (None, None))[1] != ticks:
                    raise ValueError("Telemetry root exited or PID was reused")
            while True:
                added = {
                    pid for pid, (parent, _) in identities.items() if parent in selected
                } - selected
                if not added:
                    break
                selected.update(added)
            if engine["pid"] not in selected or len(selected) > 4096:
                raise ValueError("Engine is absent from the bounded installed process tree")
            processes = []
            for pid in sorted(selected):
                ticks = identities[pid][1]
                lines = bounded_read(self.proc / str(pid) / "status").decode().splitlines()
                rss = [line.split() for line in lines if line.startswith("VmRSS:")]
                if len(rss) != 1 or len(rss[0]) != 3 or rss[0][2] != "kB":
                    raise ValueError("Process RSS is unavailable")
                processes.append(
                    {
                        "pid": pid,
                        "parentPid": identities[pid][0],
                        "startTicks": ticks,
                        "rssKiB": integer(int(rss[0][1]), "RSS", 0),
                    }
                )
                if process_identity(self.proc, pid)[1] != ticks:
                    raise ValueError("Process identity changed during sampling")
            gpus = []
            seen_devices = set()
            for gpu in self.gpus:
                if gpu["vendor"] != "0x1002" or gpu["driver"] != "amdgpu":
                    raise ValueError("VRAM telemetry requires identified AMD amdgpu devices")
                device = (self.drm / gpu["card"] / "device").resolve(strict=True)
                if device in seen_devices:
                    raise ValueError("GPU aliases would count the same device memory twice")
                seen_devices.add(device)
                if (
                    bounded_read(device / "vendor").decode().strip() != gpu["vendor"]
                    or bounded_read(device / "device").decode().strip() != gpu["device"]
                    or (device / "driver").resolve(strict=True).name != gpu["driver"]
                ):
                    raise ValueError("GPU device identity changed")
                total = integer(int(bounded_read(device / "mem_info_vram_total")), "VRAM total")
                used = integer(
                    int(bounded_read(device / "mem_info_vram_used")), "VRAM used", 0, total
                )
                gpus.append(
                    {**gpu, "devicePath": str(device), "totalBytes": total, "usedBytes": used}
                )
            finished = integer(self.clock(), "monotonic clock", started)
            self.samples.append(
                {"atNs": started, "finishedNs": finished, "processes": processes, "gpus": gpus}
            )
        except (OSError, ValueError, KeyError, StopIteration) as error:
            if len(self.errors) < 64:
                self.errors.append(str(error)[:500])

    def evidence(self, inference: dict[str, Any] | None = None) -> dict[str, Any]:
        return {
            "schemaVersion": 1,
            "suite": SUITE,
            "identity": self.identity,
            "scope": self.scope,
            "intervalMs": self.interval_ms,
            "samples": self.samples,
            "errors": self.errors,
            "inference": inference,
            "roots": [
                {"pid": pid, "startTicks": ticks} for pid, ticks in sorted(self.roots.items())
            ],
        }


def validate_performance(value: Any, report: dict[str, Any]) -> dict[str, float | None]:
    evidence = fields(
        value,
        {
            "schemaVersion",
            "suite",
            "identity",
            "scope",
            "intervalMs",
            "samples",
            "errors",
            "inference",
            "roots",
        },
        "performance",
    )
    if (
        type(evidence["schemaVersion"]) is not int
        or evidence["schemaVersion"] != 1
        or evidence["suite"] != SUITE
        or evidence["scope"] != memory_scope(report)
    ):
        raise ValueError("Unsupported performance schema/scope")
    hardware = report["hardware"]
    integer(hardware.get("memoryBytes"), "physical RAM")
    integer(hardware.get("cpuCount"), "CPU count")
    if hardware_digest(hardware) != report["fixture"]["performanceHardwareSha256"]:
        raise ValueError("Performance hardware differs from independently pinned fixture")
    identity = fields(
        evidence["identity"],
        {
            "manifestSha256",
            "model",
            "engineCommit",
            "backend",
            "engineSha256",
            "hardwareSha256",
            "engineProcess",
        },
        "performance identities",
    )
    engine = fields(identity["engineProcess"], {"pid", "startTicks", "path"}, "engine process")
    integer(engine["pid"], "engine PID")
    integer(engine["startTicks"], "engine start ticks")
    if (
        not isinstance(engine["path"], str)
        or not Path(engine["path"]).is_absolute()
        or ".." in Path(engine["path"]).parts
    ):
        raise ValueError("Engine executable path is absent")
    if identity != expected_identity(report, engine):
        raise ValueError("Performance model/engine/release/hardware identity differs")
    for name in ("manifestSha256", "engineSha256", "hardwareSha256"):
        if not isinstance(identity[name], str) or HASH.fullmatch(identity[name]) is None:
            raise ValueError("Performance requires exact pinned hashes")
    budgets = report["fixture"]["budgets"]
    validate_budgets(budgets)
    roots = evidence["roots"]
    if not isinstance(roots, list) or not 1 <= len(roots) <= 64:
        raise ValueError("Performance process roots are absent")
    root_ticks = {}
    for root in roots:
        root = fields(root, {"pid", "startTicks"}, "process root")
        pid = integer(root["pid"], "root PID")
        if pid in root_ticks:
            raise ValueError("Duplicate performance process root")
        root_ticks[pid] = integer(root["startTicks"], "root start ticks")
    interval = integer(evidence["intervalMs"], "sampling interval", 1, 5000)
    if interval > budgets["memorySampleIntervalMs"] or evidence["errors"] != []:
        raise ValueError("Performance sampling is incomplete or exceeded its interval budget")
    receipt, start, first, completion = validate_inference(evidence["inference"], report)
    runtime = evidence["inference"]["runtimeProcess"]
    samples = evidence["samples"]
    if not isinstance(samples, list) or not 2 <= len(samples) <= MAX_SAMPLES:
        raise ValueError("Bounded memory sampling coverage is absent")
    prior_at = prior_finished = 0
    gaps = []
    rss_peak = vram_peak = 0
    first_at = final_at = 0
    gpu_paths: dict[str, tuple[str, int]] = {}
    cpu = evidence["scope"]["vram"] == "not-applicable-cpu"
    inventory = gpu_inventory(report)
    expected_gpus = [] if cpu else inventory
    if not cpu and not expected_gpus:
        raise ValueError("Vulkan memory sampling requires identified AMD devices")
    for sample in samples:
        sample = fields(sample, {"atNs", "finishedNs", "processes", "gpus"}, "memory sample")
        at = integer(sample["atNs"], "ordered memory timestamp", max(prior_at + 1, prior_finished))
        finished = integer(sample["finishedNs"], "sample finish", at)
        if finished - at > budgets["memorySampleIntervalMs"] * 1_000_000:
            raise ValueError("Memory scan duration exceeds its coverage budget")
        if prior_at:
            gaps.append((at - prior_at) / 1_000_000)
        else:
            first_at = at
        prior_at = at
        prior_finished = finished
        final_at = at
        processes = sample["processes"]
        if not isinstance(processes, list) or not 1 <= len(processes) <= 4096:
            raise ValueError("Process-tree sample is incomplete")
        seen = set()
        rss = 0
        engine_seen = False
        runtime_seen = False
        for process in processes:
            process = fields(process, {"pid", "parentPid", "startTicks", "rssKiB"}, "process RSS")
            pid = integer(process["pid"], "sample PID")
            ticks = integer(process["startTicks"], "sample start ticks")
            if pid in seen:
                raise ValueError("Duplicate process RSS would inflate the sampled peak")
            seen.add(pid)
            integer(process["parentPid"], "parent PID", 0)
            if pid in root_ticks and ticks != root_ticks[pid]:
                raise ValueError("Performance root PID was reused")
            rss += integer(process["rssKiB"], "RSS", 0)
            if pid == engine["pid"]:
                if ticks != engine["startTicks"]:
                    raise ValueError("Engine PID changed during measurement")
                engine_seen = True
            if pid == runtime["pid"]:
                if ticks != runtime["startTicks"]:
                    raise ValueError("Runtime PID changed during measurement")
                runtime_seen = True
        if not engine_seen:
            raise ValueError("Memory sample did not include the pinned engine")
        if not runtime_seen:
            raise ValueError("Memory sample did not include the pinned runtime")
        if not set(root_ticks).issubset(seen):
            raise ValueError("Performance process root exited or is missing")
        reached = set(root_ticks)
        while True:
            added = {
                process["pid"] for process in processes if process["parentPid"] in reached
            } - reached
            if not added:
                break
            reached.update(added)
        if reached != seen:
            raise ValueError("RSS sample includes a process outside its identified trees")
        gpus = sample["gpus"]
        if not isinstance(gpus, list) or len(gpus) != len(expected_gpus):
            raise ValueError("GPU memory sample is incomplete")
        vram = 0
        sample_gpu_paths = set()
        for gpu, expected in zip(gpus, expected_gpus, strict=True):
            gpu = fields(
                gpu, set(expected) | {"devicePath", "totalBytes", "usedBytes"}, "GPU memory"
            )
            if (
                any(gpu[key] != expected[key] for key in expected)
                or gpu["vendor"] != "0x1002"
                or gpu["driver"] != "amdgpu"
            ):
                raise ValueError("GPU memory identity differs from pinned hardware")
            total = integer(gpu["totalBytes"], "VRAM total")
            vram += integer(gpu["usedBytes"], "VRAM used", 0, total)
            path = gpu["devicePath"]
            if (
                not isinstance(path, str)
                or not Path(path).is_absolute()
                or ".." in Path(path).parts
            ):
                raise ValueError("GPU device identity path is absent")
            if path in sample_gpu_paths:
                raise ValueError("GPU aliases would inflate sampled device-global VRAM")
            sample_gpu_paths.add(path)
            previous = gpu_paths.setdefault(gpu["card"], (path, total))
            if previous != (path, total):
                raise ValueError("GPU device or VRAM capacity changed during measurement")
        rss_peak = max(rss_peak, rss)
        vram_peak = max(vram_peak, vram)
    if first_at > start or final_at < completion or max(gaps) > budgets["memorySampleIntervalMs"]:
        raise ValueError(
            "Memory samples do not cover the provider request within the pinned gap budget"
        )
    measured: dict[str, float | None] = {
        "runtimeObservedTtftMs": (first - start) / 1_000_000,
        "runtimeObservedOutputTokensPerSecond": receipt["outputTokens"]
        * 1_000_000_000
        / (completion - start),
        "sampledPeakRamMiB": rss_peak / 1024,
        "sampledPeakVramMiB": None if cpu else vram_peak / 1024**2,
        "memoryMaxGapMs": max(gaps),
    }
    for name, budget in (
        ("runtimeObservedTtftMs", "ttftMs"),
        ("sampledPeakRamMiB", "peakRssMiB"),
        ("sampledPeakVramMiB", "peakVramMiB"),
    ):
        result = measured[name]
        if result is not None and result > budgets[budget]:
            raise ValueError(f"Measured {name} exceeds the pinned budget")
    native = receipt["nativeTimings"]
    if native is None:
        raise ValueError(
            "Native generation timing is unavailable: " + receipt["nativeTimingsUnavailableReason"]
        )
    rate = native["predictedTokens"] * 1000 / native["predictedMs"]
    measured["nativeGenerationTokensPerSecond"] = rate
    if rate < budgets["minTokensPerSecond"]:
        raise ValueError("Measured native generation throughput is below the pinned budget")
    return measured
