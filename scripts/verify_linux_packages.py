#!/usr/bin/env python3
"""Verify Linux package payloads against provenance without extracting them."""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import selectors
import stat
import subprocess
import tarfile
import time
from collections.abc import Iterator, Mapping
from pathlib import Path, PurePosixPath
from typing import IO, Any, BinaryIO, cast

from release_manifest import (
    ROOT,
    VULKAN_LOADERS,
    asset_format,
    digest,
    installed_executables,
    linked_desktop_hashes,
    regular_file,
    update_profile,
)

MAX_PACKAGE_BYTES = 8 * 1024**3
MAX_PACKAGE_MEMBERS = 100_000
MAX_EVIDENCE_BYTES = 2 * 1024**2
SHA256 = re.compile(r"[0-9a-f]{64}")


class BoundedTarInfo(tarfile.TarInfo):
    def _proc_member(self, archive: tarfile.TarFile) -> tarfile.TarInfo:
        # tarfile decodes PAX/long-name metadata before yielding an entry. Bound
        # that allocation too; streaming ordinary files alone does not cover it.
        count = getattr(archive, "_release_header_count", 0) + 1
        archive.__dict__["_release_header_count"] = count
        if count > MAX_PACKAGE_MEMBERS or not 0 <= self.size <= MAX_PACKAGE_BYTES:
            raise ValueError("Package exceeded its header or byte budget")
        if self.type == tarfile.GNUTYPE_SPARSE:
            raise ValueError("Unsupported sparse package member")
        if self.type in {
            tarfile.XHDTYPE,
            tarfile.XGLTYPE,
            tarfile.SOLARIS_XHDTYPE,
            tarfile.GNUTYPE_LONGNAME,
            tarfile.GNUTYPE_LONGLINK,
        }:
            total = getattr(archive, "_release_metadata_bytes", 0) + self.size
            archive.__dict__["_release_metadata_bytes"] = total
            if self.size > 65536 or total > MAX_EVIDENCE_BYTES:
                raise ValueError("Package exceeded its metadata byte budget")
        # CPython dispatches this private TarInfo hook before parsing metadata.
        return cast(tarfile.TarInfo, cast(Any, super())._proc_member(archive))


def safe_name(name: str) -> str:
    if (
        not isinstance(name, str)
        or name.startswith("/")
        or "\\" in name
        or any(ord(char) < 32 or ord(char) == 127 for char in name)
    ):
        raise ValueError(f"Invalid archive path: {name!r}")
    while name.startswith("./"):
        name = name[2:]
    if name.endswith("/"):
        name = name[:-1]
    if not name or any(part in {"", ".", ".."} for part in name.split("/")):
        raise ValueError(f"Invalid archive path: {name!r}")
    return PurePosixPath(name).as_posix()


class BoundedReader:
    """Bound reader output and pipe waits, including a decoder that stops emitting."""

    def __init__(self, handle: IO[bytes], timeout: float = 120) -> None:
        self.handle = handle
        self.deadline = time.monotonic() + timeout
        self.total = 0
        self.selector: selectors.BaseSelector | None = None
        try:
            if stat.S_ISFIFO(os.fstat(handle.fileno()).st_mode):
                self.selector = selectors.DefaultSelector()
                self.selector.register(handle, selectors.EVENT_READ)
        except (OSError, ValueError):
            pass

    def read(self, size: int) -> bytes:
        remaining = self.deadline - time.monotonic()
        if remaining <= 0:
            raise ValueError("Package reader timed out")
        if self.selector is not None:
            if not self.selector.select(remaining):
                raise ValueError("Package reader timed out")
            data = os.read(self.handle.fileno(), size)
        else:
            data = self.handle.read(size)
        self.total += len(data)
        if self.total > MAX_PACKAGE_BYTES:
            raise ValueError("Package reader exceeded its byte budget")
        return data

    def close(self) -> None:
        if self.selector is not None:
            self.selector.close()


def hash_bytes(handle: IO[bytes] | BoundedReader, size: int) -> str:
    if not 0 <= size <= MAX_PACKAGE_BYTES:
        raise ValueError("Invalid package member size")
    result = hashlib.sha256()
    remaining = size
    while remaining:
        block = handle.read(min(remaining, 1024 * 1024))
        if not block:
            raise ValueError("Truncated package payload")
        result.update(block)
        remaining -= len(block)
    return result.hexdigest()


def tar_entries(
    handle: IO[bytes],
    *,
    portable_root: str | None = None,
    native_desktop: dict[str, str] | None = None,
) -> Iterator[tuple[str, int, str | None]]:
    reader = BoundedReader(handle)
    total = 0
    try:
        # Streaming tar mode consumes read(size). It never seeks on this bounded pipe.
        with tarfile.open(
            fileobj=cast(BinaryIO, reader), mode="r|*", tarinfo=BoundedTarInfo
        ) as archive:
            for index, entry in enumerate(archive, 1):
                total += entry.size
                if index > MAX_PACKAGE_MEMBERS or total > MAX_PACKAGE_BYTES:
                    raise ValueError("Package exceeded its member or byte budget")
                if entry.name in {".", "./"} and entry.isdir():
                    continue
                name = safe_name(entry.name)
                if entry.isdir():
                    yield name, entry.mode | stat.S_IFDIR, None
                elif entry.isfile() and not entry.issparse():
                    stream = archive.extractfile(entry)
                    if stream is None:
                        raise ValueError(f"Unreadable package member: {name}")
                    with stream:
                        if native_desktop is not None and name == f"{portable_root}/bin/zoc-studio":
                            sha, size, stamped = linked_desktop_hashes(stream)
                            if size != entry.size or stamped != native_desktop:
                                raise ValueError("Native desktop hashes differ from Tauri format stamping")
                        else:
                            sha = hash_bytes(stream, entry.size)
                        yield name, entry.mode | stat.S_IFREG, sha
                else:
                    # The release builder emits ordinary files/directories only.
                    raise ValueError(f"Unsupported link, device or sparse package member: {name}")
    finally:
        reader.close()


def read_exact(handle: BinaryIO | BoundedReader, size: int) -> bytes:
    blocks = []
    remaining = size
    while remaining:
        data = handle.read(remaining)
        if not data:
            raise ValueError("Truncated cpio payload")
        blocks.append(data)
        remaining -= len(data)
    return b"".join(blocks)


def cpio_entries(handle: IO[bytes]) -> Iterator[tuple[str, int, str | None]]:
    """Read rpm2cpio's newc stream, keeping large sidecars out of memory."""
    reader = BoundedReader(handle)
    total = 0
    try:
        for _ in range(MAX_PACKAGE_MEMBERS):
            header = read_exact(reader, 110)
            if header[:6] != b"070701":
                raise ValueError("Unsupported cpio format (only newc without CRC is accepted)")
            fields = [int(header[index : index + 8], 16) for index in range(6, 110, 8)]
            mode, size, namesize = fields[1], fields[6], fields[11]
            if fields[12] != 0 or not 1 <= namesize <= 4096:
                raise ValueError("Invalid cpio checksum or filename length")
            total += size
            if total > MAX_PACKAGE_BYTES:
                raise ValueError("Package exceeded its byte budget")
            raw_name = read_exact(reader, namesize)
            if raw_name[-1:] != b"\0" or b"\0" in raw_name[:-1]:
                raise ValueError("Unterminated or ambiguous cpio filename")
            read_exact(reader, (-(110 + namesize)) % 4)
            name = raw_name[:-1].decode("utf-8")
            if name == "TRAILER!!!":
                if size:
                    raise ValueError("Invalid cpio trailer")
                # rpm2cpio may pad the stream with zeros; reject hidden entries.
                while block := reader.read(4096):
                    if any(block):
                        raise ValueError("Unexpected data after cpio trailer")
                return
            if not stat.S_ISREG(mode) and not stat.S_ISDIR(mode):
                raise ValueError(f"Unsupported link or device package member: {name}")
            if stat.S_ISREG(mode) and fields[4] != 1:
                raise ValueError(f"Unsupported hard-linked package member: {name}")
            file_hash = hash_bytes(reader, size)
            read_exact(reader, (-size) % 4)
            if name in {".", "./"} and stat.S_ISDIR(mode):
                continue
            yield safe_name(name), mode, file_hash if stat.S_ISREG(mode) else None
        raise ValueError("Package exceeded its member budget")
    finally:
        reader.close()


def verify_entries(
    entries: Iterator[tuple[str, int, str | None]],
    expected: dict[str, str],
    portable: bool = False,
    portable_root: str | None = None,
) -> None:
    found: set[str] = set()
    seen: dict[str, int] = {}
    ancestors: set[str] = set()
    for path, mode, sha in entries:
        path = safe_name(path)
        if path in seen:
            raise ValueError(f"Duplicate package member: {path}")
        if any(
            parent.as_posix() in seen and not stat.S_ISDIR(seen[parent.as_posix()])
            for parent in PurePosixPath(path).parents
        ):
            raise ValueError(f"Non-directory package ancestor: {path}")
        if path in ancestors and not stat.S_ISDIR(mode):
            raise ValueError(f"Non-directory package ancestor: {path}")
        seen[path] = mode
        ancestors.update(parent.as_posix() for parent in PurePosixPath(path).parents)
        name = PurePosixPath(path).name
        if name not in expected:
            continue
        parent = PurePosixPath(path).parent.as_posix()
        if portable:
            parts = PurePosixPath(path).parts
            if len(parts) != 3 or parts[1] != "bin":
                continue
            if portable_root is None:
                portable_root = parts[0]
            if parts[0] != portable_root:
                raise ValueError("Portable package mixes application roots")
        elif parent != "usr/bin":
            continue
        if name in found or sha is None or not stat.S_ISREG(mode) or not mode & 0o111:
            raise ValueError(f"Missing, duplicate or non-executable binary: {path}")
        if sha != expected[name]:
            raise ValueError(f"Package bytes differ from tested executable: {name}")
        found.add(name)
    missing = expected.keys() - found
    if missing:
        raise ValueError(f"Package is missing required executables: {', '.join(sorted(missing))}")


def verify_package(
    path: Path,
    expected: dict[str, str],
    version: str | None = None,
    *,
    env: Mapping[str, str] | None = None,
    native_desktop: dict[str, str] | None = None,
) -> None:
    kind = asset_format(path.name)
    if kind == ".tar.gz":
        portable_root = f"zoc-studio-{version}" if version else None
        with path.open("rb") as handle:
            verify_entries(
                tar_entries(handle, portable_root=portable_root, native_desktop=native_desktop),
                expected,
                portable=True,
                portable_root=portable_root,
            )
        return
    command = (
        ["dpkg-deb", "--fsys-tarfile", str(path)] if kind == ".deb" else ["rpm2cpio", str(path)]
    )
    process = subprocess.Popen(
        command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env
    )
    try:
        assert process.stdout is not None
        entries = tar_entries(process.stdout) if kind == ".deb" else cpio_entries(process.stdout)
        verify_entries(entries, expected)
        if process.wait(timeout=30):
            raise ValueError(f"Package reader failed: {path.name}")
    finally:
        if process.poll() is None:
            process.kill()
        try:
            process.wait(timeout=5)
        finally:
            if process.stdout is not None:
                process.stdout.close()


def checked_json(path: Path) -> object:
    regular_file(path)
    if path.stat().st_size > MAX_EVIDENCE_BYTES:
        raise ValueError("Release evidence exceeds its size budget")
    return json.loads(path.read_text())


def verify_vulkan_loader(
    path: Path, kind: str, *, env: Mapping[str, str] | None = None
) -> None:
    dependency = VULKAN_LOADERS[kind]
    package = str(path.absolute())
    if kind == "deb":
        command = ["dpkg-deb", "--field", package, "Depends"]
    else:
        command = ["rpm", "-qp", "--qf", "[%{REQUIRENAME}\\n]", package]
    with subprocess.Popen(
        command, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, env=env
    ) as process:
        assert process.stdout is not None
        reader = BoundedReader(process.stdout, timeout=15)
        fields = bytearray()
        try:
            while block := reader.read(65536):
                fields.extend(block)
                if len(fields) > MAX_EVIDENCE_BYTES:
                    raise ValueError(f"Package dependencies exceed their byte budget: {path.name}")
            if process.wait(timeout=15):
                raise ValueError(f"Could not read package dependencies: {path.name}")
        finally:
            reader.close()
            if process.poll() is None:
                process.kill()
    output = fields.decode("utf-8")
    if kind == "deb":
        # An alternative dependency would let the package install without a loader.
        found = any(
            re.fullmatch(r"libvulkan1(?::[\w-]+)?(?:\s*\([^)]*\))?", entry.strip())
            for entry in output.split(",")
        )
    else:
        found = dependency in output.splitlines()
    if not found:
        raise ValueError(f"{path.name} does not require the Vulkan loader {dependency}")


def verified_evidence(
    out: Path, *, qualification: bool = False
) -> tuple[dict[str, Any], dict[str, str]]:
    sums = out / "SHA256SUMS"
    regular_file(sums)
    if sums.stat().st_size > MAX_EVIDENCE_BYTES:
        raise ValueError("Release checksums exceed their size budget")
    expected_files = {}
    for line in sums.read_text().splitlines():
        try:
            sha, name = line.split("  ", 1)
        except ValueError as error:
            raise ValueError("Malformed release checksum line") from error
        name = safe_name(name)
        if SHA256.fullmatch(sha) is None or name in expected_files or name == "SHA256SUMS":
            raise ValueError("Invalid or duplicate release checksum entry")
        path = out / name
        regular_file(path)
        if digest(path) != sha:
            raise ValueError(f"Release evidence checksum mismatch: {name}")
        expected_files[name] = sha
    actual_files = set()
    for path in out.rglob("*"):
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            raise ValueError(f"Release evidence contains a symlink or special file: {path}")
        if path.is_file() and path != sums:
            actual_files.add(path.relative_to(out).as_posix())
    if not expected_files or set(expected_files) != actual_files:
        raise ValueError("Release checksums must cover every evidence file exactly once")
    manifest = checked_json(out / "PROVENANCE.json")
    if not isinstance(manifest, dict) or manifest.get("schemaVersion") != 1:
        raise ValueError("Unsupported release provenance schema")
    update_profile(manifest, qualification=qualification)
    executables = installed_executables(manifest, None)
    if len(executables) < 2:
        raise ValueError("Release provenance must describe desktop and sidecar executables")
    expected = {}
    for entry in executables:
        if (
            not isinstance(entry, dict)
            or not isinstance(entry.get("name"), str)
            or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", entry["name"])
            or entry["name"] in expected
            or not isinstance(entry.get("sha256"), str)
            or SHA256.fullmatch(entry["sha256"]) is None
            or type(entry.get("bytes")) is not int
            or entry["bytes"] <= 0
        ):
            raise ValueError("Invalid or duplicate provenance executable")
        expected[entry["name"]] = entry["sha256"]
    if "zoc-studio" not in expected:
        raise ValueError("Release provenance is missing the desktop executable")
    assets = manifest.get("assets")
    if not isinstance(assets, list) or len(assets) != 3:
        raise ValueError("Release provenance requires deb, rpm and portable artifacts")
    kinds = []
    seen_assets = set()
    for entry in assets:
        if not isinstance(entry, dict) or not isinstance(entry.get("name"), str):
            raise ValueError("Invalid provenance asset")
        name = safe_name(entry["name"])
        if "/" in name or name in seen_assets:
            raise ValueError("Invalid or duplicate provenance asset")
        seen_assets.add(name)
        kinds.append(asset_format(name))
        path = out / name
        regular_file(path)
        if (
            type(entry.get("bytes")) is not int
            or entry["bytes"] <= 0
            or path.stat().st_size != entry["bytes"]
            or expected_files.get(name) != entry.get("sha256")
        ):
            raise ValueError(f"Artifact size or checksum mismatch: {name}")
    if sorted(kinds) != [".deb", ".rpm", ".tar.gz"]:
        raise ValueError("Release provenance requires exactly one artifact per format")
    dependencies = manifest.get("dependencies")
    required_locks = {
        f"dependency-locks/{name}"
        for name in ("pnpm-lock.yaml", "uv.lock", "Cargo.lock", "prebuilts.json")
    }
    if not isinstance(dependencies, list) or len(dependencies) != len(required_locks):
        raise ValueError("Release provenance is missing exact dependency locks")
    for entry in dependencies:
        if (
            not isinstance(entry, dict)
            or not isinstance(entry.get("path"), str)
            or entry["path"] not in required_locks
            or expected_files.get(entry["path"]) != entry.get("sha256")
        ):
            raise ValueError("Dependency lock checksum mismatch")
        required_locks.remove(entry["path"])
    source = manifest.get("source")
    version = source.get("version") if isinstance(source, dict) else None
    if not isinstance(version, str) or not re.fullmatch(r"[0-9A-Za-z.+-]+", version):
        raise ValueError("Invalid release source version")
    engine = manifest.get("engine")
    backend = engine.get("backend") if isinstance(engine, dict) else None
    if backend not in ("off", "vulkan", "cuda", "hip"):
        raise ValueError("Invalid release engine backend")
    if backend == "vulkan":
        for kind, field in (("deb", "systemDependencies"), ("rpm", "rpmSystemDependencies")):
            declared = manifest.get(field)
            if not isinstance(declared, list) or VULKAN_LOADERS[kind] not in declared:
                raise ValueError("Vulkan provenance is missing its package loader dependencies")
    return manifest, expected


def verify(out: Path, *, qualification: bool = False) -> None:
    manifest, _ = verified_evidence(out, qualification=qualification)
    version = manifest["source"]["version"]
    backend = manifest["engine"]["backend"]
    for entry in manifest["assets"]:
        path = out / entry["name"]
        kind = asset_format(path.name)[1:]
        fmt = "portable" if kind == "tar.gz" else kind
        expected = {row["name"]: row["sha256"] for row in installed_executables(manifest, fmt)}
        verify_package(path, expected, version, native_desktop=manifest.get("nativeDesktopSha256"))
        if backend == "vulkan" and kind in VULKAN_LOADERS:
            verify_vulkan_loader(path, kind)
        print(f"Verified {path.name}: exact desktop and sidecar bytes")


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path, default=ROOT / "dist/installers")
    parser.add_argument("--update-qualification", action="store_true")
    args = parser.parse_args()
    verify(args.out, qualification=args.update_qualification)
