"""Synthetic proc/sysfs fixtures only; no app, model, telemetry service or socket launch."""

from __future__ import annotations

import copy
import hashlib
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import performance_evidence as performance


def process(proc: Path, pid: int, parent: int, ticks: int, rss: int = 512) -> None:
    directory = proc / str(pid)
    directory.mkdir(exist_ok=True)
    fields = ["S", str(parent), *(["0"] * 17), str(ticks)]
    (directory / "stat").write_text(f"{pid} (name with spaces and ) brackets) " + " ".join(fields))
    (directory / "status").write_text(f"Name:\tfixture\nVmRSS:\t{rss} kB\n")


def fixture(tmp_path: Path) -> tuple[performance.LinuxSampler, dict[str, Any], Path, Path]:
    proc, drm = tmp_path / "proc", tmp_path / "drm"
    proc.mkdir()
    drm.mkdir()
    model, engine = tmp_path / "model.gguf", tmp_path / "llama-server"
    runtime = tmp_path / "zoc-studio-agent-runtime"
    model.write_bytes(b"GGUF synthetic model bytes")
    engine.write_bytes(b"synthetic engine bytes")
    runtime.write_bytes(b"synthetic runtime bytes")
    process(proc, 10, 1, 100, 256)
    process(proc, 11, 10, 101)
    process(proc, 12, 10, 103, 256)
    process(proc, 20, 1, 102, 999)
    (proc / "11/exe").symlink_to(engine)
    (proc / "12/exe").symlink_to(runtime)
    (proc / "11/cmdline").write_bytes(
        str(engine).encode() + b"\0-m\0" + str(model).encode() + b"\0"
    )
    device = tmp_path / "devices/0000:01:00.0"
    device.mkdir(parents=True)
    driver = tmp_path / "drivers/amdgpu"
    driver.mkdir(parents=True)
    (device / "driver").symlink_to(driver)
    (device / "vendor").write_text("0x1002\n")
    (device / "device").write_text("0x1234\n")
    (device / "mem_info_vram_total").write_text(str(16 * 1024**2))
    (device / "mem_info_vram_used").write_text(str(8 * 1024**2))
    (drm / "card0").mkdir()
    (drm / "card0/device").symlink_to(device)
    hardware = {
        "architecture": "x86_64",
        "cpuModel": "Contract CPU",
        "cpuCount": 4,
        "memoryBytes": 8 * 1024**3,
        "os": "Contract Linux",
        "gpus": [{"card": "card0", "vendor": "0x1002", "device": "0x1234", "driver": "amdgpu"}],
    }
    report = {
        "hardware": hardware,
        "residentModel": {"loaded_model_id": "local:contract"},
        "fixture": {
            "expectedBackend": "vulkan",
            "model": {
                "path": str(model),
                "sha256": hashlib.sha256(model.read_bytes()).hexdigest(),
                "label": "Synthetic contract model",
            },
            "performanceHardwareSha256": performance.hardware_digest(hardware),
            "budgets": {
                "ttftMs": 200,
                "minTokensPerSecond": 5,
                "peakRssMiB": 1024,
                "peakVramMiB": 16,
                "memorySampleIntervalMs": 500,
            },
        },
        "release": {
            "manifestSha256": "a" * 64,
            "engine": {"commit": "b" * 40, "backend": "vulkan"},
            "executables": [
                {"name": "llama-server", "sha256": hashlib.sha256(engine.read_bytes()).hexdigest()},
                {
                    "name": "zoc-studio-agent-runtime",
                    "sha256": hashlib.sha256(runtime.read_bytes()).hexdigest(),
                },
            ],
        },
    }
    clock = iter([1_000_000_000, 1_000_000_010, 1_500_000_000, 1_500_000_010])
    sampler = performance.LinuxSampler(
        report, [10], 11, engine, proc=proc, drm=drm, clock=lambda: next(clock)
    )
    sampler.bind_runtime(12, runtime)
    sampler.sample(force=True)
    assert sampler.errors == []
    return sampler, report, proc, device


def receipt() -> dict[str, Any]:
    return {
        "requestId": "request_fixture",
        "providerId": "local-llamacpp",
        "modelId": "local:contract",
        "runtimePid": 12,
        "clock": "linux-clock-monotonic-ns",
        "clockId": "fixture-process-lifetime",
        "requestStartedNs": "1010000000",
        "firstOutputNs": "1100000000",
        "completedNs": "1400000000",
        "firstOutputKind": "text",
        "outputTokens": 3,
        "source": "runtime-provider-usage",
        "status": "completed",
        "usageComplete": True,
        "providerResponseId": "response_fixture",
        "finishReason": "stop",
        "error": None,
        "nativeTimings": {
            "source": "llama-server-timings",
            "promptTokens": 30,
            "promptMs": 50,
            "predictedTokens": 3,
            "predictedMs": 300,
        },
        "nativeTimingsUnavailableReason": None,
    }


def measured(sampler: performance.LinuxSampler) -> dict[str, Any]:
    return copy.deepcopy(
        sampler.evidence(
            {
                "runId": "run_fixture",
                "sessionId": "session_fixture",
                "submittedAtNs": "1005000000",
                "runtimeProcess": sampler.runtime_process,
                "receipt": receipt(),
            }
        )
    )


def test_sampler_binds_engine_and_model_and_measures_tree_rss_device_global_vram(
    tmp_path: Path,
) -> None:
    sampler, report, _, _ = fixture(tmp_path)
    raw = measured(sampler)
    assert [item["pid"] for item in raw["samples"][0]["processes"]] == [10, 11, 12]
    assert raw["scope"] == {"ram": "process-tree-rss-sum", "vram": "device-global-amdgpu"}
    assert performance.validate_performance(raw, report) == {
        "runtimeObservedTtftMs": 90,
        "runtimeObservedOutputTokensPerSecond": pytest.approx(3 / 0.39),
        "nativeGenerationTokensPerSecond": 10,
        "sampledPeakRamMiB": 1,
        "sampledPeakVramMiB": 8,
        "memoryMaxGapMs": 500,
    }


@pytest.mark.parametrize(
    "target",
    [
        "engine",
        "model",
        "PID",
        "runtime PID",
        "runtime exe",
        "runtime bytes",
        "argv",
        "RSS",
        "VRAM",
        "GPU",
    ],
)
def test_changed_or_missing_sampler_inputs_are_incomplete_not_zero(
    tmp_path: Path, target: str
) -> None:
    sampler, report, proc, device = fixture(tmp_path)
    sampler.clock = lambda: 2_000_000_000
    if target == "engine":
        Path(sampler.identity["engineProcess"]["path"]).write_bytes(b"changed")
    elif target == "model":
        Path(sampler.identity["model"]["path"]).write_bytes(b"changed")
    elif target == "PID":
        process(proc, 11, 10, 999)
    elif target == "runtime PID":
        process(proc, 12, 10, 999)
    elif target == "runtime exe":
        (proc / "12/exe").unlink()
        (proc / "12/exe").symlink_to(sampler.engine_path)
    elif target == "runtime bytes":
        assert sampler.runtime_process is not None
        Path(sampler.runtime_process["path"]).write_bytes(b"changed")
    elif target == "argv":
        (proc / "11/cmdline").write_bytes(b"other model\0")
    elif target == "RSS":
        (proc / "11/status").write_text("Name: zombie\n")
    elif target == "VRAM":
        (device / "mem_info_vram_used").unlink()
    else:
        (device / "vendor").write_text("0x9999")
    sampler.sample(force=True)
    assert sampler.errors and len(sampler.samples) == 2
    with pytest.raises(ValueError, match="incomplete"):
        performance.validate_performance(measured(sampler), report)


@pytest.mark.parametrize(
    "change",
    [
        lambda raw: raw.update(inference=None),
        lambda raw: raw["inference"]["receipt"].update(source="DOM expected answer"),
        lambda raw: raw["inference"]["receipt"].update(outputTokens=None),
        lambda raw: raw["inference"]["receipt"].update(outputTokens=True),
        lambda raw: raw["inference"]["receipt"].update(firstOutputNs="1000000000"),
        lambda raw: raw["inference"]["receipt"].update(firstOutputNs=1_100_000_000),
        lambda raw: raw["inference"]["receipt"].update(completedNs="1090000000"),
        lambda raw: raw["inference"]["receipt"].update(status="failed"),
        lambda raw: raw["inference"]["receipt"].update(usageComplete=False),
        lambda raw: raw["inference"]["receipt"].update(firstOutputKind="tool-call"),
        lambda raw: raw["inference"]["receipt"].update(
            error={"code": "failed", "message": "error"}
        ),
        lambda raw: raw["inference"]["receipt"].update(clock="process-monotonic-ns"),
        lambda raw: raw["inference"]["receipt"].update(modelId="other-model"),
        lambda raw: raw["inference"]["receipt"].update(providerId="other-provider"),
        lambda raw: raw["inference"]["receipt"].update(runtimePid=999),
        lambda raw: raw["inference"]["receipt"].update(providerResponseId=None),
        lambda raw: raw["inference"]["runtimeProcess"].update(startTicks=999),
        lambda raw: raw["inference"]["runtimeProcess"].update(sha256="c" * 64),
        lambda raw: raw["inference"]["receipt"].update(
            nativeTimings=None, nativeTimingsUnavailableReason="missing final usage"
        ),
        lambda raw: raw["inference"]["receipt"]["nativeTimings"].update(predictedTokens=4),
        lambda raw: raw["inference"]["receipt"]["nativeTimings"].update(predictedMs=0),
        lambda raw: raw["inference"]["receipt"]["nativeTimings"].update(predictedMs=400),
        lambda raw: raw["identity"].update(manifestSha256="c" * 64),
        lambda raw: raw["identity"].update(engineSha256="c" * 64),
        lambda raw: raw["identity"].update(engineCommit="c" * 40),
        lambda raw: raw["identity"].update(backend="off"),
        lambda raw: raw["identity"]["model"].update(sha256="c" * 64),
        lambda raw: raw["identity"].update(hardwareSha256="c" * 64),
        lambda raw: raw.update(scope={"ram": "exact-private-peak", "vram": "per-process"}),
        lambda raw: raw.update(samples=raw["samples"][:1]),
        lambda raw: raw["samples"][0].update(atNs=1_020_000_000, finishedNs=1_020_000_010),
        lambda raw: raw["samples"][-1].update(atNs=2_000_000_000, finishedNs=2_000_000_010),
        lambda raw: raw["samples"][-1].update(finishedNs=2_500_000_000),
        lambda raw: raw["samples"][0]["processes"].append(
            copy.deepcopy(raw["samples"][0]["processes"][0])
        ),
        lambda raw: raw["samples"][0]["processes"].pop(),
        lambda raw: raw["samples"][0]["processes"][0].update(startTicks=999),
        lambda raw: raw["samples"][0]["processes"][1].update(parentPid=20),
        lambda raw: raw["samples"][0].update(gpus=[]),
        lambda raw: raw["samples"][0]["gpus"][0].update(usedBytes=-1),
        lambda raw: raw["samples"][0]["gpus"][0].update(usedBytes=17 * 1024**2),
        lambda raw: raw["samples"][-1]["gpus"][0].update(devicePath="/another-device"),
        lambda raw: raw["samples"][-1]["gpus"][0].update(totalBytes=32 * 1024**2),
        lambda raw: raw.update(errors=["one missed sample"]),
        lambda raw: raw.update(intervalMs=1000),
        lambda raw: raw.update(roots=[]),
    ],
)
def test_unmeasured_corrupt_changed_and_incomplete_evidence_refuses(
    tmp_path: Path, change: Any
) -> None:
    sampler, report, _, _ = fixture(tmp_path)
    raw = measured(sampler)
    change(raw)
    with pytest.raises(ValueError):
        performance.validate_performance(raw, report)


@pytest.mark.parametrize(
    ("budget", "value"),
    [
        ("ttftMs", 89),
        ("minTokensPerSecond", 11),
        ("peakRssMiB", 0.99),
        ("peakVramMiB", 7),
        ("memorySampleIntervalMs", 499),
    ],
)
def test_independently_pinned_performance_budgets_cannot_be_relaxed(
    tmp_path: Path, budget: str, value: float
) -> None:
    sampler, report, _, _ = fixture(tmp_path)
    report["fixture"]["budgets"][budget] = value
    with pytest.raises(ValueError):
        performance.validate_performance(measured(sampler), report)


def test_changed_physical_hardware_and_unhashed_model_refuse(tmp_path: Path) -> None:
    sampler, report, proc, _ = fixture(tmp_path)
    report["hardware"]["memoryBytes"] *= 2
    with pytest.raises(ValueError, match="hardware"):
        performance.validate_performance(measured(sampler), report)
    Path(report["fixture"]["model"]["path"]).write_bytes(b"different model")
    with pytest.raises(ValueError, match="model"):
        performance.LinuxSampler(
            report, [10], 11, Path(sampler.identity["engineProcess"]["path"]), proc=proc
        )


def test_sampler_bounds_and_no_follow_regular_telemetry_reads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sampler, _, _, _ = fixture(tmp_path)
    monkeypatch.setattr(performance, "MAX_SAMPLES", 2)
    sampler.clock = lambda: 2_000_000_000
    sampler.sample(force=True)
    assert sampler.errors == ["Telemetry sample bound exceeded"]
    target = tmp_path / "private"
    target.write_bytes(b"unchanged")
    link = tmp_path / "linked"
    link.symlink_to(target)
    with pytest.raises(OSError):
        performance.bounded_read(link)
    with pytest.raises(ValueError):
        performance.bounded_read(target, 1)


def test_cpu_scope_omits_unrelated_gpu_memory_without_claiming_zero(tmp_path: Path) -> None:
    prior, report, proc, _ = fixture(tmp_path)
    report["fixture"]["expectedBackend"] = "cpu"
    report["release"]["engine"]["backend"] = "off"
    report["residentModel"]["n_gpu_layers"] = 0
    report["hardware"]["gpus"] = [
        {"card": "card0", "vendor": "0x10de", "device": "0x5678", "driver": "nvidia"}
    ]
    report["fixture"]["performanceHardwareSha256"] = performance.hardware_digest(report["hardware"])
    report["fixture"]["budgets"]["peakVramMiB"] = 0
    clock = iter([1_000_000_000, 1_000_000_010, 1_500_000_000, 1_500_000_010])
    sampler = performance.LinuxSampler(
        report,
        [10],
        11,
        prior.engine_path,
        proc=proc,
        drm=tmp_path / "no-gpu-counters",
        clock=lambda: next(clock),
    )
    assert prior.runtime_process is not None
    sampler.bind_runtime(12, Path(prior.runtime_process["path"]))
    sampler.sample(force=True)
    raw = measured(sampler)
    assert raw["scope"]["vram"] == "not-applicable-cpu"
    assert all(sample["gpus"] == [] for sample in raw["samples"])
    assert performance.validate_performance(raw, report)["sampledPeakVramMiB"] is None
    report["residentModel"]["n_gpu_layers"] = 1
    with pytest.raises(ValueError, match="zero resident GPU layers"):
        performance.validate_performance(raw, report)


@pytest.mark.parametrize("value", [True, 0, -1, float("nan"), float("inf"), "500", 500.5])
def test_sampler_requires_finite_positive_integer_sampling_budget(
    tmp_path: Path, value: Any
) -> None:
    sampler, report, _, _ = fixture(tmp_path)
    report["fixture"]["budgets"]["memorySampleIntervalMs"] = value
    with pytest.raises(ValueError):
        performance.validate_performance(measured(sampler), report)


@pytest.mark.parametrize("value", [True, "0", "001100000000", "-1", "NaN", str(2**63)])
def test_inference_clock_requires_precise_positive_bounded_decimal_strings(
    tmp_path: Path, value: Any
) -> None:
    sampler, report, _, _ = fixture(tmp_path)
    raw = measured(sampler)
    raw["inference"]["receipt"]["firstOutputNs"] = value
    with pytest.raises(ValueError):
        performance.validate_performance(raw, report)


def test_overlapping_memory_scans_are_not_coverage(tmp_path: Path) -> None:
    sampler, report, _, _ = fixture(tmp_path)
    raw = measured(sampler)
    raw["samples"][0]["finishedNs"] = raw["samples"][1]["atNs"] + 1
    with pytest.raises(ValueError):
        performance.validate_performance(raw, report)


def test_native_rate_never_uses_runtime_duration_as_decode_time(tmp_path: Path) -> None:
    sampler, report, _, _ = fixture(tmp_path)
    metrics = performance.validate_performance(measured(sampler), report)
    assert metrics["runtimeObservedOutputTokensPerSecond"] == pytest.approx(3 / 0.39)
    assert metrics["nativeGenerationTokensPerSecond"] == 3 / 0.3
    raw = measured(sampler)
    raw["inference"]["receipt"].update(
        nativeTimings=None, nativeTimingsUnavailableReason="No final native timings"
    )
    with pytest.raises(ValueError, match="Native generation timing is unavailable"):
        performance.validate_performance(raw, report)


@pytest.mark.parametrize("target", ["model", "engine", "runtime"])
def test_replacement_after_verified_hash_cannot_bind_unverified_bytes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, target: str
) -> None:
    prior, report, proc, _ = fixture(tmp_path)
    assert prior.runtime_process is not None
    selected = {
        "model": Path(report["fixture"]["model"]["path"]),
        "engine": prior.engine_path,
        "runtime": Path(prior.runtime_process["path"]),
    }[target]
    original = performance.file_digest_and_identity

    def replace_after_hash(path: Path) -> tuple[str, Any]:
        result = original(path)
        if path == selected:
            replacement = path.with_suffix(".replacement")
            replacement.write_bytes(b"different unverified bytes")
            replacement.replace(path)
        return result

    monkeypatch.setattr(performance, "file_digest_and_identity", replace_after_hash)
    clock = iter([1_000_000_000, 1_000_000_010, 1_500_000_000, 1_500_000_010])
    sampler = performance.LinuxSampler(
        report,
        [10],
        11,
        prior.engine_path,
        proc=proc,
        drm=tmp_path / "drm",
        clock=lambda: next(clock),
    )
    if target == "runtime":
        sampler.bind_runtime(12, selected)
        sampler.sample(force=True)
    assert any("bytes changed after binding" in error for error in sampler.errors)


def test_duplicate_cards_and_device_aliases_refuse_inflated_vram(tmp_path: Path) -> None:
    sampler, report, _, device = fixture(tmp_path)
    second = {**report["hardware"]["gpus"][0], "card": "card1"}
    report["hardware"]["gpus"].append(second)
    report["fixture"]["performanceHardwareSha256"] = performance.hardware_digest(report["hardware"])
    raw = measured(sampler)
    raw["identity"] = performance.expected_identity(report, raw["identity"]["engineProcess"])
    for sample in raw["samples"]:
        sample["gpus"].append({**sample["gpus"][0], "card": "card1"})
    with pytest.raises(ValueError, match="aliases"):
        performance.validate_performance(raw, report)
    sampler.gpus = report["hardware"]["gpus"]
    (tmp_path / "drm/card1").mkdir()
    (tmp_path / "drm/card1/device").symlink_to(device)
    sampler.clock = lambda: 2_000_000_000
    sampler.sample(force=True)
    assert any("same device memory twice" in error for error in sampler.errors)
    report["hardware"]["gpus"][1]["card"] = "card0"
    report["fixture"]["performanceHardwareSha256"] = performance.hardware_digest(report["hardware"])
    with pytest.raises(ValueError, match="distinct card"):
        performance.gpu_inventory(report)


@pytest.mark.parametrize("prompt_ms,accepted", [(90, True), (90.001, False)])
def test_native_duration_cannot_exceed_observed_request(
    tmp_path: Path, prompt_ms: float, accepted: bool
) -> None:
    sampler, report, _, _ = fixture(tmp_path)
    raw = measured(sampler)
    raw["inference"]["receipt"]["nativeTimings"]["promptMs"] = prompt_ms
    if accepted:
        assert (
            performance.validate_performance(raw, report)["nativeGenerationTokensPerSecond"] == 10
        )
    else:
        with pytest.raises(ValueError, match="duration exceeds"):
            performance.validate_performance(raw, report)


def test_historic_request_before_fresh_submission_does_not_qualify(tmp_path: Path) -> None:
    sampler, report, _, _ = fixture(tmp_path)
    raw = measured(sampler)
    raw["inference"]["submittedAtNs"] = "1015000000"
    with pytest.raises(ValueError, match="request start"):
        performance.validate_performance(raw, report)


@pytest.mark.parametrize(
    "field,value",
    [
        ("runId", "other-run"),
        ("sessionId", "other-session"),
        ("workspaceRoot", "/other-workspace"),
        ("state", "failed"),
        ("schemaVersion", True),
        ("inferenceReceipts", []),
        ("inferenceReceipts", [{}, {}]),
    ],
)
def test_inference_snapshot_requires_exact_mounted_scope_and_single_completed_request(
    field: str, value: Any
) -> None:
    scope = {"runId": "run_fixture", "sessionId": "session_fixture", "workspaceRoot": "/fixture"}
    response = {"schemaVersion": 1, **scope, "state": "completed", "inferenceReceipts": [receipt()]}
    assert performance.inference_for_run(response, scope) == receipt()
    response[field] = value
    with pytest.raises(ValueError):
        performance.inference_for_run(response, scope)


def test_process_inventory_bound_applies_before_unbounded_census(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    sampler, _, _, _ = fixture(tmp_path)
    monkeypatch.setattr(performance, "MAX_PROCESSES", 3)
    sampler.clock = lambda: 2_000_000_000
    sampler.sample(force=True)
    assert sampler.errors == ["Process inventory exceeds its PID bound"]
