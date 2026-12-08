"""Interrupt dpkg during a verified payload in a disposable installation root."""

from __future__ import annotations

import contextlib
import os
import re
import shlex
import signal
import subprocess
import sys
import tarfile
import tempfile
import time
from collections.abc import Callable
from pathlib import Path
from typing import Any, BinaryIO, cast

from release_manifest import asset_format, digest, installed_executables, regular_file
from verify_linux_packages import MAX_PACKAGE_BYTES, BoundedReader, BoundedTarInfo, safe_name

PATH = "/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin"
DPKG_DEB = "/usr/bin/dpkg-deb"
HEADER = "${Package}\t${Version}\t${Architecture}\n"
STATUS = "${db:Status-Status}\n"
PACKAGE_NAME = re.compile(r"[a-z0-9][a-z0-9+.-]{1,127}")
VERSION = re.compile(r"[0-9][0-9A-Za-z.+:~\-]{0,198}")


def recovery_record(manifest: dict[str, Any]) -> dict[str, str]:
    [asset] = [row for row in manifest["assets"] if asset_format(row["name"]) == ".deb"]
    [desktop] = [row for row in installed_executables(manifest, "deb") if row["name"] == "zoc-studio"]
    return {
        "archiveSha256": asset["sha256"],
        "stagedDesktopSha256": desktop["sha256"],
        "signal": "SIGKILL",
        "interruptedAt": "dpkg-unpack",
        "interruptedStatus": "half-installed",
        "outcome": "installed-after-retry",
    }


def deb_command(*args: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        args,
        env={"PATH": PATH, "LC_ALL": "C"},
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


def package_status(root: Path, name: str) -> str:
    query = deb_command(
        "/usr/bin/dpkg-query",
        "--admindir",
        str(root / "var/lib/dpkg"),
        "--showformat=" + HEADER.rstrip("\n") + "\t" + STATUS,
        "--show",
        "--",
        name,
    )
    if (
        query.returncode == 1
        and not query.stdout
        and query.stderr.strip() == f"dpkg-query: no packages found matching {name}"
    ):
        return ""
    if query.returncode or query.stderr:
        raise ValueError("Debian package database query failed")
    return query.stdout


def kill_group(process: subprocess.Popen[bytes]) -> int:
    # The group leader remains unreaped until after signaling its owned group.
    with contextlib.suppress(ProcessLookupError):
        os.killpg(process.pid, signal.SIGKILL)
    return process.wait(timeout=10)


def desktop_boundary(package: Path, size: int) -> int:
    with subprocess.Popen(
        [DPKG_DEB, "--fsys-tarfile", str(package)],
        stdout=subprocess.PIPE,
        stdin=subprocess.DEVNULL,
        start_new_session=True,
    ) as process:
        assert process.stdout is not None
        reader = BoundedReader(process.stdout)
        try:
            with tarfile.open(
                fileobj=cast(BinaryIO, reader), mode="r|", tarinfo=BoundedTarInfo
            ) as archive:
                for member in archive:
                    if member.name in {".", "./"} or safe_name(member.name) != "usr/bin/zoc-studio":
                        continue
                    if not member.isfile() or member.issparse() or member.size != size:
                        raise ValueError("Debian desktop payload differs from provenance")
                    # Forward the native tar stream through this member's padding.
                    # The remaining headers and tar terminator stay withheld.
                    offset = member.offset_data + ((size + 511) // 512) * 512
                    if not 0 < offset <= MAX_PACKAGE_BYTES:
                        raise ValueError("Debian payload checkpoint exceeds the byte limit")
                    return offset
        finally:
            reader.close()
            kill_group(process)
    raise ValueError("Debian release lacks the desktop payload")


def stream_payload(args: list[str]) -> None:
    package = os.environ["ZOC_DEB_INTERRUPT_ARCHIVE"]
    if args != ["--fsys-tarfile", package]:
        os.execv(DPKG_DEB, [DPKG_DEB, *args])
    remaining = int(os.environ["ZOC_DEB_INTERRUPT_BOUNDARY"])
    if not 0 < remaining <= MAX_PACKAGE_BYTES:
        raise ValueError("Invalid Debian payload checkpoint")
    with subprocess.Popen(
        [DPKG_DEB, *args], stdout=subprocess.PIPE, stdin=subprocess.DEVNULL
    ) as process:
        assert process.stdout is not None
        while remaining:
            block = process.stdout.read(min(1024 * 1024, remaining))
            if not block:
                raise ValueError("Native Debian decoder ended before the checkpoint")
            sys.stdout.buffer.write(block)
            sys.stdout.buffer.flush()
            remaining -= len(block)
        Path(os.environ["ZOC_DEB_INTERRUPT_READY"]).touch(mode=0o600, exist_ok=False)
        signal.pause()
        raise RuntimeError("Interrupted Debian payload stream resumed unexpectedly")


def interrupt(package: Path, root: Path, size: int, boundary: int) -> None:
    staged = root / "usr/bin/zoc-studio.dpkg-new"
    if not staged.parent.resolve().is_relative_to(root) or os.path.lexists(staged):
        raise ValueError("Expected a private, empty Debian desktop staging path")
    with tempfile.TemporaryDirectory(prefix="zoc-deb-interrupt-") as temporary:
        folder = Path(temporary)
        wrapper = folder / "dpkg-deb"
        wrapper.write_text(
            "#!/bin/sh\nexec "
            + shlex.join([sys.executable, str(Path(__file__).resolve()), "stream"])
            + ' "$@"\n',
            encoding="utf-8",
        )
        wrapper.chmod(0o700)
        marker = folder / "stream-held"
        env = {
            "PATH": f"{folder}:{PATH}",
            "LC_ALL": "C",
            "DEBIAN_FRONTEND": "noninteractive",
            "ZOC_DEB_INTERRUPT_ARCHIVE": str(package),
            "ZOC_DEB_INTERRUPT_BOUNDARY": str(boundary),
            "ZOC_DEB_INTERRUPT_READY": str(marker),
        }
        with subprocess.Popen(
            ["/usr/bin/dpkg", "--root", str(root), "--unpack", str(package)],
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=sys.stderr,
            start_new_session=True,
        ) as process:
            try:
                deadline = time.monotonic() + 180
                while True:
                    if os.waitid(os.P_PID, process.pid, os.WEXITED | os.WNOHANG | os.WNOWAIT):
                        raise ValueError("dpkg exited before the held payload checkpoint")
                    if marker.is_file() and staged.is_file() and staged.stat().st_size == size:
                        break
                    if time.monotonic() >= deadline:
                        raise TimeoutError("dpkg did not stage the desktop at the held checkpoint")
                    time.sleep(0.05)
            finally:
                result = kill_group(process)
    if result != -signal.SIGKILL:
        raise ValueError("dpkg was not killed during the observed payload transaction")


def reinstall(package: Path) -> None:
    env = {"PATH": PATH, "LC_ALL": "C", "DEBIAN_FRONTEND": "noninteractive"}
    subprocess.run(["/usr/bin/dpkg", "--configure", "-a"], env=env, check=True, timeout=180)
    subprocess.run(
        [
            "/usr/bin/apt-get",
            "-y",
            "--no-install-recommends",
            "--reinstall",
            "install",
            str(package),
        ],
        env=env,
        check=True,
        timeout=600,
    )


def recover(
    package: Path,
    root: Path,
    manifest: dict[str, Any],
    retry: Callable[[], None],
    *,
    prior_version: str | None = None,
) -> dict[str, str]:
    root = root.resolve(strict=True)
    regular_file(package)
    package = package.resolve(strict=True)
    receipt = recovery_record(manifest)
    [asset] = [row for row in manifest["assets"] if asset_format(row["name"]) == ".deb"]
    records = installed_executables(manifest, "deb")
    [desktop] = [row for row in records if row["name"] == "zoc-studio"]
    size = package.stat().st_size
    if (
        not 0 < size <= MAX_PACKAGE_BYTES
        or size != asset["bytes"]
        or digest(package) != asset["sha256"]
    ):
        raise ValueError("Debian archive bytes differ from provenance")
    header = deb_command(DPKG_DEB, "--showformat=" + HEADER, "--show", str(package))
    fields = header.stdout.strip().split("\t")
    if header.returncode or header.stderr or len(fields) != 3:
        raise ValueError("Unable to identify the selected Debian release")
    name, version, architecture = fields
    if (
        PACKAGE_NAME.fullmatch(name) is None
        or VERSION.fullmatch(version) is None
        or architecture != "amd64"
    ):
        raise ValueError("Invalid candidate Debian package identity")
    before = package_status(root, name)
    interrupted_version = version
    if prior_version is None:
        if before:
            raise ValueError("Expected an uninstalled Debian candidate before interruption")
    else:
        order = deb_command("/usr/bin/dpkg", "--compare-versions", prior_version, "lt", version)
        if order.returncode or before != f"{name}\t{prior_version}\t{architecture}\tinstalled\n":
            raise ValueError("Expected the pinned prior Debian package and a newer candidate")
        interrupted_version = prior_version
        receipt["priorPackageVersion"] = prior_version
    boundary = desktop_boundary(package, desktop["bytes"])
    interrupt(package, root, desktop["bytes"], boundary)
    prefix = f"{name}\t{version}\t{architecture}\t"
    if (
        package_status(root, name)
        != f"{name}\t{interrupted_version}\t{architecture}\thalf-installed\n"
    ):
        raise ValueError("Interrupted dpkg did not leave the expected half-installed package")
    staged = root / "usr/bin/zoc-studio.dpkg-new"
    regular_file(staged)
    if digest(staged) != receipt["stagedDesktopSha256"]:
        raise ValueError("Interrupted dpkg payload staged a different desktop")
    retry()
    if package_status(root, name) != prefix + "installed\n":
        raise ValueError("Debian retry did not configure the selected package")
    for record in records:
        executable = record["name"]
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", executable):
            raise ValueError("Invalid Debian executable name in provenance")
        path = f"/usr/bin/{executable}"
        owner = deb_command(
            "/usr/bin/dpkg-query", "--admindir", str(root / "var/lib/dpkg"), "--search", "--", path
        )
        if (
            owner.returncode
            or owner.stderr
            or owner.stdout.strip() not in {f"{name}: {path}", f"{name}:{architecture}: {path}"}
        ):
            raise ValueError("Recovered Debian package does not own every release executable")
        binary = root / path.lstrip("/")
        regular_file(binary)
        if (
            binary.stat().st_size != record["bytes"]
            or not os.access(binary, os.X_OK)
            or digest(binary) != record["sha256"]
            or os.path.lexists(binary.with_name(binary.name + ".dpkg-new"))
        ):
            raise ValueError("Recovered Debian executable bytes or staging differ from provenance")
    return {**receipt, "installedPackage": name, "packageVersion": version}


if __name__ == "__main__":
    if len(sys.argv) < 2 or sys.argv[1] != "stream":
        raise SystemExit("This helper is called by the clean Debian install harness")
    stream_payload(sys.argv[2:])
