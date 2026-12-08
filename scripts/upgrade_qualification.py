#!/usr/bin/env python3
"""Socket-free upgrade file-preservation evidence. Feature: zoc-agent-chat-rebuild.

The runner supplies pinned release manifests, seeded private state and stopped-app
phases. The packaged contract also checks exact release archives, native package
ownership and portable installation paths. The runner performs the installation.
OS keychain reopen, mounted behavior and interrupted installation remain separate gates.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import tarfile
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager, suppress
from pathlib import Path, PurePosixPath
from typing import Any
from uuid import uuid4

from clean_linux_install import SUFFIX
from release_manifest import installed_executables, update_profile
from verify_linux_packages import tar_entries, verify_entries

SCHEMA = 1
SUITE = "linux-upgrade-preservation-v1"
PACKAGE_SCHEMA = 2
PACKAGE_SUITE = "linux-upgrade-preservation-v2"
DEB_FIELDS = "${Package}\\t${Version}\\t${Architecture}"
RPM_FIELDS = "%{NAME}\\t%{EPOCHNUM}\\t%{VERSION}\\t%{RELEASE}\\t%{ARCH}\\n"
CATEGORIES = (
    "settings",
    "models",
    "knowledge",
    "sessions",
    "drafts",
    "tasks",
    "checkpoints",
    "secrets",
)
ROOTS = {"home", "workspace", "models"}
EXECUTABLES = {
    "zoc-studio",
    "zoc-studio-agent",
    "zoc-studio-agent-runtime",
    "zoc-studio-hotpath",
    "llama-server",
}
MAX_JSON_BYTES = 16 * 1024 * 1024
MAX_ENTRIES = 256
MAX_NODES = 20_000
MAX_DEPTH = 32
MAX_FILE_BYTES = 64 * 1024**3
MAX_TOTAL_BYTES = 256 * 1024**3
CHUNK_BYTES = 1024 * 1024
HASH = re.compile(r"[0-9a-f]{64}\Z")
IDENTIFIER = re.compile(r"[a-z][a-z0-9-]{0,63}\Z")
VERSION = re.compile(
    r"(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?\Z"
)
SAFE_DIRECTORY_SUPPORT = (
    hasattr(os, "O_NOFOLLOW")
    and hasattr(os, "O_DIRECTORY")
    and all(
        function in os.supports_dir_fd
        for function in (os.open, os.stat, os.mkdir, os.unlink, os.link)
    )
)


class PreservationError(ValueError):
    """Untrusted, incomplete, changed or unsafe evidence cannot establish preservation."""


def exact(value: Any, keys: set[str], label: str) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != keys:
        raise PreservationError(f"Invalid {label} fields")
    return value


def digest_value(value: Any) -> str:
    if not isinstance(value, str) or HASH.fullmatch(value) is None:
        raise PreservationError("An exact lowercase SHA256 is required")
    return value


def absolute(value: Any) -> Path:
    if not isinstance(value, str) or not value or len(value) > 4096 or "\x00" in value:
        raise PreservationError("An absolute bounded path is required")
    path = Path(value)
    if not path.is_absolute() or ".." in path.parts or str(path) != value:
        raise PreservationError("Path aliases and relative paths are refused")
    return path


def relative(value: Any) -> str:
    if not isinstance(value, str) or not value or len(value.encode()) > 2048:
        raise PreservationError("A bounded relative state path is required")
    path = PurePosixPath(value)
    if (
        path.is_absolute()
        or any(part in {".", ".."} for part in path.parts)
        or path.as_posix() != value
        or any(ord(char) < 32 for char in value)
    ):
        raise PreservationError("Unsafe state path")
    return value


def identity(record: os.stat_result) -> tuple[int, int, int, int, int, int]:
    return (
        record.st_dev,
        record.st_ino,
        record.st_size,
        record.st_mode,
        record.st_mtime_ns,
        record.st_ctime_ns,
    )


@contextmanager
def directory(path: Path) -> Iterator[int]:
    """Pin every ancestor without following symbolic links, then recheck on exit."""
    if not SAFE_DIRECTORY_SUPPORT:
        raise PreservationError("Safe descriptor-relative evidence reads are unavailable")
    absolute(str(path))
    opened: list[tuple[int, int | None, str]] = []
    try:
        parent: int | None = None
        for name in (path.anchor, *path.parts[1:]):
            descriptor = os.open(
                name,
                os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0),
                dir_fd=parent,
            )
            opened.append((descriptor, parent, name))
            parent = descriptor
        assert parent is not None
        yield parent
        for descriptor, ancestor, name in opened:
            current = os.stat(name, dir_fd=ancestor, follow_symlinks=False)
            captured = os.fstat(descriptor)
            if not stat.S_ISDIR(current.st_mode) or (current.st_dev, current.st_ino) != (
                captured.st_dev,
                captured.st_ino,
            ):
                raise PreservationError("Evidence directory changed")
    finally:
        for descriptor, _, _ in reversed(opened):
            os.close(descriptor)


@contextmanager
def relative_parent(root: int, path: str) -> Iterator[tuple[int, str]]:
    parts = PurePosixPath(relative(path)).parts
    descriptors: list[tuple[int, int, str]] = []
    parent = root
    try:
        for name in parts[:-1]:
            descriptor = os.open(
                name,
                os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0),
                dir_fd=parent,
            )
            descriptors.append((descriptor, parent, name))
            parent = descriptor
        yield parent, parts[-1]
        for descriptor, ancestor, name in descriptors:
            opened = os.fstat(descriptor)
            current = os.stat(name, dir_fd=ancestor, follow_symlinks=False)
            if not stat.S_ISDIR(current.st_mode) or (current.st_dev, current.st_ino) != (
                opened.st_dev,
                opened.st_ino,
            ):
                raise PreservationError("State ancestor changed")
    finally:
        for descriptor, _, _ in reversed(descriptors):
            os.close(descriptor)


def read_file(
    parent: int, name: str, limit: int, *, contents: bool = False
) -> tuple[dict[str, Any], bytes | None, tuple[int, int, int, int, int, int]]:
    initial = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if not stat.S_ISREG(initial.st_mode) or initial.st_size > limit:
        raise PreservationError("Evidence must be a bounded regular file")
    descriptor = os.open(
        name,
        os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0),
        dir_fd=parent,
    )
    hasher = hashlib.sha256()
    data = bytearray() if contents else None
    size = 0
    with os.fdopen(descriptor, "rb") as handle:
        before = os.fstat(handle.fileno())
        if identity(before) != identity(initial) or not stat.S_ISREG(before.st_mode):
            raise PreservationError("Evidence changed while opening")
        while chunk := handle.read(min(CHUNK_BYTES, initial.st_size - size + 1)):
            size += len(chunk)
            if size > initial.st_size or size > limit:
                raise PreservationError("Evidence changed or exceeded its byte bound")
            hasher.update(chunk)
            if data is not None:
                data.extend(chunk)
        after = os.fstat(handle.fileno())
    current = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if (
        size != initial.st_size
        or identity(before) != identity(after)
        or identity(after) != identity(current)
    ):
        raise PreservationError("Evidence changed while hashing")
    return (
        {
            "bytes": size,
            "sha256": hasher.hexdigest(),
            "mode": stat.S_IMODE(initial.st_mode),
            "uid": initial.st_uid,
            "gid": initial.st_gid,
        },
        bytes(data) if data is not None else None,
        identity(current),
    )


def no_duplicates(pairs: list[tuple[str, Any]]) -> dict[str, Any]:
    value: dict[str, Any] = {}
    for key, item in pairs:
        if key in value:
            raise PreservationError("Duplicate JSON fields are refused")
        value[key] = item
    return value


def load_json(path: Path, expected: str) -> dict[str, Any]:
    with directory(path.parent) as parent:
        record, data, _ = read_file(parent, path.name, MAX_JSON_BYTES, contents=True)
    if record["sha256"] != digest_value(expected):
        raise PreservationError("Pinned evidence hash differs")
    assert data is not None
    try:
        value = json.loads(
            data,
            object_pairs_hook=no_duplicates,
            parse_constant=lambda _: (_ for _ in ()).throw(
                PreservationError("Non-finite JSON values are refused")
            ),
        )
    except (ValueError, UnicodeError, RecursionError) as error:
        raise PreservationError("Evidence JSON is unreadable") from error
    if not isinstance(value, dict):
        raise PreservationError("Evidence JSON must be an object")
    return value


def version_key(value: Any) -> tuple[int, int, int, int, tuple[tuple[int, int | str], ...]]:
    match = VERSION.fullmatch(value) if isinstance(value, str) and len(value) <= 128 else None
    if match is None:
        raise PreservationError("Release requires a semantic version")
    prerelease, build = match.group(4), match.group(5)
    parts: list[tuple[int, int | str]] = []
    for text in (prerelease, build):
        if text is not None and any(not item for item in text.split(".")):
            raise PreservationError("Release has an invalid semantic version")
    if prerelease:
        for item in prerelease.split("."):
            if item.isdigit():
                if len(item) > 1 and item.startswith("0"):
                    raise PreservationError("Release has an invalid numeric prerelease")
                parts.append((0, int(item)))
            else:
                parts.append((1, item))
    return (
        int(match.group(1)),
        int(match.group(2)),
        int(match.group(3)),
        int(prerelease is None),
        tuple(parts),
    )


def release(
    reference: Any, package_format: str | None = None, *, qualification: bool = False
) -> dict[str, Any]:
    fields = {"path", "sha256"}
    if package_format is not None:
        fields.add("packagePath")
    reference = exact(reference, fields, "release reference")
    manifest = load_json(absolute(reference["path"]), reference["sha256"])
    if type(manifest.get("schemaVersion")) is not int or manifest["schemaVersion"] != 1:
        raise PreservationError("Unsupported release manifest schema")
    source = exact(manifest.get("source"), {"version", "commit", "tag", "dirty"}, "release source")
    version_key(source["version"])
    if (
        source["dirty"] is not False
        or source["tag"] != "v" + source["version"]
        or not isinstance(source["commit"], str)
        or re.fullmatch(r"[0-9a-f]{40}", source["commit"]) is None
    ):
        raise PreservationError("A clean VERSION-matching tagged release is required")
    platform = manifest.get("platform")
    if (
        not isinstance(platform, dict)
        or platform.get("os") != "linux"
        or platform.get("target") != "x86_64-unknown-linux-gnu"
    ):
        raise PreservationError("Only the Linux x86_64 runner contract is supported")
    try:
        profile = update_profile(manifest, qualification=qualification)
        binaries = installed_executables(manifest, package_format)
    except ValueError as error:
        raise PreservationError(str(error)) from error
    if len(binaries) != len(EXECUTABLES):
        raise PreservationError("All five installed executable identities are required")
    checked: dict[str, dict[str, Any]] = {}
    for value in binaries:
        record = exact(value, {"name", "sha256", "bytes"}, "release executable")
        name = record["name"]
        if (
            not isinstance(name, str)
            or name not in EXECUTABLES
            or name in checked
            or type(record["bytes"]) is not int
            or not 0 < record["bytes"] <= MAX_FILE_BYTES
        ):
            raise PreservationError("Invalid or duplicate release executable")
        digest_value(record["sha256"])
        checked[name] = record
    result: dict[str, Any] = {
        "manifestSha256": reference["sha256"],
        "version": source["version"],
        "commit": source["commit"],
        "executables": checked,
    }
    if profile is not None:
        engine = manifest.get("engine")
        backend = engine.get("backend") if isinstance(engine, dict) else None
        if backend not in ("off", "vulkan"):
            raise PreservationError("Signed update qualification requires the CPU or Vulkan backend")
        result["updateQualification"] = profile
        result["engineBackend"] = backend
    if package_format is not None:
        package = absolute(reference["packagePath"])
        assets = manifest.get("assets")
        if not isinstance(assets, list) or not 1 <= len(assets) <= MAX_ENTRIES:
            raise PreservationError("Release provenance has invalid package entries")
        matches = [
            item for item in assets if isinstance(item, dict) and item.get("name") == package.name
        ]
        if len(matches) != 1 or not package.name.endswith(SUFFIX[package_format]):
            raise PreservationError("Selected archive is absent from the release package manifest")
        asset = exact(matches[0], {"name", "sha256", "bytes"}, "release package")
        digest_value(asset["sha256"])
        if type(asset["bytes"]) is not int or not 0 < asset["bytes"] <= MAX_FILE_BYTES:
            raise PreservationError("Release package size is out of bounds")
        result.update(asset=asset, packagePath=package)
    return result


def contract(path: Path, expected: str) -> dict[str, Any]:
    raw = load_json(path, expected)
    version = raw.get("schemaVersion")
    if type(version) is not int or version not in {SCHEMA, PACKAGE_SCHEMA}:
        raise PreservationError("Unsupported runner contract identity")
    package_checks = version == PACKAGE_SCHEMA
    signed_update = "updateQualification" in raw
    if signed_update and (not package_checks or raw["updateQualification"] is not True):
        raise PreservationError("Signed update qualification requires an explicit native package contract")
    value = exact(
        raw,
        {
            "schemaVersion",
            "suite",
            "fixtureId",
            "priorRelease",
            "candidateRelease",
            "stateRoots",
            "entries",
        }
        | ({"installedBinDirs", "packageFormat"} if package_checks else {"installedBinDir"})
        | ({"updateQualification"} if signed_update else set()),
        "runner contract",
    )
    if (
        value["suite"] != (PACKAGE_SUITE if package_checks else SUITE)
        or not isinstance(value["fixtureId"], str)
        or IDENTIFIER.fullmatch(value["fixtureId"]) is None
    ):
        raise PreservationError("Unsupported runner contract identity")
    roots = exact(value["stateRoots"], ROOTS, "state roots")
    for root in roots.values():
        absolute(root)
    if package_checks:
        package_format = value["packageFormat"]
        if not isinstance(package_format, str) or package_format not in SUFFIX:
            raise PreservationError("Unknown Linux upgrade package format")
        if signed_update and package_format not in ("deb", "rpm"):
            raise PreservationError("Signed update qualification requires Debian or RPM archives")
        install_dirs = exact(value["installedBinDirs"], {"prior", "candidate"}, "installation roots")
    else:
        package_format = None
        install_dirs = dict.fromkeys(("prior", "candidate"), value["installedBinDir"])
    prior_bin = absolute(install_dirs["prior"])
    candidate_bin = absolute(install_dirs["candidate"])
    entries = value["entries"]
    if not isinstance(entries, list) or not 1 <= len(entries) <= MAX_ENTRIES:
        raise PreservationError("State entry count is out of bounds")
    identifiers: set[str] = set()
    coverage: set[str] = set()
    for item in entries:
        item = exact(item, {"id", "category", "root", "path", "kind"}, "state entry")
        if (
            not isinstance(item["id"], str)
            or IDENTIFIER.fullmatch(item["id"]) is None
            or item["id"] in identifiers
            or not isinstance(item["category"], str)
            or item["category"] not in CATEGORIES
            or not isinstance(item["root"], str)
            or item["root"] not in ROOTS
            or not isinstance(item["kind"], str)
            or item["kind"] not in {"file", "tree"}
        ):
            raise PreservationError("Invalid or duplicate state entry")
        relative(item["path"])
        identifiers.add(item["id"])
        coverage.add(item["category"])
    if coverage != set(CATEGORIES):
        raise PreservationError("Every required data category must have seeded state")
    value = {
        **value,
        "prior": release(value["priorRelease"], package_format, qualification=signed_update),
        "candidate": release(value["candidateRelease"], package_format, qualification=signed_update),
        "installedBinDirs": install_dirs,
        "contractSha256": expected,
    }
    if signed_update and any(
        value["prior"][field] != value["candidate"][field]
        for field in ("updateQualification", "engineBackend")
    ):
        raise PreservationError("Both signed update builds must use the same profile and backend")
    if version_key(value["candidate"]["version"]) <= version_key(value["prior"]["version"]):
        raise PreservationError("Candidate must be a newer semantic version")
    if (
        value["prior"]["executables"]["zoc-studio"]["sha256"]
        == value["candidate"]["executables"]["zoc-studio"]["sha256"]
    ):
        raise PreservationError("A same-binary restart is not an upgrade transition")
    if package_format == "portable":
        for phase, binary_dir in (("prior", prior_bin), ("candidate", candidate_bin)):
            if (
                binary_dir.name != "bin"
                or binary_dir.parent.name != "zoc-studio-" + value[phase]["version"]
                or binary_dir.parent.parent != prior_bin.parent.parent
            ):
                raise PreservationError("Portable installations must use sibling release directories")
    elif prior_bin != candidate_bin:
        raise PreservationError("Native package upgrades must use the same executable directory")
    return value


@contextmanager
def package_archive(release: dict[str, Any]) -> Iterator[int]:
    """Pin the checked archive across metadata inspection and state capture."""
    path = release["packagePath"]
    asset = release["asset"]
    with directory(path.parent) as parent:
        record, _, captured = read_file(parent, path.name, asset["bytes"])
        if any(record[field] != asset[field] for field in ("bytes", "sha256")):
            raise PreservationError("Archive bytes differ from the release package manifest")
        descriptor = os.open(
            path.name,
            os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0),
            dir_fd=parent,
        )
        try:
            if identity(os.fstat(descriptor)) != captured:
                raise PreservationError("Archive changed before package inspection")
            yield descriptor
            current = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
            if identity(os.fstat(descriptor)) != captured or identity(current) != captured:
                raise PreservationError("Archive changed during package inspection")
        finally:
            os.close(descriptor)


def package_query(command: list[str], *, descriptors: tuple[int, ...] = ()) -> str:
    try:
        result = subprocess.run(
            command,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            pass_fds=descriptors,
            env={"LC_ALL": "C", "PATH": "/usr/bin:/bin", "HOME": "/nonexistent"},
            timeout=15,
            check=True,
        )
    except (OSError, subprocess.SubprocessError):
        raise PreservationError("Native package query failed on this runner") from None
    if len(result.stdout) > 16 * 1024:
        raise PreservationError("Native package query exceeded its evidence bound")
    try:
        return result.stdout.decode("utf-8").removesuffix("\n")
    except UnicodeError:
        raise PreservationError("Native package query returned invalid text") from None


def package_identity(package_format: str, fields: list[str]) -> dict[str, str]:
    if package_format == "rpm" and len(fields) == 5:
        name, epoch, version, release, architecture = fields
        if re.fullmatch(r"[0-9]{1,10}", epoch) is None or not version or not release:
            raise PreservationError("Native RPM package version is invalid")
        version = f"{epoch}:{version}-{release}"
    elif package_format == "deb" and len(fields) == 3:
        name, version, architecture = fields
    else:
        raise PreservationError("Native package identity is incomplete")
    if (
        re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.+_-]{0,127}", name) is None
        or re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9.+:~_-]{0,199}", version) is None
        or architecture != ("amd64" if package_format == "deb" else "x86_64")
    ):
        raise PreservationError("Native package name, version or architecture is invalid")
    return {"name": name, "version": version, "architecture": architecture}


def inspected_package(
    package_format: str, release: dict[str, Any], descriptor: int
) -> dict[str, Any]:
    if package_format == "portable":
        layout = f'zoc-studio-{release["version"]}'
        expected = {name: row["sha256"] for name, row in release["executables"].items()}
        try:
            with os.fdopen(os.dup(descriptor), "rb") as handle:
                verify_entries(tar_entries(handle), expected, portable=True, portable_root=layout)
        except (ValueError, tarfile.TarError, EOFError):
            raise PreservationError("Portable archive payload differs from the release") from None
        package = {"layout": f"{layout}/bin"}
    else:
        path = f"/proc/self/fd/{descriptor}"
        command = (
            ["/usr/bin/dpkg-deb", "--showformat=" + DEB_FIELDS + "\\n", "--show", path]
            if package_format == "deb"
            else ["/usr/bin/rpm", "--noplugins", "-qp", "--qf", RPM_FIELDS, path]
        )
        fields = package_query(command, descriptors=(descriptor,)).split("\t")
        package = package_identity(package_format, fields)
    return {"format": package_format, "archive": release["asset"], "identity": package}


def check_package_database(package: dict[str, Any], binary_dir: Path) -> None:
    fmt = package["format"]
    expected = package["identity"]
    paths = {str(binary_dir / name) for name in EXECUTABLES}
    if fmt == "deb":
        name = expected["name"]
        qualified = f'{name}:{expected["architecture"]}'
        fields = package_query(
            [
                "/usr/bin/dpkg-query",
                "--showformat=" + DEB_FIELDS + "\\t${db:Status-Status}\\n",
                "--show",
                qualified,
            ],
        ).split("\t")
        if fields[-1] != "installed" or package_identity(fmt, fields[:-1]) != expected:
            raise PreservationError("The selected Debian package is not fully installed")
        ownership = package_query(["/usr/bin/dpkg-query", "--search", *sorted(paths)])
        owned = set()
        for line in ownership.splitlines():
            owner, _, path = line.partition(": ")
            if owner not in {name, qualified} or path not in paths or path in owned:
                raise PreservationError("Debian executable ownership differs from the archive")
            owned.add(path)
        if owned != paths:
            raise PreservationError("Debian package does not own all installed executables")
    elif fmt == "rpm":
        for path in sorted(paths):
            fields = package_query(
                ["/usr/bin/rpm", "--noplugins", "-qf", "--qf", RPM_FIELDS, path]
            ).split("\t")
            if package_identity(fmt, fields) != expected:
                raise PreservationError("RPM executable ownership differs from the archive")


def capture_inventory(path: Path, expected: str, phase: str) -> dict[str, Any]:
    value = contract(path, expected)
    if phase not in {"before", "after"}:
        raise PreservationError("Capture requires an explicit before or after phase")
    lane = "prior" if phase == "before" else "candidate"
    selected = value[lane]
    binary_dir = absolute(value["installedBinDirs"][lane])
    package_format = value.get("packageFormat")
    package: dict[str, Any] | None = None
    records: list[dict[str, Any]] = []
    missing: list[str] = []
    absent: list[tuple[int, str]] = []
    observed: list[tuple[int, str, tuple[int, int, int, int, int, int]]] = []
    nodes = 0
    total = 0
    with ExitStack() as stack:
        roots = {
            name: stack.enter_context(directory(absolute(root)))
            for name, root in value["stateRoots"].items()
        }
        binaries = stack.enter_context(directory(binary_dir))
        if package_format is not None:
            archive = stack.enter_context(package_archive(selected))
            package = inspected_package(package_format, selected, archive)
            check_package_database(package, binary_dir)
        if package_format == "portable" and phase == "before":
            candidate_root = absolute(value["installedBinDirs"]["candidate"]).parent
            install_root = stack.enter_context(directory(candidate_root.parent))
            try:
                os.stat(candidate_root.name, dir_fd=install_root, follow_symlinks=False)
            except FileNotFoundError:
                absent.append((install_root, candidate_root.name))
            else:
                raise PreservationError("Candidate portable installation already exists")
        installed = []
        for name, expected_binary in sorted(selected["executables"].items()):
            record, _, captured = read_file(binaries, name, MAX_FILE_BYTES)
            if (
                record["sha256"] != expected_binary["sha256"]
                or record["bytes"] != expected_binary["bytes"]
                or not record["mode"] & 0o111
            ):
                raise PreservationError("Installed executable differs from the selected release")
            installed.append({"name": name, "sha256": record["sha256"], "bytes": record["bytes"]})
            observed.append((binaries, name, captured))

        def scan(root: int, entry: dict[str, Any], relative_path: str, depth: int) -> None:
            nonlocal nodes, total
            nodes += 1
            if nodes > MAX_NODES or depth > MAX_DEPTH:
                raise PreservationError("State inventory exceeds its node or depth bound")
            with relative_parent(root, relative_path) as (parent, name):
                initial = os.stat(name, dir_fd=parent, follow_symlinks=False)
                if depth == 0 and (
                    (entry["kind"] == "file" and not stat.S_ISREG(initial.st_mode))
                    or (entry["kind"] == "tree" and not stat.S_ISDIR(initial.st_mode))
                ):
                    raise PreservationError("Seeded state kind differs from the runner contract")
                if stat.S_ISREG(initial.st_mode):
                    record, _, captured = read_file(
                        parent, name, min(MAX_FILE_BYTES, MAX_TOTAL_BYTES - total)
                    )
                    total += record["bytes"]
                    records.append(
                        {
                            "entry": entry["id"],
                            "category": entry["category"],
                            "path": relative_path,
                            **record,
                        }
                    )
                    observed.append((root, relative_path, captured))
                elif stat.S_ISDIR(initial.st_mode) and entry["kind"] == "tree":
                    descriptor = os.open(
                        name,
                        os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0),
                        dir_fd=parent,
                    )
                    try:
                        if identity(os.fstat(descriptor)) != identity(initial):
                            raise PreservationError("State directory changed while opening")
                        names: list[str] = []
                        with os.scandir(descriptor) as listing:
                            for child_record in listing:
                                if nodes + len(names) >= MAX_NODES:
                                    raise PreservationError(
                                        "State directory exceeds its node bound"
                                    )
                                names.append(child_record.name)
                        for child in sorted(names):
                            scan(root, entry, relative_path + "/" + child, depth + 1)
                        if identity(os.fstat(descriptor)) != identity(initial):
                            raise PreservationError("State directory changed while scanning")
                    finally:
                        os.close(descriptor)
                    observed.append((root, relative_path, identity(initial)))
                else:
                    raise PreservationError(
                        "Seeded state contains a symlink, special file or wrong kind"
                    )

        for entry in value["entries"]:
            before = len(records)
            try:
                with relative_parent(roots[entry["root"]], entry["path"]) as (parent, name):
                    os.stat(name, dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                if phase != "after":
                    raise PreservationError(
                        "Prior release is missing declared seeded state"
                    ) from None
                missing.append(entry["id"])
                absent.append((roots[entry["root"]], entry["path"]))
                continue
            scan(roots[entry["root"]], entry, entry["path"], 0)
            if len(records) == before or (
                phase == "before" and not any(record["bytes"] for record in records[before:])
            ):
                if phase != "after":
                    raise PreservationError(
                        "Every declared category seed must contain a nonempty regular file"
                    )
                missing.append(entry["id"])
        if package is not None:
            check_package_database(package, binary_dir)
        for root, relative_path, captured in observed:
            with relative_parent(root, relative_path) as (parent, name):
                if identity(os.stat(name, dir_fd=parent, follow_symlinks=False)) != captured:
                    raise PreservationError(
                        "Captured state or executable changed before publication"
                    )
        for root, relative_path in absent:
            try:
                with relative_parent(root, relative_path) as (parent, name):
                    os.stat(name, dir_fd=parent, follow_symlinks=False)
            except FileNotFoundError:
                continue
            raise PreservationError("A missing seed or installation directory appeared during capture")
    return {
        "schemaVersion": value["schemaVersion"],
        "suite": value["suite"],
        "contractSha256": expected,
        "phase": phase,
        "release": {key: selected[key] for key in ("manifestSha256", "version", "commit")},
        "installedExecutables": installed,
        "missingEntries": sorted(missing),
        "records": sorted(records, key=lambda record: (record["entry"], record["path"])),
        **({"package": package} if package is not None else {}),
    }


def validate_inventory(
    snapshot: dict[str, Any], value: dict[str, Any], phase: str
) -> dict[tuple[str, str], dict[str, Any]]:
    package_format = value.get("packageFormat")
    exact(
        snapshot,
        {
            "schemaVersion",
            "suite",
            "contractSha256",
            "phase",
            "release",
            "installedExecutables",
            "missingEntries",
            "records",
        }
        | ({"package"} if package_format is not None else set()),
        "state capture",
    )
    selected = value["prior" if phase == "before" else "candidate"]
    if (
        type(snapshot["schemaVersion"]) is not int
        or snapshot["schemaVersion"] != value["schemaVersion"]
        or snapshot["suite"] != value["suite"]
        or snapshot["contractSha256"] != value["contractSha256"]
        or snapshot["phase"] != phase
        or snapshot["release"]
        != {key: selected[key] for key in ("manifestSha256", "version", "commit")}
    ):
        raise PreservationError("Capture identity or phase differs from the pinned contract")
    expected_binaries = [selected["executables"][name] for name in sorted(EXECUTABLES)]
    if encoded(snapshot["installedExecutables"]) != encoded(expected_binaries):
        raise PreservationError("Captured installed bytes do not match the release")
    if package_format is not None:
        with package_archive(selected) as archive:
            package = inspected_package(package_format, selected, archive)
        if encoded(snapshot["package"]) != encoded(package):
            raise PreservationError("Captured package identity differs from the release archive")
    entries = {entry["id"]: entry for entry in value["entries"]}
    missing = snapshot["missingEntries"]
    if (
        not isinstance(missing, list)
        or any(not isinstance(item, str) or item not in entries for item in missing)
        or len(set(missing)) != len(missing)
        or (phase == "before" and missing)
    ):
        raise PreservationError("Invalid missing seed observations")
    records = snapshot["records"]
    if (
        not isinstance(records, list)
        or not (1 if phase == "before" else 0) <= len(records) <= MAX_NODES
    ):
        raise PreservationError("Captured state record count is out of bounds")
    indexed = {}
    total = 0
    covered = set()
    for item in records:
        item = exact(
            item,
            {"entry", "category", "path", "bytes", "sha256", "mode", "uid", "gid"},
            "state record",
        )
        entry = entries.get(item["entry"]) if isinstance(item["entry"], str) else None
        if entry is None or item["category"] != entry["category"]:
            raise PreservationError("State record has no declared category seed")
        path = relative(item["path"])
        if path != entry["path"] and (
            entry["kind"] != "tree" or not path.startswith(entry["path"] + "/")
        ):
            raise PreservationError("State record escaped its declared seed")
        digest_value(item["sha256"])
        if (
            type(item["bytes"]) is not int
            or not 0 <= item["bytes"] <= MAX_FILE_BYTES
            or type(item["mode"]) is not int
            or not 0 <= item["mode"] <= 0o7777
            or any(
                type(item[field]) is not int or not 0 <= item[field] < 2**32
                for field in ("uid", "gid")
            )
            or (item["entry"], path) in indexed
        ):
            raise PreservationError("Invalid or duplicate state record")
        total += item["bytes"]
        if total > MAX_TOTAL_BYTES:
            raise PreservationError("Captured state exceeds its total byte bound")
        indexed[item["entry"], path] = item
        covered.add(item["entry"])
    if covered.intersection(missing) or covered.union(missing) != set(entries):
        raise PreservationError("Capture omitted a declared category seed")
    if phase == "before" and {item["entry"] for item in records if item["bytes"] > 0} != set(
        entries
    ):
        raise PreservationError("Prior capture contains an empty declared category seed")
    return indexed


def verify_preservation(
    contract_path: Path,
    expected: str,
    before_path: Path,
    before_hash: str,
    after_path: Path,
    after_hash: str,
) -> dict[str, Any]:
    value = contract(contract_path, expected)
    before_snapshot = load_json(before_path, before_hash)
    after_snapshot = load_json(after_path, after_hash)
    before = validate_inventory(before_snapshot, value, "before")
    after = validate_inventory(after_snapshot, value, "after")
    package_format = value.get("packageFormat")
    if package_format in {"deb", "rpm"}:
        prior = before_snapshot["package"]["identity"]
        candidate = after_snapshot["package"]["identity"]
        if prior["name"] != candidate["name"] or prior["version"] == candidate["version"]:
            raise PreservationError(
                "Native package transition requires a new version of the same package"
            )
    changes = []
    for key, original in sorted(before.items()):
        current = after.get(key)
        if current is None:
            reason = "missing"
        elif any(
            current[field] != original[field] for field in ("bytes", "sha256", "mode", "uid", "gid")
        ):
            reason = "content-or-permissions-changed"
        else:
            continue
        changes.append(
            {
                "entry": original["entry"],
                "category": original["category"],
                "path": original["path"],
                "reason": reason,
            }
        )
    additions = [
        {key: record[key] for key in ("entry", "category", "path")}
        for identity_key, record in sorted(after.items())
        if identity_key not in before
    ]
    result: dict[str, Any] = {
        "schemaVersion": value["schemaVersion"],
        "suite": value["suite"],
        "scope": "file-preservation",
        "contractSha256": expected,
        "beforeSha256": before_hash,
        "afterSha256": after_hash,
        "status": "preserved" if not changes else "changed",
        "binaryTransitionVerified": True,
        "installedUpgradeQualified": False,
        "updatesEnabled": value.get("updateQualification") is True,
        "categories": list(CATEGORIES),
        "changes": changes,
        "additions": additions,
        "requiredInstalledChecks": [
            "mounted-state-reopen",
            "secret-service-reopen",
            "interrupted-install",
        ],
    }
    if package_format is None:
        result["requiredInstalledChecks"].append("package-install-identity")
    else:
        result["packages"] = {
            "prior": before_snapshot["package"],
            "candidate": after_snapshot["package"],
        }
    return result


def encoded(value: object) -> bytes:
    return json.dumps(
        value, ensure_ascii=False, sort_keys=True, allow_nan=False, separators=(",", ":")
    ).encode()


def publish(path: Path, value: dict[str, Any]) -> str:
    """Create-only, fsynced evidence; retries verify exact existing bytes."""
    data = encoded(value)
    if len(data) > MAX_JSON_BYTES:
        raise PreservationError("Report exceeds its byte bound")
    expected = hashlib.sha256(data).hexdigest()
    with directory(path.parent) as parent:
        temporary = ".upgrade-evidence-" + uuid4().hex
        descriptor = os.open(
            temporary,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0),
            0o600,
            dir_fd=parent,
        )
        owned = os.fstat(descriptor)

        def cleanup() -> None:
            current = os.stat(temporary, dir_fd=parent, follow_symlinks=False)
            if (current.st_dev, current.st_ino) != (owned.st_dev, owned.st_ino) or not stat.S_ISREG(
                current.st_mode
            ):
                raise PreservationError("Replaced evidence staging entry was preserved")
            os.unlink(temporary, dir_fd=parent)

        try:
            with os.fdopen(descriptor, "wb") as handle:
                if handle.write(data) != len(data):
                    raise PreservationError("Evidence write was incomplete")
                handle.flush()
                os.fchmod(handle.fileno(), 0o400)
                os.fsync(handle.fileno())
                written = identity(os.fstat(handle.fileno()))
            if identity(os.stat(temporary, dir_fd=parent, follow_symlinks=False)) != written:
                raise PreservationError("Evidence staging changed")
            with suppress(FileExistsError):
                os.link(
                    temporary,
                    path.name,
                    src_dir_fd=parent,
                    dst_dir_fd=parent,
                    follow_symlinks=False,
                )
        except BaseException as error:
            try:
                cleanup()
            except (OSError, PreservationError) as cleanup_error:
                error.add_note(str(cleanup_error))
            raise
        else:
            cleanup()
        record, _, verified = read_file(parent, path.name, MAX_JSON_BYTES)
        if record["sha256"] != expected or record["bytes"] != len(data):
            raise PreservationError("Existing evidence differs and was preserved")
        if record["mode"] & 0o222:
            raise PreservationError("Existing evidence is writable and was preserved")
        descriptor = os.open(
            path.name,
            os.O_RDONLY
            | os.O_NOFOLLOW
            | getattr(os, "O_NONBLOCK", 0)
            | getattr(os, "O_CLOEXEC", 0),
            dir_fd=parent,
        )
        try:
            if identity(os.fstat(descriptor)) != verified:
                raise PreservationError("Published evidence changed before synchronization")
            os.fsync(descriptor)
            if identity(os.fstat(descriptor)) != verified:
                raise PreservationError("Published evidence changed during synchronization")
        finally:
            os.close(descriptor)
        if identity(os.stat(path.name, dir_fd=parent, follow_symlinks=False)) != verified:
            raise PreservationError("Published evidence changed after synchronization")
        os.fsync(parent)
    return expected


def evidence_output(value: dict[str, Any], output: Path) -> Path:
    output = absolute(str(output))
    binary_roots = [absolute(root) for root in value["installedBinDirs"].values()]
    if value.get("packageFormat") == "portable":
        binary_roots = [root.parent for root in binary_roots]
    for root in (*map(absolute, value["stateRoots"].values()), *binary_roots):
        if output.is_relative_to(root):
            raise PreservationError(
                "Evidence output must remain outside the observed state and binary roots"
            )
    return output


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("capture-before", "capture-after", "verify"))
    parser.add_argument("--contract", required=True, type=Path)
    parser.add_argument("--contract-sha256", required=True)
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--before", type=Path)
    parser.add_argument("--before-sha256")
    parser.add_argument("--after", type=Path)
    parser.add_argument("--after-sha256")
    args = parser.parse_args()
    try:
        value = contract(args.contract, args.contract_sha256)
        output = evidence_output(value, args.output)
        if args.mode == "verify":
            if (
                args.before is None
                or args.after is None
                or args.before_sha256 is None
                or args.after_sha256 is None
            ):
                raise PreservationError(
                    "Verification requires both independently pinned capture hashes"
                )
            report = verify_preservation(
                args.contract,
                args.contract_sha256,
                args.before,
                args.before_sha256,
                args.after,
                args.after_sha256,
            )
        else:
            if any(
                item is not None
                for item in (args.before, args.after, args.before_sha256, args.after_sha256)
            ):
                raise PreservationError("Capture does not accept comparison inputs")
            report = capture_inventory(
                args.contract,
                args.contract_sha256,
                "before" if args.mode == "capture-before" else "after",
            )
        report_hash = publish(output, report)
        print(
            json.dumps(
                {
                    "reportSha256": report_hash,
                    "status": report.get("status", "captured"),
                    "installedUpgradeQualified": False,
                },
                sort_keys=True,
            )
        )
        return 1 if report.get("status") == "changed" else 0
    except (OSError, PreservationError) as error:
        print(f"Upgrade preservation evidence refused: {error}")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
