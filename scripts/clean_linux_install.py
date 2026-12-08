#!/usr/bin/env python3
"""Install an identified Linux package in a fresh runtime image and smoke-test it offline."""

from __future__ import annotations

import argparse
import contextlib
import fcntl
import hashlib
import json
import multiprocessing
import os
import platform
import re
import shutil
import signal
import stat
import subprocess
import sys
import tarfile
import tempfile
from collections.abc import Callable, Iterator
from multiprocessing.connection import Connection
from pathlib import Path
from typing import Any

import deb_install_recovery as deb_recovery
import rpm_install_recovery as rpm_recovery
from ci_evidence import atomic_write, json_bytes
from installed_app_smoke import smoke
from release_manifest import ROOT, asset_format, digest, regular_file, source_identity
from verify_linux_packages import (
    MAX_PACKAGE_BYTES,
    BoundedTarInfo,
    checked_json,
    safe_name,
    tar_entries,
    verified_evidence,
    verify_entries,
    verify_package,
)

SUFFIX = {"deb": ".deb", "rpm": ".rpm", "portable": ".tar.gz"}
IMAGES = {"deb": "debian:13-slim", "rpm": "fedora:44", "portable": "ubuntu:24.04"}
HARNESS = (
    "clean_linux_install.py",
    "ci_evidence.py",
    "deb_install_recovery.py",
    "installed_app_smoke.py",
    "release_manifest.py",
    "rpm_install_recovery.py",
    "verify_linux_packages.py",
)
SCHEMA_VERSION = 4
SUITE = "clean-linux-package-smoke-v4"
TOOLS = (
    "cc",
    "c++",
    "gcc",
    "g++",
    "clang",
    "clang++",
    "rustc",
    "rustup",
    "cargo",
    "make",
    "cmake",
    "ninja",
    "node",
    "npm",
    "pnpm",
    "yarn",
    "tsc",
    "bun",
    "uv",
    "pip",
    "pip3",
)
SMOKE_ROOT = Path("/opt/zoc-smoke")
PORTABLE_ROOT = Path("/opt/zoc-portable")
PORTABLE_PACKAGE = Path("/candidate/package.tar.gz")
PORTABLE_RECOVERY = "PORTABLE-RECOVERY.json"
RPM_PACKAGE = Path("/candidate/package.rpm")
RPM_RECOVERY = "RPM-RECOVERY.json"
DEB_PACKAGE = Path("/candidate/package.deb")
DEB_RECOVERY = "DEB-RECOVERY.json"


def manifest_at(path: Path) -> dict[str, Any]:
    value = checked_json(path)
    if not isinstance(value, dict):
        raise ValueError("Missing package provenance object")
    return value


def candidate(folder: Path, fmt: str, backend: str, checkout: Path) -> tuple[Path, dict[str, Any]]:
    manifest, expected = verified_evidence(folder)
    if manifest["source"] != source_identity(checkout, require_tag=True):
        raise ValueError("Package differs from the clean tagged checkout")
    if (
        manifest["engine"]["backend"] != backend
        or manifest["platform"]["target"] != "x86_64-unknown-linux-gnu"
    ):
        raise ValueError("Package target or engine differs from the requested smoke lane")
    [entry] = [asset for asset in manifest["assets"] if asset_format(asset["name"]) == SUFFIX[fmt]]
    path = folder / entry["name"]
    if fmt == "portable":
        # Refuse links, special entries and unexpected executable bytes before any extraction.
        verify_package(path, expected, manifest["source"]["version"])
    return path, manifest


def install_portable_payload(
    package: Path,
    destination: Path,
    manifest: dict[str, Any],
    *,
    desktop_staged: Callable[[], None] | None = None,
) -> Path:
    """Publish a version directory only after its verified payload has been extracted."""
    version = manifest["source"]["version"]
    if not isinstance(version, str) or re.fullmatch(r"[0-9][0-9A-Za-z.+-]{0,127}", version) is None:
        raise ValueError("Invalid portable release version")
    name = f"zoc-studio-{version}"
    final = destination / name
    [asset] = [row for row in manifest["assets"] if asset_format(row["name"]) == SUFFIX["portable"]]
    expected = {row["name"]: row["sha256"] for row in manifest["executables"]}
    if "zoc-studio" not in expected or len(expected) != len(manifest["executables"]):
        raise ValueError("Portable provenance must identify each tested executable")
    destination.mkdir(parents=True, exist_ok=True)
    with contextlib.ExitStack() as stack:
        parent = os.open(destination, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        stack.callback(os.close, parent)
        fcntl.flock(parent, fcntl.LOCK_EX)
        if os.path.lexists(final):
            raise FileExistsError("The selected portable release is already published")

        descriptor = os.open(package, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        source = stack.enter_context(os.fdopen(descriptor, "rb"))
        before = os.fstat(source.fileno())
        if (
            not stat.S_ISREG(before.st_mode)
            or not 0 < before.st_size <= MAX_PACKAGE_BYTES
            or asset["bytes"] != before.st_size
            or hashlib.file_digest(source, "sha256").hexdigest() != asset["sha256"]
        ):
            raise ValueError("Portable archive bytes differ from provenance")
        source.seek(0)
        verify_entries(tar_entries(source), expected, portable=True, portable_root=name)
        source.seek(0)

        staging = destination / f".{name}.installing"
        if os.path.lexists(staging):
            stale = staging.lstat()
            if (
                not stat.S_ISDIR(stale.st_mode)
                or stale.st_uid != os.geteuid()
                or stat.S_IMODE(stale.st_mode) != 0o700
            ):
                raise ValueError("Portable staging path does not belong to this installer")
            shutil.rmtree(staging)
        staging.mkdir(mode=0o700)
        stack.callback(shutil.rmtree, staging)
        with tarfile.open(fileobj=source, mode="r:gz", tarinfo=BoundedTarInfo) as archive:

            def members() -> Iterator[tarfile.TarInfo]:
                for member in archive:
                    yield member
                    if (
                        desktop_staged is not None
                        and member.isfile()
                        and safe_name(member.name) == f"{name}/bin/zoc-studio"
                    ):
                        desktop_staged()

            archive.extractall(staging, members=members(), filter="data")
        after = os.fstat(source.fileno())
        if (before.st_size, before.st_mtime_ns, before.st_ctime_ns) != (
            after.st_size,
            after.st_mtime_ns,
            after.st_ctime_ns,
        ):
            raise ValueError("Portable archive changed during extraction")
        if {path.name for path in staging.iterdir()} != {name}:
            raise ValueError("Portable archive must unpack into one version directory")
        (staging / name).rename(final)
    return final


def portable_recovery_record(manifest: dict[str, Any]) -> dict[str, str]:
    [asset] = [row for row in manifest["assets"] if asset_format(row["name"]) == SUFFIX["portable"]]
    [desktop] = [row for row in manifest["executables"] if row["name"] == "zoc-studio"]
    return {
        "archiveSha256": asset["sha256"],
        "stagedDesktopSha256": desktop["sha256"],
        "signal": "SIGKILL",
        "interruptedAt": "desktop-staged",
        "outcome": "published-after-retry",
    }


def pause_portable_install(
    package: Path, destination: Path, manifest: dict[str, Any], checkpoint: Connection
) -> None:
    def ready() -> None:
        checkpoint.send_bytes(b"staged")
        signal.pause()
        raise RuntimeError("Interrupted installation worker resumed unexpectedly")

    with checkpoint:
        install_portable_payload(package, destination, manifest, desktop_staged=ready)


def recover_portable_install(
    package: Path, destination: Path, manifest: dict[str, Any]
) -> dict[str, str]:
    """Kill only the installer started here after it writes the verified desktop."""
    version = manifest["source"]["version"]
    candidate = destination / f"zoc-studio-{version}"
    staging = destination / f".{candidate.name}.installing"
    receipt = portable_recovery_record(manifest)
    context = multiprocessing.get_context("spawn")
    reader, writer = context.Pipe(duplex=False)
    with reader, writer:
        worker = context.Process(
            target=pause_portable_install, args=(package, destination, manifest, writer)
        )
        worker.start()
        writer.close()
        try:
            if not reader.poll(180):
                raise TimeoutError("Portable installer did not reach the staging checkpoint")
            try:
                checkpoint = reader.recv_bytes(6)
            except EOFError:
                raise ValueError("Portable installer exited before staging the desktop") from None
            if checkpoint != b"staged":
                raise ValueError("Portable installer returned an invalid staging checkpoint")
        finally:
            if worker.is_alive():
                worker.kill()
            worker.join(timeout=10)
            exitcode = worker.exitcode
            if exitcode is None:
                raise TimeoutError("Interrupted portable installer did not exit")
            worker.close()
    if exitcode != -signal.SIGKILL or os.path.lexists(candidate):
        raise ValueError("The interrupted portable installation must leave the release unpublished")
    staged = staging / candidate.name / "bin/zoc-studio"
    regular_file(staged)
    if digest(staged) != receipt["stagedDesktopSha256"]:
        raise ValueError("Interrupted installation staged a different desktop")
    installed = install_portable_payload(package, destination, manifest)
    if installed != candidate or not candidate.is_dir() or os.path.lexists(staging):
        raise ValueError("Portable retry did not publish the clean version directory")
    return receipt


def install_apt_dependencies(manifest: dict[str, Any]) -> None:
    dependencies = manifest["systemDependencies"]
    if (
        not isinstance(dependencies, list)
        or not dependencies
        or not all(
            isinstance(value, str)
            and re.fullmatch(r"[a-z0-9][a-z0-9+.-]*(?: \| [a-z0-9][a-z0-9+.-]*)*", value)
            for value in dependencies
        )
    ):
        raise ValueError("Invalid APT runtime dependencies")
    subprocess.run(
        ["apt-get", "-y", "--no-install-recommends", "satisfy", "--", *dependencies], check=True
    )


def install_portable() -> None:
    manifest = manifest_at(SMOKE_ROOT / "PROVENANCE.json")
    install_apt_dependencies(manifest)
    receipt = recover_portable_install(PORTABLE_PACKAGE, PORTABLE_ROOT, manifest)
    output = SMOKE_ROOT / PORTABLE_RECOVERY
    atomic_write(output, json_bytes(receipt))
    output.chmod(0o444)


def install_deb() -> None:
    manifest = manifest_at(SMOKE_ROOT / "PROVENANCE.json")
    if not os.statvfs(DEB_PACKAGE).f_flag & os.ST_RDONLY:
        raise ValueError("Debian interruption requires the read-only build input mount")
    install_apt_dependencies(manifest)
    receipt = deb_recovery.recover(
        DEB_PACKAGE, Path("/"), manifest, lambda: deb_recovery.reinstall(DEB_PACKAGE)
    )
    output = SMOKE_ROOT / DEB_RECOVERY
    atomic_write(output, json_bytes(receipt))
    output.chmod(0o444)


def install_rpm() -> None:
    manifest = manifest_at(SMOKE_ROOT / "PROVENANCE.json")
    dependencies = manifest["rpmSystemDependencies"]
    if (
        not isinstance(dependencies, list)
        or not dependencies
        or not all(
            isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.+()\-]{0,135}", value)
            for value in dependencies
        )
    ):
        raise ValueError("Invalid RPM runtime dependencies")
    # Run in the clean image build with the selected archive mounted read-only.
    if not os.statvfs(RPM_PACKAGE).f_flag & os.ST_RDONLY:
        raise ValueError("RPM interruption requires the read-only build input mount")
    install = ["dnf", "-y", "--setopt=install_weak_deps=False", "install"]
    subprocess.run([*install, *dependencies], check=True, timeout=600)

    def retry() -> None:
        subprocess.run([*install, str(RPM_PACKAGE)], check=True, timeout=600)

    receipt = rpm_recovery.recover(RPM_PACKAGE, Path("/"), manifest, retry)
    output = SMOKE_ROOT / RPM_RECOVERY
    atomic_write(output, json_bytes(receipt))
    output.chmod(0o444)


def clean_environment(
    fmt: str, package_rows: list[str], interfaces: list[str], uid: int, search_path: str
) -> dict[str, Any]:
    packages = {}
    for row in package_rows:
        name, version = row.split("\t", 1)
        if not name or not version or name in packages:
            raise ValueError("Package inventory has missing or duplicate package identities")
        packages[name] = version
    if not packages:
        raise ValueError("Empty runtime package inventory")
    present = {tool: shutil.which(tool, path=search_path) for tool in TOOLS}
    unexpected = [tool for tool, path in present.items() if path]
    headers = development_headers(fmt, packages)
    if unexpected or headers:
        raise ValueError(f"Development tools or headers are installed: {unexpected + headers}")
    if uid == 0 or interfaces != ["lo"]:
        raise ValueError("Clean package smoke requires an unprivileged user and only loopback")
    return {
        "format": fmt,
        "uid": uid,
        "interfaces": interfaces,
        "toolPaths": present,
        "packages": packages,
    }


def development_headers(fmt: str, packages: dict[str, str]) -> list[str]:
    return [
        name
        for name in packages
        if (name.rsplit(".", 1)[0] if fmt == "rpm" else name.split(":")[0]).endswith(
            ("-dev", "-devel")
        )
    ]


def observe(fmt: str) -> dict[str, Any]:
    rpm = fmt == "rpm"
    manifest_path = SMOKE_ROOT / "PROVENANCE.json"
    manifest = manifest_at(manifest_path)
    inventory_cmd = (
        ["rpm", "-qa", "--qf", "%{NAME}.%{ARCH}\t%{VERSION}-%{RELEASE}\n"]
        if rpm
        else ["dpkg-query", "-W", "-f=${binary:Package}\t${Version}\n"]
    )
    inventory = subprocess.check_output(inventory_cmd, text=True, timeout=30).splitlines()
    observed = clean_environment(
        fmt,
        inventory,
        sorted(p.name for p in Path("/sys/class/net").iterdir()),
        os.geteuid(),
        "/usr/local/bin:/usr/local/sbin:/usr/bin:/usr/sbin:/bin:/sbin",
    )
    bin_dir = Path("/usr/bin")
    owner = None
    recovery = {}
    if fmt == "portable":
        bin_dir = PORTABLE_ROOT / ("zoc-studio-" + manifest["source"]["version"]) / "bin"
        recovery["portableRecovery"] = checked_json(SMOKE_ROOT / PORTABLE_RECOVERY)
    else:
        if rpm:
            recovery["rpmRecovery"] = checked_json(SMOKE_ROOT / RPM_RECOVERY)
            owner_cmd = [
                "rpm",
                "--noplugins",
                "-qf",
                "--qf",
                rpm_recovery.RPM_IDENTITY,
                "/usr/bin/zoc-studio",
            ]
        else:
            recovery["debRecovery"] = checked_json(SMOKE_ROOT / DEB_RECOVERY)
            owner_cmd = ["dpkg-query", "-S", "/usr/bin/zoc-studio"]
        owner = subprocess.check_output(owner_cmd, text=True, timeout=10).strip()
        if not owner:
            raise ValueError("Package manager cannot identify the installed desktop owner")
        if not rpm:
            owner, separator, path = owner.partition(": ")
            if not separator or path != "/usr/bin/zoc-studio":
                raise ValueError("Debian desktop ownership is ambiguous")
    with contextlib.redirect_stdout(sys.stderr):
        observations = smoke(bin_dir, True, manifest_path, fmt=fmt, isolated_display=True)
    return {
        **observed,
        **recovery,
        "distribution": platform.freedesktop_os_release(),
        "binDir": str(bin_dir),
        "packageOwner": owner,
        "manifestSha256": digest(manifest_path),
        "checks": observations,
    }


def validate_observation(value: Any, report: dict[str, Any], manifest: dict[str, Any]) -> None:
    if not isinstance(value, dict) or not all(
        isinstance(value.get(field), dict) for field in ("distribution", "checks", "packages")
    ):
        raise ValueError("Expected a structured clean installation receipt")
    fmt = report["format"]
    distro, version = IMAGES[fmt].split(":")
    distribution = value["distribution"]
    checks = value["checks"]
    packages = value["packages"]
    owner = value.get("packageOwner")
    expected_bin = (
        str(PORTABLE_ROOT / ("zoc-studio-" + report["source"]["version"]) / "bin")
        if fmt == "portable"
        else "/usr/bin"
    )
    if (
        value["manifestSha256"] != report["manifestSha256"]
        or value["format"] != fmt
        or value["uid"] != 65534
        or value["interfaces"] != ["lo"]
        or value["binDir"] != expected_bin
        or "packageOwner" not in value
        or (owner is not None if fmt == "portable" else not isinstance(owner, str) or not owner)
        or value["toolPaths"] != dict.fromkeys(TOOLS)
        or not packages
        or any(
            not isinstance(name, str) or not name or not isinstance(version, str) or not version
            for name, version in packages.items()
        )
        or development_headers(fmt, packages)
        or distribution.get("ID") != distro
        or distribution.get("VERSION_ID") != version.removesuffix("-slim")
        or checks.get("workspaceService") != "ok"
        or checks.get("runtime") != {"status": "ok", "service": "agent-runtime"}
        or not isinstance(checks.get("supportedActions"), list)
        or "chat.submit" not in checks["supportedActions"]
        or type(checks.get("desktopUptimeMs")) is not int
        or checks["desktopUptimeMs"] < 10000
    ):
        raise ValueError(
            "Smoke receipt lacks the selected package, clean runtime or installed health observations"
        )
    if fmt == "portable":
        if value.get("portableRecovery") != portable_recovery_record(manifest):
            raise ValueError("Portable smoke lacks recovery evidence for the exact release archive")
    elif "portableRecovery" in value:
        raise ValueError("Native package smoke cannot report a portable recovery")
    if fmt == "rpm":
        expected_receipt = {**rpm_recovery.recovery_record(manifest), "installedPackage": owner}
        if (
            not isinstance(owner, str)
            or rpm_recovery.RPM_NEVRA.fullmatch(owner) is None
            or value.get("rpmRecovery") != expected_receipt
        ):
            raise ValueError("RPM smoke lacks recovery evidence for the exact archive and owner")
    elif "rpmRecovery" in value:
        raise ValueError("RPM recovery evidence requires the RPM smoke format")
    if fmt == "deb":
        recovery = value.get("debRecovery")
        if not isinstance(recovery, dict):
            raise ValueError("Debian smoke lacks interruption and recovery evidence")
        name = recovery.get("installedPackage")
        package_version = recovery.get("packageVersion")
        expected_deb = {
            **deb_recovery.recovery_record(manifest),
            "installedPackage": name,
            "packageVersion": package_version,
        }
        if (
            not isinstance(name, str)
            or deb_recovery.PACKAGE_NAME.fullmatch(name) is None
            or not isinstance(package_version, str)
            or deb_recovery.VERSION.fullmatch(package_version) is None
            or owner not in (name, f"{name}:amd64")
            or recovery != expected_deb
        ):
            raise ValueError("Debian smoke lacks recovery evidence for the exact archive and owner")
    elif "debRecovery" in value:
        raise ValueError("Debian recovery evidence requires the Debian smoke format")


def pinned_image(image: str, ref: Any) -> bool:
    repository = image.split(":")[0]
    return (
        isinstance(ref, str)
        and re.fullmatch(
            rf"(?:docker\.io/library/)?{re.escape(repository)}@sha256:[0-9a-f]{{64}}", ref
        )
        is not None
    )


def validate_clean_report(
    value: Any, manifest: dict[str, Any], manifest_sha256: str, fmt: str, backend: str
) -> None:
    """Recheck an earlier CI smoke against the exact installed release manifest."""
    entries = manifest["assets"]
    [asset] = [entry for entry in entries if asset_format(entry["name"]) == SUFFIX[fmt]]
    if (
        type(asset["bytes"]) is not int
        or asset["bytes"] <= 0
        or not re.fullmatch(r"[0-9a-f]{64}", asset["sha256"])
        or Path(asset["name"]).name != asset["name"]
    ):
        raise ValueError("The release manifest has an invalid package identity")
    if (
        not isinstance(value, dict)
        or type(value.get("schemaVersion")) is not int
        or value["schemaVersion"] != SCHEMA_VERSION
        or value.get("suite") != SUITE
        or value.get("status") != "passed"
        or value.get("stage") != "complete"
        or "error" in value
        or value.get("backend") != backend
        or value.get("format") != fmt
        or value.get("source") != manifest["source"]
        or value.get("engine") != manifest["engine"]
        or value.get("asset") != asset
        or value.get("manifestSha256") != manifest_sha256
        or value.get("baseImage") != IMAGES[fmt]
        or not pinned_image(IMAGES[fmt], value.get("baseDigest"))
        or not isinstance(value.get("installedImageId"), str)
        or not re.fullmatch(r"sha256:[0-9a-f]{64}", value["installedImageId"])
    ):
        raise ValueError(
            "Clean installation did not qualify this exact format, manifest and package"
        )
    validate_observation(value.get("observation"), value, manifest)


def image_digest(image: str) -> str:
    subprocess.run(["docker", "pull", "--platform", "linux/amd64", image], check=True, timeout=300)
    refs = json.loads(
        subprocess.check_output(
            ["docker", "image", "inspect", "--format", "{{json .RepoDigests}}", image],
            text=True,
            timeout=30,
        )
    )
    for ref in refs:
        if pinned_image(image, ref):
            return str(ref)
    raise ValueError("Pulled runtime base has no matching repository digest")


def clean_smoke(folder: Path, fmt: str, backend: str, output: Path) -> bool:
    report: dict[str, Any] = {
        "schemaVersion": SCHEMA_VERSION,
        "suite": SUITE,
        "backend": backend,
        "format": fmt,
        "status": "blocked",
        "stage": "verify-candidate",
    }
    output.parent.mkdir(parents=True, exist_ok=True)

    def publish() -> None:
        atomic_write(output, json_bytes(report))

    publish()
    try:
        path, manifest = candidate(folder, fmt, backend, ROOT)
        [entry] = [asset for asset in manifest["assets"] if asset["name"] == path.name]
        report.update(
            source=manifest["source"],
            engine=manifest["engine"],
            asset=entry,
            manifestSha256=digest(folder / "PROVENANCE.json"),
            baseImage=IMAGES[fmt],
            stage="resolve-base",
        )
        publish()
        base = image_digest(IMAGES[fmt])
        report.update(baseDigest=base, stage="install")
        publish()
        with tempfile.TemporaryDirectory(prefix="zoc-package-smoke-") as temporary:
            work = Path(temporary)
            context = work / "context"
            payload = context / "candidate"
            harness = context / "harness"
            payload.mkdir(parents=True)
            harness.mkdir()
            for name in HARNESS:
                shutil.copyfile(ROOT / "scripts" / name, harness / name)
            shutil.copyfile(folder / "PROVENANCE.json", harness / "PROVENANCE.json")
            shutil.copyfile(path, payload / ("package" + SUFFIX[fmt]))
            if (
                digest(payload / ("package" + SUFFIX[fmt])) != entry["sha256"]
                or digest(harness / "PROVENANCE.json") != report["manifestSha256"]
            ):
                raise ValueError("Candidate bytes changed while staging the clean installation")
            subprocess.run(
                [
                    "docker",
                    "build",
                    "--platform",
                    "linux/amd64",
                    "--no-cache",
                    "--iidfile",
                    str(work / "image-id"),
                    "--build-arg",
                    "BASE=" + base,
                    "--build-arg",
                    "FORMAT=" + fmt,
                    "-f",
                    str(ROOT / "scripts/fixtures/clean-install.Dockerfile"),
                    str(context),
                ],
                check=True,
                timeout=1100,
            )
            installed = (work / "image-id").read_text().strip()
            if not re.fullmatch(r"sha256:[0-9a-f]{64}", installed):
                raise ValueError("Build did not return an immutable installed image ID")
            report.update(installedImageId=installed, stage="offline-smoke")
            publish()
            try:
                raw = subprocess.check_output(
                    [
                        "docker",
                        "run",
                        "--rm",
                        "--name",
                        work.name,
                        "--platform",
                        "linux/amd64",
                        "--network",
                        "none",
                        "--read-only",
                        "--user",
                        "65534:65534",
                        "--cap-drop",
                        "ALL",
                        "--security-opt",
                        "no-new-privileges",
                        "--tmpfs",
                        "/tmp:rw,exec,nosuid,nodev,mode=1777,size=2g",
                        "--shm-size",
                        "256m",
                        installed,
                        "python3",
                        "-B",
                        str(SMOKE_ROOT / "clean_linux_install.py"),
                        "observe",
                        fmt,
                    ],
                    text=True,
                    timeout=180,
                )
            except subprocess.TimeoutExpired:
                subprocess.run(["docker", "rm", "--force", work.name], timeout=30, check=False)
                raise
            observed = json.loads(raw)
            validate_observation(observed, report, manifest)
            report.update(status="passed", stage="complete", observation=observed)
    except (
        OSError,
        ValueError,
        KeyError,
        TypeError,
        tarfile.TarError,
        subprocess.SubprocessError,
    ) as error:
        report["error"] = str(error)
        print(error, file=sys.stderr)
    publish()
    return "error" not in report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    commands = parser.add_subparsers(dest="action", required=True)
    commands.add_parser("install-portable")
    commands.add_parser("install-rpm")
    commands.add_parser("install-deb")
    observe_args = commands.add_parser("observe")
    observe_args.add_argument("format", choices=SUFFIX)
    host = commands.add_parser("run")
    host.add_argument("--installers", required=True, type=Path)
    host.add_argument("--format", required=True, choices=SUFFIX)
    host.add_argument("--backend", required=True, choices=("off", "vulkan"))
    host.add_argument("--output", required=True, type=Path)
    args = parser.parse_args()
    if args.action == "install-portable":
        install_portable()
    elif args.action == "install-rpm":
        install_rpm()
    elif args.action == "install-deb":
        install_deb()
    elif args.action == "observe":
        print(json.dumps(observe(args.format), allow_nan=False))
    elif not clean_smoke(args.installers, args.format, args.backend, args.output):
        return 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
