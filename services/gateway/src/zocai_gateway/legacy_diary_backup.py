"""Create-only raw source archives. Feature: zoc-agent-chat-rebuild.

The manifest is published only after exact generation bytes are durable. All paths remain
anchored to no-follow workspace directory descriptors; existing archives are verified, not replaced.
"""

from __future__ import annotations

import hashlib
import json
import os
import stat
from collections.abc import Callable
from contextlib import suppress
from dataclasses import dataclass
from pathlib import Path
from typing import Any
from uuid import uuid4

BACKUP_DIRECTORY = "legacy-diary-backups.v1"
MAX_MANIFEST_BYTES = 65_536
MAX_ARCHIVE_BYTES = 32 * 1024 * 1024
SOURCE_NAMES = ("session_diary.jsonl.1", "session_diary.jsonl")


class LegacyDiaryBackupError(ValueError):
    """A byte archive cannot be proved durable and faithful to its original source."""


def file_identity(record: os.stat_result) -> tuple[int, int, int, int, int]:
    return record.st_dev, record.st_ino, record.st_size, record.st_mtime_ns, record.st_ctime_ns


@dataclass(frozen=True)
class SourceGeneration:
    name: str
    data: bytes
    identity: tuple[int, int, int, int, int]


@dataclass(frozen=True)
class SourceSnapshot:
    workspace_identity: tuple[int, int]
    parent_identity: tuple[int, int]
    generations: tuple[SourceGeneration, ...]


@dataclass(frozen=True)
class SourceArchive:
    receipt: dict[str, Any]
    directory_identity: tuple[int, int]
    files: tuple[tuple[str, tuple[int, int, int, int, int]], ...]


def _directory(name: Path | str, parent: int | None = None, *, create: bool = False) -> int:
    if (
        not hasattr(os, "O_NOFOLLOW")
        or not hasattr(os, "O_DIRECTORY")
        or os.open not in os.supports_dir_fd
    ):
        raise LegacyDiaryBackupError(
            "Safe no-follow legacy byte backups are unavailable on this platform."
        )
    if create:
        with suppress(FileExistsError):
            os.mkdir(name, mode=0o700, dir_fd=parent)
        if parent is not None:
            os.fsync(parent)
    descriptor = os.open(
        name,
        os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0),
        dir_fd=parent,
    )
    try:
        _check_directory(descriptor, name, parent)
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor


def _check_directory(descriptor: int, name: Path | str, parent: int | None = None) -> None:
    opened = os.fstat(descriptor)
    current = os.stat(name, dir_fd=parent, follow_symlinks=False)
    if not stat.S_ISDIR(current.st_mode) or (opened.st_dev, opened.st_ino) != (
        current.st_dev,
        current.st_ino,
    ):
        raise LegacyDiaryBackupError("The legacy byte backup directory changed. Retry.")


def _workspace_directory(workspace: Path) -> int:
    if not workspace.is_absolute() or ".." in workspace.parts:
        raise LegacyDiaryBackupError("The legacy backup workspace must be an absolute path.")
    # O_NOFOLLOW applies to one component. Traverse every ancestor using pinned descriptors.
    descriptor = _directory(workspace.anchor)
    try:
        for component in workspace.parts[1:]:
            child = _directory(component, descriptor)
            os.close(descriptor)
            descriptor = child
        return descriptor
    except BaseException:
        os.close(descriptor)
        raise


def _check_workspace(descriptor: int, workspace: Path, identity: tuple[int, int]) -> None:
    current = _workspace_directory(workspace)
    try:
        opened = os.fstat(descriptor)
        record = os.fstat(current)
        if (opened.st_dev, opened.st_ino) != identity or (record.st_dev, record.st_ino) != identity:
            raise LegacyDiaryBackupError("The legacy backup workspace changed. Retry.")
    finally:
        os.close(current)


def _source_names(parent: int) -> list[str]:
    present = []
    for name in SOURCE_NAMES:
        try:
            record = os.stat(name, dir_fd=parent, follow_symlinks=False)
        except FileNotFoundError:
            continue
        if not stat.S_ISREG(record.st_mode):
            raise LegacyDiaryBackupError("A legacy source generation is not a regular file.")
        present.append(name)
    return present


def _check_sources(parent: int, snapshot: SourceSnapshot) -> None:
    directory = os.fstat(parent)
    if (directory.st_dev, directory.st_ino) != snapshot.parent_identity:
        raise LegacyDiaryBackupError("The legacy diary directory changed before backup. Retry.")
    if _source_names(parent) != [source.name for source in snapshot.generations]:
        raise LegacyDiaryBackupError("The legacy diary rotated before publication. Retry.")
    for source in snapshot.generations:
        record = os.stat(source.name, dir_fd=parent, follow_symlinks=False)
        if file_identity(record) != source.identity:
            raise LegacyDiaryBackupError("The legacy diary changed before publication. Retry.")


def read_source_snapshot(workspace: Path, max_source_bytes: int) -> SourceSnapshot | None:
    """Capture only bounded, stable regular generations, preserving exact unparsed bytes."""
    root = _workspace_directory(workspace)
    parent: int | None = None
    try:
        root_record = os.fstat(root)
        workspace_identity = (root_record.st_dev, root_record.st_ino)
        try:
            parent = _directory(".zocai", root)
        except FileNotFoundError:
            _check_workspace(root, workspace, workspace_identity)
            return None
        names = _source_names(parent)
        captured: list[SourceGeneration] = []
        remaining = min(max_source_bytes, MAX_ARCHIVE_BYTES)
        for name in names:
            initial = os.stat(name, dir_fd=parent, follow_symlinks=False)
            descriptor = os.open(
                name,
                os.O_RDONLY
                | os.O_NOFOLLOW
                | getattr(os, "O_NONBLOCK", 0)
                | getattr(os, "O_CLOEXEC", 0),
                dir_fd=parent,
            )
            with os.fdopen(descriptor, "rb") as handle:
                before = os.fstat(handle.fileno())
                if not stat.S_ISREG(before.st_mode) or file_identity(initial) != file_identity(
                    before
                ):
                    raise LegacyDiaryBackupError(
                        "The legacy diary changed while being opened. Retry."
                    )
                data = handle.read(remaining + 1)
                after = os.fstat(handle.fileno())
            if len(data) > remaining:
                raise LegacyDiaryBackupError("The legacy diary exceeds the 32 MB migration limit.")
            current = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if (
                not stat.S_ISREG(current.st_mode)
                or len(data) != before.st_size
                or file_identity(before) != file_identity(after)
                or file_identity(after) != file_identity(current)
            ):
                raise LegacyDiaryBackupError("The legacy diary changed during migration. Retry.")
            remaining -= len(data)
            captured.append(SourceGeneration(name, data, file_identity(current)))
        parent_record = os.fstat(parent)
        snapshot = SourceSnapshot(
            workspace_identity, (parent_record.st_dev, parent_record.st_ino), tuple(captured)
        )
        _check_sources(parent, snapshot)
        _check_directory(parent, ".zocai", root)
        _check_workspace(root, workspace, workspace_identity)
        return snapshot if captured else None
    finally:
        if parent is not None:
            os.close(parent)
        os.close(root)


def verify_source_snapshot(
    workspace: Path, snapshot: SourceSnapshot, archive: SourceArchive | None = None
) -> None:
    root = _workspace_directory(workspace)
    parent: int | None = None
    backup: int | None = None
    try:
        parent = _directory(".zocai", root)
        _check_sources(parent, snapshot)
        if archive is not None:
            backup = _directory(BACKUP_DIRECTORY, parent)
            record = os.fstat(backup)
            if (record.st_dev, record.st_ino) != archive.directory_identity:
                raise LegacyDiaryBackupError("The legacy byte backup directory changed. Retry.")
            for name, identity in archive.files:
                record = os.stat(name, dir_fd=backup, follow_symlinks=False)
                if not stat.S_ISREG(record.st_mode) or file_identity(record) != identity:
                    raise LegacyDiaryBackupError(
                        "A legacy byte backup changed before publication. Retry."
                    )
            _check_directory(backup, BACKUP_DIRECTORY, parent)
        _check_directory(parent, ".zocai", root)
        _check_workspace(root, workspace, snapshot.workspace_identity)
    finally:
        if backup is not None:
            os.close(backup)
        if parent is not None:
            os.close(parent)
        os.close(root)


def _verify_file(directory: int, name: str, data: bytes) -> tuple[int, int, int, int, int]:
    before = os.stat(name, dir_fd=directory, follow_symlinks=False)
    if not stat.S_ISREG(before.st_mode) or before.st_size != len(data):
        raise LegacyDiaryBackupError("A legacy byte backup is corrupt or is not a regular file.")
    descriptor = os.open(
        name,
        os.O_RDONLY | os.O_NOFOLLOW | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_CLOEXEC", 0),
        dir_fd=directory,
    )
    with os.fdopen(descriptor, "rb") as handle:
        opened = os.fstat(handle.fileno())
        if not stat.S_ISREG(opened.st_mode) or file_identity(opened) != file_identity(before):
            raise LegacyDiaryBackupError("A legacy byte backup changed while being opened.")
        copied = handle.read(len(data) + 1)
        after = os.fstat(handle.fileno())
        if (
            len(copied) != len(data)
            or hashlib.sha256(copied).digest() != hashlib.sha256(data).digest()
            or file_identity(opened) != file_identity(after)
        ):
            raise LegacyDiaryBackupError(
                "A legacy byte backup does not match its source hash or size."
            )
        os.fsync(handle.fileno())
    current = os.stat(name, dir_fd=directory, follow_symlinks=False)
    if not stat.S_ISREG(current.st_mode) or file_identity(current) != file_identity(after):
        raise LegacyDiaryBackupError("A legacy byte backup changed during verification.")
    return file_identity(current)


def _publish_file(
    directory: int, name: str, data: bytes, guard: Callable[[], None]
) -> tuple[int, int, int, int, int]:
    guard()
    try:
        os.stat(name, dir_fd=directory, follow_symlinks=False)
    except FileNotFoundError:
        temporary = ".stage-" + uuid4().hex
        descriptor = os.open(
            temporary,
            os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW | getattr(os, "O_CLOEXEC", 0),
            0o600,
            dir_fd=directory,
        )
        owned = os.fstat(descriptor)

        def cleanup() -> None:
            try:
                current = os.stat(temporary, dir_fd=directory, follow_symlinks=False)
            except FileNotFoundError:
                return
            if not stat.S_ISREG(current.st_mode) or (current.st_dev, current.st_ino) != (
                owned.st_dev,
                owned.st_ino,
            ):
                raise LegacyDiaryBackupError(
                    "The legacy byte backup staging entry changed; it was preserved."
                )
            os.unlink(temporary, dir_fd=directory)

        try:
            with os.fdopen(descriptor, "wb") as handle:
                if handle.write(data) != len(data):
                    raise OSError("The legacy byte backup write was incomplete.")
                handle.flush()
                os.fchmod(handle.fileno(), 0o400)
                os.fsync(handle.fileno())
                written_identity = file_identity(os.fstat(handle.fileno()))
            guard()
            current = os.stat(temporary, dir_fd=directory, follow_symlinks=False)
            if not stat.S_ISREG(current.st_mode) or file_identity(current) != written_identity:
                raise LegacyDiaryBackupError(
                    "The legacy byte backup staging entry changed before publication."
                )
            # A concurrent create-only migration may win; verify its exact bytes below.
            with suppress(FileExistsError):
                os.link(
                    temporary,
                    name,
                    src_dir_fd=directory,
                    dst_dir_fd=directory,
                    follow_symlinks=False,
                )
        except BaseException as exc:
            try:
                cleanup()
            except (OSError, LegacyDiaryBackupError) as cleanup_error:
                exc.add_note(str(cleanup_error))
            raise
        else:
            cleanup()
    identity = _verify_file(directory, name, data)
    guard()
    os.fsync(directory)
    return identity


def archive_source_snapshot(workspace: Path, snapshot: SourceSnapshot) -> SourceArchive:
    names = [source.name for source in snapshot.generations]
    if (
        not names
        or names != [name for name in SOURCE_NAMES if name in names]
        or sum(len(source.data) for source in snapshot.generations) > MAX_ARCHIVE_BYTES
    ):
        raise LegacyDiaryBackupError(
            "The legacy source snapshot exceeds its generation or byte bound."
        )
    sources: list[dict[str, Any]] = []
    for source in snapshot.generations:
        if source.name not in SOURCE_NAMES or len(source.data) != source.identity[2]:
            raise LegacyDiaryBackupError(
                "The legacy source snapshot has an invalid generation identity."
            )
        digest = hashlib.sha256(source.data).hexdigest()
        sources.append(
            {
                "source": ".zocai/" + source.name,
                "blob": "raw-" + digest + ".jsonl",
                "bytes": len(source.data),
                "sha256": digest,
                "sourceIdentity": dict(
                    zip(
                        ("device", "inode", "bytes", "mtimeNs", "ctimeNs"),
                        source.identity,
                        strict=True,
                    )
                ),
            }
        )
    manifest = json.dumps(
        {"schemaVersion": 1, "workspaceRoot": str(workspace), "sources": sources},
        sort_keys=True,
        ensure_ascii=False,
        allow_nan=False,
    ).encode()
    if len(manifest) > MAX_MANIFEST_BYTES:
        raise LegacyDiaryBackupError("The legacy byte backup manifest exceeds its bound.")
    digest = hashlib.sha256(manifest).hexdigest()
    name = "generation-" + digest + ".v1.json"
    root = _workspace_directory(workspace)
    parent: int | None = None
    backup: int | None = None
    archived: list[tuple[str, tuple[int, int, int, int, int]]] = []
    try:
        parent = _directory(".zocai", root)
        _check_sources(parent, snapshot)
        _check_directory(parent, ".zocai", root)
        _check_workspace(root, workspace, snapshot.workspace_identity)
        backup = _directory(BACKUP_DIRECTORY, parent, create=True)

        def guard() -> None:
            assert parent is not None and backup is not None
            _check_sources(parent, snapshot)
            _check_directory(backup, BACKUP_DIRECTORY, parent)
            for archived_name, archived_identity in archived:
                current = os.stat(archived_name, dir_fd=backup, follow_symlinks=False)
                if not stat.S_ISREG(current.st_mode) or file_identity(current) != archived_identity:
                    raise LegacyDiaryBackupError(
                        "A legacy byte backup changed during archive publication."
                    )
            _check_directory(parent, ".zocai", root)
            _check_workspace(root, workspace, snapshot.workspace_identity)

        for source, record in zip(snapshot.generations, sources, strict=True):
            identity = _publish_file(backup, record["blob"], source.data, guard)
            archived.append((record["blob"], identity))
        _check_sources(parent, snapshot)
        # This create-only manifest is the commit point; no canonical import may precede it.
        identity = _publish_file(backup, name, manifest, guard)
        archived.append((name, identity))
        guard()
        backup_stat = os.fstat(backup)
        backup_identity = (backup_stat.st_dev, backup_stat.st_ino)
        os.fsync(root)
    finally:
        if backup is not None:
            os.close(backup)
        if parent is not None:
            os.close(parent)
        os.close(root)
    return SourceArchive(
        {
            "schemaVersion": 1,
            "manifest": ".zocai/" + BACKUP_DIRECTORY + "/" + name,
            "sha256": digest,
        },
        backup_identity,
        tuple(archived),
    )
