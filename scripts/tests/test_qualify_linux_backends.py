"""Paired release identity checks after each installed report passes its own validator."""

from __future__ import annotations

import json
import shutil
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import clean_linux_install as clean
import qualify_linux_backends as backends
import test_desktop_qualification as installed
from test_clean_linux_install import receipt as clean_observation


@pytest.mark.parametrize("fault", [None, "cpu-pending", "backend", "tag", "engine", "bytes"])
def test_paired_gate_requires_two_passed_backend_reports_for_the_same_source(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fault: str | None
) -> None:
    paths = [tmp_path / name for name in ("cpu-pkg", "cpu-result", "vulkan-pkg", "vulkan-result")]
    for path in paths:
        path.write_text(path.name)
    checked = []

    def validate(manifest: Path, report: Path):
        checked.extend([manifest, report])
        cpu = report == paths[1]
        if cpu and fault == "cpu-pending":
            return False, ["pending evidence"], None
        return (
            True,
            [],
            {
                "suite": "synthetic",
                "cases": [],
                "metrics": {},
                "fixture": {"performanceHardwareSha256": "f" * 64, "model": {"sha256": "a" * 64}},
                "release": {
                    "manifestSha256": "f" * 64,
                    "source": {
                        "version": "1.2.4" if fault == "tag" and not cpu else "1.2.3",
                        "tag": "v1.2.4" if fault == "tag" and not cpu else "v1.2.3",
                        "commit": ("f" if fault == "tag" and not cpu else "a") * 40,
                        "dirty": False,
                    },
                    "engine": {
                        "backend": "off" if cpu or fault == "backend" else "vulkan",
                        "commit": ("c" if fault == "engine" and not cpu else "b") * 40,
                    },
                    "executables": [
                        {
                            "name": "llama-server",
                            "sha256": ("d" if cpu or fault == "bytes" else "e") * 64,
                        }
                    ],
                },
            },
        )

    monkeypatch.setattr(backends, "qualify_report", validate)
    passed, reasons = backends.qualify_backends(*paths)
    assert checked == paths
    assert passed == (fault is None)
    assert bool(reasons) == (fault is not None)
    if fault == "cpu-pending":
        assert reasons == ["cpu: pending evidence"]


SOURCE = {"version": "1.2.3", "tag": "v1.2.3", "commit": "a" * 40, "dirty": False}


@pytest.fixture()
def portable_pair(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path, Path, Path]:
    """Real validators over synthetic observations, copied with CI's relative evidence layout."""
    original_release = installed.release

    def distinct_release(folder: Path, backend: str) -> tuple[dict[str, Any], Path, Path]:
        manifest, path, binaries = original_release(folder, backend)
        engine = binaries / "llama-server"
        engine.write_bytes(backend.encode() + b" synthetic engine")
        record = next(item for item in manifest["executables"] if item["name"] == engine.name)
        record.update(bytes=engine.stat().st_size, sha256=backends.digest(engine))
        manifest["assets"] = [
            {
                "name": f"{backend}-fixture{suffix}",
                "bytes": 123,
                "sha256": installed.h(backend.encode() + suffix.encode()),
            }
            for suffix in clean.SUFFIX.values()
        ]
        path.write_text(json.dumps(manifest))
        return manifest, path, binaries

    def clean_source(_: Path, *, require_tag: bool) -> dict[str, Any]:
        assert require_tag
        return dict(SOURCE)

    monkeypatch.setattr(installed, "release", distinct_release)
    monkeypatch.setattr(backends, "source_identity", clean_source)
    paths = []
    for backend in ("cpu", "vulkan"):
        host = tmp_path / ("runner-" + backend)
        retained = host / "retained"
        evidence = retained / "desktop-evidence"
        evidence.mkdir(parents=True)
        report = installed.complete_contract_report(host, backend)
        for case in report["cases"]:
            for item in case["evidence"]:
                name = item["path"]
                (host / name).rename(evidence / name)
                item["path"] = "desktop-evidence/" + name
        result = retained / "QUALIFICATION.json"
        result.write_text(json.dumps(report))
        backends.bind_harness(
            result, host / "PROVENANCE.json", SOURCE["tag"], backends.BACKENDS[backend]
        )
        assert (retained / "PROVENANCE.json").read_bytes() == (
            host / "PROVENANCE.json"
        ).read_bytes()
        backends.bind_harness(
            result, retained / "PROVENANCE.json", SOURCE["tag"], backends.BACKENDS[backend]
        )
        output = tmp_path / "combined" / backend
        shutil.copytree(retained, output)
        paths.extend((output / "PROVENANCE.json", output / "QUALIFICATION.json"))
    return paths[0], paths[1], paths[2], paths[3]


def test_combined_cli_rechecks_relocated_bytes_and_writes_identified_metrics(
    portable_pair: tuple[Path, Path, Path, Path], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    destination = tmp_path / "combined" / "BACKENDS.json"
    names = ("--cpu-manifest", "--cpu-report", "--vulkan-manifest", "--vulkan-report")
    command = [
        "qualify_linux_backends",
        "--expected-tag",
        SOURCE["tag"],
        "--output",
        str(destination),
    ]
    command += ["--producer-results", "success", "success"]
    for option, path in zip(names, portable_pair, strict=True):
        command.extend((option, str(path)))
    monkeypatch.setattr(sys, "argv", command)
    assert backends.main() == 0
    combined = json.loads(destination.read_bytes())
    assert combined["status"] == "passed" and combined["gateReasons"] == []
    assert combined["source"] == SOURCE and combined["requestedTag"] == SOURCE["tag"]
    for name, path in (("cpu", portable_pair[1]), ("vulkan", portable_pair[3])):
        receipt = combined["backends"][name]
        report = json.loads(path.read_bytes())
        assert receipt["reportSha256"] == backends.digest(path)
        assert receipt["manifestSha256"] == backends.digest(path.parent / "PROVENANCE.json")
        assert receipt["metrics"] == report["metrics"]
        assert receipt["caseCount"] == len(report["cases"])
        assert receipt["modelSha256"] == report["fixture"]["model"]["sha256"]
        assert receipt["hardwareSha256"] == report["fixture"]["performanceHardwareSha256"]

    (portable_pair[3].parent / "desktop-evidence" / "amd-vulkan.png").write_bytes(b"changed")
    assert backends.main() == 1
    damaged = json.loads(destination.read_bytes())
    assert damaged["status"] == "blocked"
    assert any("amd-vulkan" in reason for reason in damaged["gateReasons"])


@pytest.mark.parametrize(
    ("fault", "reason"),
    [
        ("source", "verified checkout"),
        ("tag", "requested source tag"),
        ("binding", "harness-source"),
        ("duplicate", "harness-source"),
        ("failed-job", "ended with failure"),
        ("pending", "final passing"),
        ("changed-manifest", "provenance"),
        ("missing-manifest", "regular file"),
        ("missing-report", "regular file"),
        ("missing-case", "offline-chat"),
    ],
)
def test_trusted_pair_rejects_incomplete_or_wrong_attempts(
    portable_pair: tuple[Path, Path, Path, Path],
    fault: str,
    reason: str,
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    _, _, manifest, path = portable_pair
    report = json.loads(path.read_bytes())
    tag = SOURCE["tag"]
    jobs = ("success", "success")
    if fault == "source":
        monkeypatch.setattr(
            backends, "source_identity", lambda *a, **k: {**SOURCE, "commit": "d" * 40}
        )
    if fault == "tag":
        tag = "v1.2.4"
    if fault in {"binding", "duplicate"}:
        binding = next(p for p in report["prerequisites"] if p["id"] == "harness-source")
        if fault == "duplicate":
            report["prerequisites"].append(binding)
        else:
            binding["commit"] = "c" * 40
    if fault == "failed-job":
        jobs = ("success", "failure")
    if fault == "pending":
        report["status"] = "blocked"
    if fault == "missing-manifest":
        manifest.unlink()
    if fault == "changed-manifest":
        manifest.write_bytes(manifest.read_bytes() + b"\n")
    if fault == "missing-case":
        (path.parent / "desktop-evidence" / "offline-chat.json").unlink()
    path.write_text(json.dumps(report))
    if fault == "missing-report":
        path.unlink()
    receipt = backends.pair_report(*portable_pair, expected_tag=tag, producer_results=jobs)
    assert receipt["status"] == "blocked"
    assert any(reason in message for message in receipt["gateReasons"]), receipt["gateReasons"]


def make_release_attempt(
    tmp_path: Path, portable_pair: tuple[Path, Path, Path, Path]
) -> tuple[Path, Path, Path]:
    root = tmp_path / "packages"
    root.mkdir()
    attempt = tmp_path / "attempt.json"
    attempt.write_text(
        json.dumps(
            {
                "id": 123,
                "run_attempt": 2,
                "path": ".github/workflows/release.yml",
                "event": "push",
                "status": "completed",
                "conclusion": "success",
                "head_sha": SOURCE["commit"],
            }
        )
    )
    for backend, manifest_path in zip(backends.BACKENDS.values(), portable_pair[::2], strict=True):
        manifest = json.loads(manifest_path.read_bytes())
        sha = backends.digest(manifest_path)
        for fmt, suffix in clean.SUFFIX.items():
            lane = root / f"clean-linux-install-{backend}-{fmt}-123-2"
            lane.mkdir()
            [asset] = [entry for entry in manifest["assets"] if entry["name"].endswith(suffix)]
            image = clean.IMAGES[fmt]
            value = {
                "schemaVersion": clean.SCHEMA_VERSION,
                "suite": clean.SUITE,
                "status": "passed",
                "stage": "complete",
                "format": fmt,
                "backend": backend,
                "source": SOURCE,
                "engine": manifest["engine"],
                "asset": asset,
                "manifestSha256": sha,
                "baseImage": image,
                "baseDigest": image.split(":")[0] + "@sha256:" + "6" * 64,
                "installedImageId": "sha256:" + "7" * 64,
                "observation": clean_observation(fmt, sha, manifest),
            }
            (lane / "CLEAN-INSTALL.json").write_text(json.dumps(value))
    return attempt, root, root / "clean-linux-install-vulkan-portable-123-2/CLEAN-INSTALL.json"


@pytest.mark.parametrize(
    "fault",
    [
        None,
        "workflow",
        "unrelated-source",
        "failed-attempt",
        "wrong-attempt",
        "missing",
        "manifest",
        "harness-manifest",
        "package",
        "unversioned-image",
        "development-headers",
        "missing-recovery",
        "wrong-recovery-archive",
        "wrong-recovery-executable",
        "old-receipt",
    ],
)
def test_paired_release_requires_six_smokes_for_the_exact_installed_manifest(
    tmp_path: Path, portable_pair: tuple[Path, Path, Path, Path], fault: str | None
) -> None:
    attempt, root, smoke_path = make_release_attempt(tmp_path, portable_pair)
    metadata = json.loads(attempt.read_bytes())
    smoke = json.loads(smoke_path.read_bytes())
    if fault == "workflow":
        metadata["path"] = ".github/workflows/ci.yml"
    elif fault == "unrelated-source":
        metadata["head_sha"] = "b" * 40
    elif fault == "failed-attempt":
        metadata["conclusion"] = "failure"
    elif fault == "wrong-attempt":
        metadata["run_attempt"] = 3
    elif fault == "manifest":
        smoke["manifestSha256"] = "0" * 64
        smoke["observation"]["manifestSha256"] = "0" * 64
    elif fault == "harness-manifest":
        report_path = portable_pair[-1]
        report = json.loads(report_path.read_bytes())
        [binding] = [row for row in report["prerequisites"] if row["id"] == "harness-source"]
        binding.pop("manifestSha256")
        report_path.write_text(json.dumps(report))
    elif fault == "package":
        smoke["asset"]["sha256"] = "0" * 64
    elif fault == "unversioned-image":
        smoke["baseDigest"] = "ubuntu:24.04"
    elif fault == "development-headers":
        smoke["observation"]["packages"]["libssl-dev:amd64"] = "3"
    elif fault == "missing-recovery":
        del smoke["observation"]["portableRecovery"]
    elif fault == "wrong-recovery-archive":
        smoke["observation"]["portableRecovery"]["archiveSha256"] = "0" * 64
    elif fault == "wrong-recovery-executable":
        smoke["observation"]["portableRecovery"]["stagedDesktopSha256"] = "0" * 64
    elif fault == "old-receipt":
        smoke.update(schemaVersion=1, suite="clean-linux-package-smoke-v1")
    attempt.write_text(json.dumps(metadata))
    if fault == "missing":
        smoke_path.unlink()
    else:
        smoke_path.write_text(json.dumps(smoke))

    combined = backends.pair_report(
        *portable_pair,
        expected_tag=SOURCE["tag"],
        producer_results=("success", "success"),
        release_attempt=attempt,
        clean_install_root=root,
    )
    assert combined["suite"] == "installed-linux-backends-v2"
    assert (combined["status"] == "passed") == (fault is None)
    if fault is None:
        assert combined["releaseAttempt"] == {"runId": 123, "runAttempt": 2}
        assert all(
            set(lane["cleanInstall"]) == set(clean.SUFFIX) for lane in combined["backends"].values()
        )
        recovered = combined["backends"]["vulkan"]["cleanInstall"]["portable"]
        assert recovered["reportSha256"] == backends.digest(smoke_path)
        assert recovered["recovery"] == smoke["observation"]["portableRecovery"]
    else:
        assert combined["gateReasons"]


@pytest.mark.parametrize(
    "field", [None, "archiveSha256", "stagedDesktopSha256", "installedPackage"]
)
def test_paired_package_preflight_binds_rpm_recovery(
    tmp_path: Path, portable_pair: tuple[Path, Path, Path, Path], field: str | None
) -> None:
    _, root, _ = make_release_attempt(tmp_path, portable_pair)
    manifest = portable_pair[0]
    rpm_path = root / "clean-linux-install-off-rpm-123-2/CLEAN-INSTALL.json"
    smoke = json.loads(rpm_path.read_bytes())
    evidence = smoke["observation"]["rpmRecovery"]
    if field is not None:
        evidence[field] = "invalid"
        rpm_path.write_text(json.dumps(smoke))
    reasons: list[str] = []
    results = backends.check_package_reports(
        root, {"runId": 123, "runAttempt": 2}, manifest, backends.digest(manifest), "off", reasons
    )
    if field is None:
        assert not reasons and results["rpm"]["recovery"] == evidence
    else:
        assert "rpm" not in results
        assert reasons == [
            "off/rpm: RPM smoke lacks recovery evidence for the exact archive and owner"
        ]


@pytest.mark.parametrize(
    "field", [None, "archiveSha256", "stagedDesktopSha256", "installedPackage", "interruptedStatus"]
)
def test_paired_package_preflight_binds_debian_recovery(
    tmp_path: Path, portable_pair: tuple[Path, Path, Path, Path], field: str | None
) -> None:
    _, root, _ = make_release_attempt(tmp_path, portable_pair)
    manifest = portable_pair[0]
    deb_path = root / "clean-linux-install-off-deb-123-2/CLEAN-INSTALL.json"
    smoke = json.loads(deb_path.read_bytes())
    evidence = smoke["observation"]["debRecovery"]
    if field is not None:
        evidence[field] = "invalid"
        deb_path.write_text(json.dumps(smoke))
    reasons: list[str] = []
    results = backends.check_package_reports(
        root, {"runId": 123, "runAttempt": 2}, manifest, backends.digest(manifest), "off", reasons
    )
    if field is None:
        assert not reasons and results["deb"]["recovery"] == evidence
    else:
        assert "deb" not in results
        assert reasons == [
            "off/deb: Debian smoke lacks recovery evidence for the exact archive and owner"
        ]


@pytest.mark.parametrize(
    ("fault", "reason"),
    [
        (None, ""),
        ("missing-manifest", "regular file"),
        ("wrong-backend", "selected tag or backend"),
        ("changed-manifest", "exact format, manifest and package"),
        ("missing-smoke", "vulkan/portable"),
        ("prior-attempt", "regular file"),
    ],
)
def test_hosted_preflight_pins_verified_manifests_before_scheduling_fixtures(
    tmp_path: Path,
    portable_pair: tuple[Path, Path, Path, Path],
    fault: str | None,
    reason: str,
) -> None:
    attempt, _, smoke = make_release_attempt(tmp_path, portable_pair)
    attempt.rename(tmp_path / "RELEASE-ATTEMPT.json")
    manifests = {}
    for backend, manifest in zip(backends.BACKENDS.values(), portable_pair[::2], strict=True):
        artifact = tmp_path / "manifests" / f"linux-release-provenance-{backend}-123-2"
        artifact.mkdir(parents=True)
        manifests[backend] = artifact / "PROVENANCE.json"
        shutil.copyfile(manifest, manifests[backend])
    manifest = manifests["vulkan"]
    if fault == "missing-manifest":
        manifest.unlink()
    elif fault == "wrong-backend":
        value = json.loads(manifest.read_bytes())
        value["engine"]["backend"] = "off"
        manifest.write_text(json.dumps(value))
    elif fault == "changed-manifest":
        manifest.write_bytes(manifest.read_bytes() + b"\n")
    elif fault == "missing-smoke":
        smoke.unlink()
    elif fault == "prior-attempt":
        manifest.parent.rename(manifest.parent.with_name("linux-release-provenance-vulkan-123-1"))
    if fault is not None:
        with pytest.raises(ValueError, match=reason):
            backends.preflight_release_packages(tmp_path, SOURCE)
        return
    result = backends.preflight_release_packages(tmp_path, SOURCE)
    assert result["status"] == "passed" and result["source"] == SOURCE
    assert result["releaseAttempt"] == {"runId": 123, "runAttempt": 2}
    for name, backend in backends.BACKENDS.items():
        record = result["backends"][name]
        assert record["manifestSha256"] == backends.digest(manifests[backend])
        assert set(record["cleanInstall"]) == set(clean.SUFFIX)


@pytest.mark.parametrize("fault", ["tag", "backend", "provenance", "checkout", "attempt-manifest"])
def test_invalid_preflight_never_copies_the_manifest(
    tmp_path: Path, fault: str, monkeypatch: pytest.MonkeyPatch
) -> None:
    source = {**SOURCE, "commit": "b" * 40} if fault == "checkout" else SOURCE
    monkeypatch.setattr(backends, "source_identity", lambda *a, **k: source)
    original = tmp_path / "unverified"
    original.write_text("unrelated runner-local bytes")
    release = {
        "source": SOURCE,
        "engine": {"backend": "off"},
        "manifestSha256": "d" * 64 if fault == "provenance" else backends.digest(original),
    }
    path = tmp_path / "QUALIFICATION.json"
    path.write_text(json.dumps({"prerequisites": [], "release": release}))
    with pytest.raises(ValueError):
        backends.bind_harness(
            path,
            original,
            "v1.2.4" if fault == "tag" else SOURCE["tag"],
            "vulkan" if fault == "backend" else "off",
            expected_manifest_sha256="f" * 64 if fault == "attempt-manifest" else None,
        )
    assert not (tmp_path / "PROVENANCE.json").exists()
    [attempt] = json.loads(path.read_bytes())["prerequisites"]
    assert attempt["status"] == "blocked" and attempt["reason"]


def test_ci_pairs_only_its_two_producers_and_rechecks_relocated_observations() -> None:
    yaml = pytest.importorskip("yaml")
    workflows = Path(__file__).resolve().parents[2] / ".github/workflows"

    def load(name: str) -> dict[str, Any]:
        return yaml.load((workflows / name).read_text(), Loader=yaml.BaseLoader)

    producer = load("desktop-qualification.yml")
    pair = load("linux-backend-qualification.yml")
    assert set(pair["on"]) == {"workflow_dispatch"}
    assert set(producer["on"]) == {"workflow_call", "workflow_dispatch"}
    assert producer["permissions"] == pair["permissions"] == {"contents": "read"}
    calls = pair["jobs"]
    for name, backend in backends.BACKENDS.items():
        job = calls[name]
        assert job["needs"] == "release-attempt"
        assert job["uses"] == "./.github/workflows/desktop-qualification.yml"
        assert job["with"]["backend"] == backend
        assert job["with"]["source_tag"] == "${{ inputs.source_tag }}"
        assert job["with"]["allow_research"] == "${{ inputs.allow_research }}"
        assert job["with"]["manifest_sha256"] == (
            "${{ needs.release-attempt.outputs." + name + "_manifest_sha256 }}"
        )
    assert producer["on"]["workflow_call"]["inputs"]["manifest_sha256"]["required"] == "true"
    leaf = producer["jobs"]["installed-desktop"]
    assert leaf["if"] == "github.event_name == 'workflow_dispatch'"
    assert "fixture-cpu" in leaf["runs-on"][-1] and "fixture-amd-vulkan" in leaf["runs-on"][-1]
    retain = next(step for step in leaf["steps"] if step.get("id") == "retain")
    assert set(retain["with"]["path"].splitlines()) == {
        "${{ env.ZOC_QUAL_DIR }}/" + name
        for name in ("QUALIFICATION.json", "PROVENANCE.json", "desktop-evidence/")
    }
    assert leaf["outputs"]["evidence_artifact"] == "${{ steps.retain.outputs.artifact-id }}"
    steps = leaf["steps"]
    launch = next(i for i, step in enumerate(steps) if '"--execute"' in step.get("run", ""))
    assert "expected_manifest_sha256=digest" in steps[launch - 1]["run"]
    assert pair["jobs"]["pair"]["needs"] == ["release-attempt", "cpu", "vulkan"]
    assert pair["jobs"]["pair"]["permissions"] == {"contents": "read"}
    steps = pair["jobs"]["pair"]["steps"]
    downloads = [entry for entry in steps if "download-artifact@" in entry.get("uses", "")]
    assert len(downloads) == 3
    for name, step in zip(("cpu", "vulkan"), downloads[:2], strict=True):
        assert step["with"]["artifact-ids"] == "${{ needs." + name + ".outputs.evidence_artifact }}"
        assert step["with"]["path"].endswith("/zoc-backends/" + name)
        assert step["with"]["merge-multiple"] == "true"
        assert "evidence_artifact != ''" in step["if"]
        assert "github-token" not in step["with"] and "run-id" not in step["with"]
    release_download = downloads[-1]
    assert release_download["with"]["artifact-ids"] == (
        "${{ needs.release-attempt.outputs.evidence_artifact }}"
    )
    assert release_download["with"]["path"].endswith("/zoc-backends")
    attempt_job = pair["jobs"]["release-attempt"]
    assert attempt_job["permissions"] == {"contents": "read", "actions": "read"}
    [attempt] = [step for step in attempt_job["steps"] if step.get("id") == "attempt"]
    assert "verified_release_attempt" in attempt["run"] and "require_tag=True" in attempt["run"]
    upstream_downloads = [
        entry for entry in attempt_job["steps"] if "download-artifact@" in entry.get("uses", "")
    ]
    assert len(upstream_downloads) == 2
    for prefix, step in zip(
        ("linux-release-provenance", "clean-linux-install"), upstream_downloads, strict=True
    ):
        assert step["with"]["run-id"] == "${{ inputs.release_run_id }}"
        assert step["with"]["pattern"] == (
            prefix + "-*-${{ inputs.release_run_id }}-${{ inputs.release_run_attempt }}"
        )
    [packages] = [step for step in attempt_job["steps"] if step.get("id") == "packages"]
    assert "preflight_release_packages(root," in packages["run"]
    assert "continue-on-error" not in packages and "if" not in packages
    [gate] = [step for step in steps if "qualify_linux_backends.py" in step.get("run", "")]
    assert "--expected-tag" in gate["run"] and "--producer-results" in gate["run"]
    assert "--release-attempt" in gate["run"] and "--clean-install-root" in gate["run"]
    assert all(f"$dir/{name}/QUALIFICATION.json" in gate["run"] for name in backends.BACKENDS)
    assert steps[-1]["with"]["path"] == "${{ runner.temp }}/zoc-backends/"
