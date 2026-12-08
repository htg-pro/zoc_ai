#!/usr/bin/env python3
"""Interrupt and recover an upgrade between the two pinned Linux packages."""

from __future__ import annotations

import argparse
import json
import os
import subprocess
from pathlib import Path
from typing import Any

import deb_install_recovery as deb
import rpm_install_recovery as rpm
import upgrade_qualification as files
from clean_linux_install import portable_recovery_record, recover_portable_install
from desktop_qualification import network_is_offline

SUITE = "linux-interrupted-upgrade-v1"
Evidence = tuple[Path, str]


def candidate_manifest(value: dict[str, Any]) -> dict[str, Any]:
    candidate = value["candidate"]
    return {
        "source": {"version": candidate["version"]},
        "assets": [candidate["asset"]],
        "executables": list(candidate["executables"].values()),
    }


def scope(value: dict[str, Any], before: Evidence, after: Evidence) -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "suite": SUITE,
        "status": "recovered",
        "contractSha256": value["contractSha256"],
        "packageFormat": value["packageFormat"],
        "priorManifestSha256": value["prior"]["manifestSha256"],
        "candidateManifestSha256": value["candidate"]["manifestSha256"],
        "beforeSha256": before[1],
        "afterSha256": after[1],
    }


def rpm_identities(identity: dict[str, str]) -> set[str]:
    name, version, architecture = (identity[key] for key in ("name", "version", "architecture"))
    return {
        f"{name}-{version}.{architecture}",
        f"{name}-{version.removeprefix('0:')}.{architecture}",
    }


def check_recovery(value: dict[str, Any], packages: dict[str, Any], recorded: Any) -> None:
    fmt = value["packageFormat"]
    manifest = candidate_manifest(value)
    prior, current = (packages[key]["identity"] for key in ("prior", "candidate"))
    if fmt == "deb":
        expected = {
            **deb.recovery_record(manifest),
            "installedPackage": current["name"],
            "priorPackageVersion": prior["version"],
            "packageVersion": current["version"],
        }
    elif fmt == "rpm":
        base = rpm.recovery_record(manifest)
        detail = files.exact(
            recorded, set(base) | {"installedPackage", "priorInstalledPackage"}, "RPM recovery"
        )
        installed = detail["installedPackage"]
        previous = detail["priorInstalledPackage"]
        if (
            not isinstance(installed, str)
            or installed not in rpm_identities(current)
            or not isinstance(previous, str)
            or previous not in rpm_identities(prior)
        ):
            raise files.PreservationError(
                "RPM interruption does not identify both package versions"
            )
        expected = {**base, "installedPackage": installed, "priorInstalledPackage": previous}
    else:
        expected = {**portable_recovery_record(manifest), "priorBinaryPreserved": True}
    if files.encoded(recorded) != files.encoded(expected):
        raise files.PreservationError(
            "Recovery evidence differs from the pinned package transition"
        )


def check_report(
    reference: Evidence,
    value: dict[str, Any],
    before: Evidence,
    after: Evidence,
    preservation: dict[str, Any],
) -> None:
    if preservation["status"] != "preserved" or value["schemaVersion"] != files.PACKAGE_SCHEMA:
        raise files.PreservationError("Interrupted recovery needs the preserved package transition")
    expected = scope(value, before, after)
    actual = files.exact(
        files.load_json(*reference), set(expected) | {"recovery"}, "interrupted upgrade report"
    )
    if files.encoded({key: actual[key] for key in expected}) != files.encoded(expected):
        raise files.PreservationError("Interruption report belongs to a different upgrade")
    check_recovery(value, preservation["packages"], actual["recovery"])


def prepare_native_runner(value: dict[str, Any]) -> None:
    if os.geteuid() != 0 or not any(
        marker.is_file() for marker in (Path("/.dockerenv"), Path("/run/.containerenv"))
    ):
        raise files.PreservationError("Run native upgrade recovery in a disposable container")
    if not network_is_offline():
        raise files.PreservationError("Native upgrade recovery requires loopback-only networking")
    if set(value["installedBinDirs"].values()) != {"/usr/bin"}:
        raise files.PreservationError(
            "Native upgrade recovery expects the installed system packages"
        )
    if any(
        not os.statvfs(value[key]["packagePath"]).f_flag & os.ST_RDONLY
        for key in ("prior", "candidate")
    ):
        raise files.PreservationError("Mount the two native release archives read-only")


def package_recovery(value: dict[str, Any], prior_package: dict[str, Any]) -> dict[str, Any]:
    fmt = value["packageFormat"]
    package = value["candidate"]["packagePath"]
    manifest = candidate_manifest(value)
    if fmt == "portable":
        base = files.absolute(value["installedBinDirs"]["candidate"]).parent.parent
        receipt: dict[str, Any] = recover_portable_install(package, base, manifest)
        prior_dir = files.absolute(value["installedBinDirs"]["prior"])
        with files.directory(prior_dir) as descriptor:
            for name, expected in value["prior"]["executables"].items():
                observed, _, _ = files.read_file(descriptor, name, expected["bytes"])
                if (
                    observed["sha256"] != expected["sha256"]
                    or observed["bytes"] != expected["bytes"]
                    or not observed["mode"] & 0o111
                ):
                    raise files.PreservationError("Portable recovery changed the prior executables")
        return {**receipt, "priorBinaryPreserved": True}

    prepare_native_runner(value)
    with files.package_archive(value["candidate"]) as descriptor:
        candidate_identity = files.inspected_package(fmt, value["candidate"], descriptor)[
            "identity"
        ]
        prior_identity = prior_package["identity"]
        if (
            prior_identity["name"] != candidate_identity["name"]
            or prior_identity["version"] == candidate_identity["version"]
        ):
            raise files.PreservationError(
                "Native recovery requires a different version of the same package"
            )
        root = Path("/")
        if fmt == "deb":
            return deb.recover(
                package,
                root,
                manifest,
                lambda: deb.reinstall(package),
                prior_version=prior_identity["version"],
            )
        query = rpm.rpm_query(root, "-q", "--qf", rpm.RPM_IDENTITY, "--", prior_identity["name"])
        previous = query.stdout.strip()
        if query.returncode or query.stderr or previous not in rpm_identities(prior_identity):
            raise files.PreservationError("The installed RPM differs from the prior capture")

        def retry() -> None:
            subprocess.run(
                [
                    "dnf",
                    "--cacheonly",
                    "-y",
                    "--setopt=install_weak_deps=False",
                    "install",
                    str(package),
                ],
                check=True,
                timeout=600,
            )

        return rpm.recover(package, root, manifest, retry, prior_nevra=previous)


def run(contract: Evidence, before: Evidence, after_path: Path, output: Path) -> dict[str, str]:
    value = files.contract(*contract)
    if value["schemaVersion"] != files.PACKAGE_SCHEMA:
        raise files.PreservationError("Interrupted upgrade requires a package-aware contract")
    after_path = files.evidence_output(value, after_path)
    output = files.evidence_output(value, output)
    if after_path == output or any(os.path.lexists(path) for path in (after_path, output)):
        raise files.PreservationError("Choose fresh, separate paths for the recovery reports")
    pinned_before = files.load_json(*before)
    current = files.capture_inventory(*contract, "before")
    if files.encoded(pinned_before) != files.encoded(current):
        raise files.PreservationError(
            "Installed prior package or preserved state differs from capture"
        )
    recovery = package_recovery(value, current["package"])
    after = files.capture_inventory(*contract, "after")
    after_ref = after_path, files.publish(after_path, after)
    preservation = files.verify_preservation(*contract, *before, *after_ref)
    if preservation["status"] != "preserved":
        raise files.PreservationError("The interrupted upgrade did not preserve the seeded state")
    check_recovery(value, preservation["packages"], recovery)
    result = {**scope(value, before, after_ref), "recovery": recovery}
    return {"afterSha256": after_ref[1], "reportSha256": files.publish(output, result)}


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--contract", nargs=2, required=True, metavar=("PATH", "SHA256"))
    parser.add_argument("--before", nargs=2, required=True, metavar=("PATH", "SHA256"))
    parser.add_argument("--after-output", required=True, type=Path)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--execute", action="store_true", required=True)
    args = parser.parse_args()
    try:
        contract = files.absolute(args.contract[0]), files.digest_value(args.contract[1])
        before = files.absolute(args.before[0]), files.digest_value(args.before[1])
        print(json.dumps(run(contract, before, args.after_output, args.output)))
        return 0
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        print(f"Interrupted upgrade evidence refused: {error}")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
