"""Interrupt a verified RPM payload in a disposable Linux installation root."""

from __future__ import annotations

import hashlib
import importlib
import multiprocessing
import os
import re
import signal
import stat
import subprocess
import time
from collections.abc import Callable, Iterator
from multiprocessing.connection import Connection
from pathlib import Path
from typing import Any

from release_manifest import asset_format, digest, installed_executables, regular_file
from verify_linux_packages import MAX_PACKAGE_BYTES, safe_name

RPM_IDENTITY = "%{NEVRA}\n"
RPM_NAME = re.compile(r"[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}")
RPM_NEVRA = re.compile(
    r"[a-zA-Z0-9][a-zA-Z0-9._+-]{0,127}-(?:[0-9]{1,10}:)?"
    r"[a-zA-Z0-9._+~^]+-[a-zA-Z0-9._+~^]+\.x86_64"
)


def recovery_record(manifest: dict[str, Any]) -> dict[str, str]:
    [asset] = [row for row in manifest["assets"] if asset_format(row["name"]) == ".rpm"]
    [desktop] = [row for row in installed_executables(manifest, "rpm") if row["name"] == "zoc-studio"]
    return {
        "archiveSha256": asset["sha256"],
        "stagedDesktopSha256": desktop["sha256"],
        "signal": "SIGKILL",
        "interruptedAt": "rpm-payload",
        "outcome": "installed-after-retry",
    }


def load_rpm() -> Any:
    try:
        return importlib.import_module("rpm")
    except ImportError:
        raise ValueError("The RPM interruption harness needs system Python RPM bindings") from None


def payload_files(rpm: Any, header: Any) -> tuple[str, ...]:
    files = []
    for name, mode in zip(header[rpm.RPMTAG_FILENAMES], header[rpm.RPMTAG_FILEMODES], strict=True):
        if stat.S_ISDIR(mode):
            continue
        if not stat.S_ISREG(mode) or not name.startswith("/") or ";" in name:
            raise ValueError("Unexpected RPM payload file type or name")
        relative = safe_name(name[1:])
        if relative != name[1:]:
            raise ValueError("Aliased RPM payload file refused")
        files.append(relative)
    if len(files) != len(set(files)) or "usr/bin/zoc-studio" not in files:
        raise ValueError("RPM payload lacks unique files and the desktop executable")
    return tuple(files)


def staged_files(root: Path, files: tuple[str, ...], tid: int) -> Iterator[Path]:
    for relative in files:
        path = root / f"{relative};{tid:08x}"
        if not path.parent.resolve().is_relative_to(root):
            raise ValueError("RPM staging path escaped the installation root")
        yield path


def pause_unpack(
    package: Path, root: Path, desktop_size: int, checkpoint: Connection, upgrading: bool
) -> None:
    rpm = load_rpm()
    transaction = rpm.TransactionSet(str(root))
    transaction.setFlags(rpm.RPMTRANS_FLAG_NOPLUGINS)
    # The immutable release archive is checked against provenance by the parent.
    # Local candidates are unsigned and librpm still checks package and file digests.
    transaction.setVSFlags(rpm.RPMVSF_MASK_NOSIGNATURES)
    transaction.setVfyLevel(rpm.RPMSIG_DIGEST_TYPE)
    with checkpoint, package.open("rb") as source:
        header = transaction.hdrFromFdno(source.fileno())
        files = payload_files(rpm, header)
        tid = transaction.tid
        if not 0 < tid < 2**32 or any(
            os.path.lexists(path) for path in staged_files(root, files, tid)
        ):
            raise ValueError("RPM transaction staging files already exist or its ID is invalid")
        transaction.addInstall(header, str(package), "u" if upgrading else "i")
        if transaction.check():
            raise ValueError("Resolve the release RPM dependencies before the interruption")
        transaction.order()
        descriptor = None

        def callback(event: int, amount: int, total: int, _key: Any, _data: Any) -> int | None:
            nonlocal descriptor
            if event == rpm.RPMCALLBACK_INST_OPEN_FILE:
                descriptor = os.dup(source.fileno())
                os.lseek(descriptor, 0, os.SEEK_SET)
                return descriptor
            if event == rpm.RPMCALLBACK_INST_CLOSE_FILE and descriptor is not None:
                os.close(descriptor)
                descriptor = None
            if event == rpm.RPMCALLBACK_INST_PROGRESS and 0 < amount < total:
                # librpm calls this while unpacking inside the selected root.
                staged = Path(f"/usr/bin/zoc-studio;{tid:08x}")
                if staged.is_file() and staged.stat().st_size == desktop_size:
                    checkpoint.send_bytes(tid.to_bytes(4, "big"))
                    checkpoint.recv_bytes(1)
                    raise RuntimeError("Interrupted RPM worker resumed unexpectedly")
            return None

        try:
            transaction.run(callback, None)
        finally:
            if descriptor is not None:
                os.close(descriptor)
    raise ValueError("RPM exited without reaching the interruption checkpoint")


def rpm_query(root: Path, *arguments: str) -> subprocess.CompletedProcess[str]:
    return subprocess.run(
        ["rpm", "--root", str(root), "--noplugins", *arguments],
        env={"PATH": "/usr/bin:/bin", "LC_ALL": "C"},
        stdin=subprocess.DEVNULL,
        capture_output=True,
        text=True,
        timeout=30,
        check=False,
    )


def require_uninstalled(root: Path, name: str) -> None:
    query = rpm_query(root, "-q", "--", name)
    if (
        query.returncode != 1
        or query.stderr
        or query.stdout.strip() != f"package {name} is not installed"
    ):
        raise ValueError("RPM database does not show a clean, uninstalled candidate")


def require_installed(root: Path, name: str, expected: str) -> None:
    query = rpm_query(root, "-q", "--qf", RPM_IDENTITY, "--", name)
    if query.returncode or query.stderr or query.stdout.splitlines() != [expected]:
        raise ValueError("RPM database differs from the pinned installed package")


def interrupt(package: Path, root: Path, desktop_size: int, *, upgrading: bool = False) -> int:
    context = multiprocessing.get_context("spawn")
    parent, child = context.Pipe()
    with parent, child:
        worker = context.Process(
            target=pause_unpack, args=(package, root, desktop_size, child, upgrading)
        )
        worker.start()
        child.close()
        try:
            if not parent.poll(180):
                raise TimeoutError("RPM did not reach the payload checkpoint")
            try:
                checkpoint = parent.recv_bytes(4)
            except EOFError:
                raise ValueError("RPM worker exited before the payload checkpoint") from None
        finally:
            if worker.is_alive():
                worker.kill()
            worker.join(timeout=10)
            exitcode = worker.exitcode
            if exitcode is None:
                raise TimeoutError("Interrupted RPM worker did not exit")
            worker.close()
    if exitcode != -signal.SIGKILL or len(checkpoint) != 4:
        raise ValueError("RPM did not stop during the observed payload transaction")
    return int.from_bytes(checkpoint, "big")


def recover(
    package: Path,
    root: Path,
    manifest: dict[str, Any],
    retry: Callable[[], None],
    *,
    prior_nevra: str | None = None,
) -> dict[str, str]:
    root = root.resolve(strict=True)
    receipt = recovery_record(manifest)
    [asset] = [row for row in manifest["assets"] if asset_format(row["name"]) == ".rpm"]
    records = installed_executables(manifest, "rpm")
    [desktop] = [row for row in records if row["name"] == "zoc-studio"]
    regular_file(package)
    size = package.stat().st_size
    if not 0 < size <= MAX_PACKAGE_BYTES or size != asset["bytes"]:
        raise ValueError("RPM archive size differs from provenance")
    rpm = load_rpm()
    transaction = rpm.TransactionSet(str(root))
    transaction.setVSFlags(rpm.RPMVSF_MASK_NOSIGNATURES)
    with package.open("rb") as source:
        if hashlib.file_digest(source, "sha256").hexdigest() != receipt["archiveSha256"]:
            raise ValueError("RPM archive bytes differ from provenance")
        source.seek(0)
        header = transaction.hdrFromFdno(source.fileno())
    name = header[rpm.RPMTAG_NAME]
    installed = header[rpm.RPMTAG_NEVRA]
    if not isinstance(name, str) or RPM_NAME.fullmatch(name) is None:
        raise ValueError("Invalid candidate RPM package name")
    if (
        not isinstance(installed, str)
        or not installed.startswith(name + "-")
        or RPM_NEVRA.fullmatch(installed) is None
    ):
        raise ValueError("Invalid candidate RPM identity")
    files = payload_files(rpm, header)
    del transaction

    if prior_nevra is None:
        require_uninstalled(root, name)
        tid = interrupt(package, root, desktop["bytes"])
        require_uninstalled(root, name)
    else:
        if (
            prior_nevra == installed
            or not prior_nevra.startswith(name + "-")
            or RPM_NEVRA.fullmatch(prior_nevra) is None
        ):
            raise ValueError("Expected a different prior RPM release of the same package")
        require_installed(root, name, prior_nevra)
        tid = interrupt(package, root, desktop["bytes"], upgrading=True)
        require_installed(root, name, prior_nevra)
        receipt["priorInstalledPackage"] = prior_nevra
    staged_desktop = root / f"usr/bin/zoc-studio;{tid:08x}"
    regular_file(staged_desktop)
    if digest(staged_desktop) != receipt["stagedDesktopSha256"]:
        raise ValueError("Interrupted RPM payload staged a different desktop")
    for staged in staged_files(root, files, tid):
        try:
            info = staged.lstat()
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid():
            raise ValueError("Refusing to remove an unexpected RPM staging object")
        staged.unlink()
    # librpm uses second-resolution transaction IDs in staged file names.
    deadline = time.monotonic() + 5
    while int(time.time()) <= tid:
        if time.monotonic() >= deadline:
            raise TimeoutError("RPM retry could not obtain a fresh transaction ID")
        time.sleep(0.05)
    retry()
    require_installed(root, name, installed)
    for record in records:
        executable = record["name"]
        if not re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}", executable):
            raise ValueError("Invalid RPM executable name in provenance")
        relative = f"/usr/bin/{executable}"
        owner = rpm_query(root, "-qf", "--qf", RPM_IDENTITY, "--", relative)
        if owner.returncode or owner.stderr or owner.stdout.strip() != installed:
            raise ValueError("Recovered RPM does not own every release executable")
        binary = root / relative.lstrip("/")
        regular_file(binary)
        if (
            binary.stat().st_size != record["bytes"]
            or not os.access(binary, os.X_OK)
            or digest(binary) != record["sha256"]
        ):
            raise ValueError("Recovered RPM executable bytes differ from provenance")
    return {**receipt, "installedPackage": installed}
