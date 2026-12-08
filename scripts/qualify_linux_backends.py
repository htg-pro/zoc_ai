#!/usr/bin/env python3
"""Verify paired CPU and AMD Vulkan installed evidence for one tagged source."""

from __future__ import annotations

import argparse
import hashlib
import json
import subprocess
from pathlib import Path
from typing import Any

from ci_evidence import atomic_write
from clean_linux_install import SUFFIX, validate_clean_report
from desktop_qualification import bounded_json, qualify_report, release_evidence, write_report
from performance_evidence import bounded_read
from release_manifest import ROOT, digest, regular_file, source_identity

BACKENDS = {"cpu": "off", "vulkan": "vulkan"}


def verified_release_attempt(path: Path, source: dict[str, Any] | None) -> dict[str, int]:
    attempt = bounded_json(path, 128 * 1024)
    if (
        source is None
        or not isinstance(attempt, dict)
        or attempt.get("path") != ".github/workflows/release.yml"
        or attempt.get("event") not in ("push", "workflow_dispatch")
        or attempt.get("status") != "completed"
        or attempt.get("conclusion") != "success"
        or attempt.get("head_sha") != source["commit"]
        or any(
            type(attempt.get(field)) is not int or not 0 < attempt[field] < 2**63
            for field in ("id", "run_attempt")
        )
    ):
        raise ValueError("Expected a successful release build attempt for this exact tagged source")
    return {"runId": int(attempt["id"]), "runAttempt": int(attempt["run_attempt"])}


def check_package_reports(
    root: Path,
    attempt: dict[str, int],
    manifest_path: Path,
    manifest_sha256: str,
    backend: str,
    reasons: list[str],
) -> dict[str, Any]:
    regular_file(manifest_path)
    raw_manifest = bounded_read(manifest_path, 1024 * 1024)
    manifest = json.loads(raw_manifest)
    if (
        hashlib.sha256(raw_manifest).hexdigest() != manifest_sha256
        or manifest["engine"]["backend"] != backend
        or not isinstance(manifest.get("assets"), list)
        or len(manifest["assets"]) != len(SUFFIX)
    ):
        raise ValueError("Installed manifest changed or lacks three release package identities")
    receipts = {}
    for fmt in SUFFIX:
        try:
            folder = (
                f"clean-linux-install-{backend}-{fmt}-{attempt['runId']}-{attempt['runAttempt']}"
            )
            path = root / folder / "CLEAN-INSTALL.json"
            regular_file(path)
            raw = bounded_read(path, 2 * 1024 * 1024)
            report = json.loads(raw)
            validate_clean_report(report, manifest, manifest_sha256, fmt, backend)
            receipts[fmt] = {
                "reportSha256": hashlib.sha256(raw).hexdigest(),
                "asset": report["asset"],
                "baseDigest": report["baseDigest"],
                "installedImageId": report["installedImageId"],
            }
            if fmt == "portable":
                receipts[fmt]["recovery"] = report["observation"]["portableRecovery"]
            elif fmt == "rpm":
                receipts[fmt]["recovery"] = report["observation"]["rpmRecovery"]
            else:
                receipts[fmt]["recovery"] = report["observation"]["debRecovery"]
        except (OSError, ValueError, KeyError, TypeError) as error:
            reasons.append(f"{backend}/{fmt}: {error}")
    return receipts


def preflight_release_packages(root: Path, source: dict[str, Any]) -> dict[str, Any]:
    """Verify the selected package build before an installed fixture runner launches."""
    attempt = verified_release_attempt(root / "RELEASE-ATTEMPT.json", source)
    reasons: list[str] = []
    results: dict[str, Any] = {}
    for name, backend in BACKENDS.items():
        artifact = f"linux-release-provenance-{backend}-{attempt['runId']}-{attempt['runAttempt']}"
        path = root / "manifests" / artifact / "PROVENANCE.json"
        try:
            release = release_evidence(path)
            if release["source"] != source or release["engine"]["backend"] != backend:
                raise ValueError("Package manifest differs from the selected tag or backend")
            manifest_sha256 = release["manifestSha256"]
            receipts = check_package_reports(
                root / "packages", attempt, path, manifest_sha256, backend, reasons
            )
            results[name] = {"manifestSha256": manifest_sha256, "cleanInstall": receipts}
        except (OSError, ValueError, KeyError, TypeError) as error:
            reasons.append(f"{name}: {error}")
    if reasons:
        raise ValueError("Release package preflight failed\n" + "\n".join(reasons))
    return {
        "schemaVersion": 1,
        "status": "passed",
        "source": source,
        "releaseAttempt": attempt,
        "backends": results,
    }


def bind_harness(
    report_path: Path,
    manifest_path: Path,
    tag: str,
    expected_backend: str | None,
    checkout: Path = ROOT,
    *,
    expected_manifest_sha256: str | None = None,
) -> None:
    """Bind both CI checks to the installed provenance and retain its original bytes."""
    report = bounded_json(report_path)
    release = report.get("release")
    check: dict[str, Any] = {"id": "harness-source", "status": "blocked"}
    report["prerequisites"] = [
        entry for entry in report["prerequisites"] if entry.get("id") != check["id"]
    ]
    report["prerequisites"].append(check)
    try:
        source = source_identity(checkout, require_tag=True)
        if source["tag"] != tag or not release or source != release["source"]:
            raise ValueError("Harness checkout differs from requested tag or installed source")
        if expected_backend is not None and expected_backend != release["engine"]["backend"]:
            raise ValueError("Installed engine backend differs from requested runner backend")
        regular_file(manifest_path)
        data = bounded_read(manifest_path, 1024 * 1024)
        manifest_sha256 = hashlib.sha256(data).hexdigest()
        if manifest_sha256 != release["manifestSha256"]:
            raise ValueError("Provenance bytes differ from the installed report")
        if expected_manifest_sha256 is not None and manifest_sha256 != expected_manifest_sha256:
            raise ValueError("Installed provenance differs from the verified release build attempt")
        retained = report_path.parent / "PROVENANCE.json"
        if manifest_path != retained:
            atomic_write(retained, data)
        check.update(
            status="passed", tag=tag, commit=source["commit"], manifestSha256=manifest_sha256
        )
    except (OSError, ValueError, KeyError, TypeError, subprocess.SubprocessError) as error:
        check["reason"] = str(error)
        raise
    finally:
        write_report(report_path, report)


def pair_report(
    cpu_manifest: Path,
    cpu_report: Path,
    vulkan_manifest: Path,
    vulkan_report: Path,
    *,
    expected_tag: str | None = None,
    producer_results: tuple[str, str] | None = None,
    release_attempt: Path | None = None,
    clean_install_root: Path | None = None,
    checkout: Path = ROOT,
) -> dict[str, Any]:
    reasons: list[str] = []
    backends: dict[str, Any] = {}
    has_package_inputs = release_attempt is not None or clean_install_root is not None
    expected_source = None
    if expected_tag is not None:
        try:
            expected_source = source_identity(checkout, require_tag=True)
            if expected_source["tag"] != expected_tag:
                reasons.append("Checkout differs from the requested source tag")
        except (OSError, ValueError, subprocess.SubprocessError) as error:
            reasons.append(f"Could not verify requested release checkout: {error}")
    attempt = None
    if release_attempt is not None and clean_install_root is not None:
        try:
            attempt = verified_release_attempt(release_attempt, expected_source)
        except (OSError, ValueError, KeyError, TypeError) as error:
            reasons.append(f"Release build: {error}")
    elif has_package_inputs:
        reasons.append("Release attempt and clean installation reports must be supplied together")
    for index, (name, manifest, path) in enumerate(
        (("cpu", cpu_manifest, cpu_report), ("vulkan", vulkan_manifest, vulkan_report))
    ):
        before = len(reasons)
        passed, errors, report = qualify_report(manifest, path)
        backends[name] = {"status": "blocked"}
        if producer_results is not None:
            result = producer_results[index]
            backends[name]["jobResult"] = result
            if result != "success":
                reasons.append(f"{name}: installed qualification job ended with {result}")
        if not passed or report is None:
            reasons.extend(f"{name}: {reason}" for reason in errors or ["Missing validated report"])
            continue
        release = report["release"]
        if release["engine"]["backend"] != BACKENDS[name]:
            reasons.append(f"{name}: installed release has the wrong engine backend")
        if expected_source is not None:
            bindings = [p for p in report["prerequisites"] if p["id"] == "harness-source"]
            if release["source"] != expected_source:
                reasons.append(f"{name}: installed release differs from the verified checkout")
            if len(bindings) != 1 or any(
                bindings[0].get(field) != expected_source[field] for field in ("tag", "commit")
            ):
                reasons.append(f"{name}: missing exact installed harness-source binding")
            elif (
                attempt is not None
                and bindings[0].get("manifestSha256") != release["manifestSha256"]
            ):
                reasons.append(f"{name}: missing exact installed manifest binding")
        if attempt is not None and clean_install_root is not None:
            try:
                backends[name]["cleanInstall"] = check_package_reports(
                    clean_install_root,
                    attempt,
                    manifest,
                    release["manifestSha256"],
                    BACKENDS[name],
                    reasons,
                )
            except (OSError, ValueError, KeyError, TypeError) as error:
                reasons.append(f"{name}: {error}")
        backends[name].update(
            status="passed" if len(reasons) == before else "blocked",
            engineBackend=release["engine"]["backend"],
            source=release["source"],
            engineCommit=release["engine"]["commit"],
            engineSha256=next(
                item["sha256"] for item in release["executables"] if item["name"] == "llama-server"
            ),
            manifestSha256=release["manifestSha256"],
            reportSha256=digest(path),
            hardwareSha256=report["fixture"]["performanceHardwareSha256"],
            modelSha256=report["fixture"]["model"]["sha256"],
            suite=report["suite"],
            caseCount=len(report["cases"]),
            metrics=report["metrics"],
        )
    cpu, vulkan = backends["cpu"], backends["vulkan"]
    common_source = None
    if "source" in cpu and "source" in vulkan:
        if cpu["source"] == vulkan["source"]:
            common_source = cpu["source"]
        if common_source is None or cpu["engineCommit"] != vulkan["engineCommit"]:
            reasons.append(
                "Both backend reports must identify the same tagged source and engine commit"
            )
        if cpu["engineSha256"] == vulkan["engineSha256"]:
            reasons.append("CPU and Vulkan evidence identifies the same engine executable")
    receipt: dict[str, Any] = {
        "schemaVersion": 1,
        "suite": (
            "installed-linux-backends-v2" if has_package_inputs else "installed-linux-backends-v1"
        ),
        "status": "blocked" if reasons else "passed",
        "gateReasons": reasons,
        "requestedTag": expected_tag,
        "checkout": expected_source,
        "source": common_source,
        "backends": backends,
    }
    if has_package_inputs:
        receipt["releaseAttempt"] = attempt
    return receipt


def qualify_backends(
    cpu_manifest: Path, cpu_report: Path, vulkan_manifest: Path, vulkan_report: Path
) -> tuple[bool, list[str]]:
    report = pair_report(cpu_manifest, cpu_report, vulkan_manifest, vulkan_report)
    return report["status"] == "passed", report["gateReasons"]


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    for name in ("cpu-manifest", "cpu-report", "vulkan-manifest", "vulkan-report"):
        parser.add_argument(f"--{name}", type=Path, required=True)
    parser.add_argument(
        "--expected-tag", help="Require a clean checkout of this tag and both CI bindings"
    )
    parser.add_argument(
        "--producer-results",
        nargs=2,
        choices=("success", "failure", "cancelled", "skipped"),
        metavar=("CPU", "VULKAN"),
        help="Upstream installed qualification job conclusions",
    )
    parser.add_argument("--output", type=Path, help="Write a paired qualification receipt")
    parser.add_argument("--release-attempt", type=Path, help="GitHub release workflow attempt JSON")
    parser.add_argument(
        "--clean-install-root", type=Path, help="Six release smoke artifact folders"
    )
    args = parser.parse_args()
    paths = (args.cpu_manifest, args.cpu_report, args.vulkan_manifest, args.vulkan_report)
    if args.output and args.output.resolve() in {path.resolve() for path in paths}:
        parser.error("Paired receipt destination would overwrite an input")
    if (args.release_attempt is None) != (args.clean_install_root is None) or (
        args.release_attempt and not args.expected_tag
    ):
        parser.error(
            "Release package qualification requires the attempt, smoke root and source tag"
        )
    if (
        args.output
        and args.release_attempt
        and args.output.resolve() == args.release_attempt.resolve()
    ):
        parser.error("Paired receipt destination would overwrite the release attempt")
    if (
        args.output
        and args.clean_install_root
        and args.output.resolve().is_relative_to(args.clean_install_root.resolve())
    ):
        parser.error("Paired receipt destination must be outside the clean installation inputs")
    report = pair_report(
        *paths,
        expected_tag=args.expected_tag,
        producer_results=tuple(args.producer_results) if args.producer_results else None,
        release_attempt=args.release_attempt,
        clean_install_root=args.clean_install_root,
    )
    if args.output:
        write_report(args.output, report)
    if report["status"] == "passed":
        print("CPU and AMD Vulkan installed qualification passed for the same tagged source.")
        if report.get("releaseAttempt") is not None:
            print("All six clean installation reports match the installed manifests.")
        return 0
    print("Linux backend qualification blocked")
    for reason in report["gateReasons"]:
        print(f"- {reason}")
    return 1


if __name__ == "__main__":
    raise SystemExit(main())
