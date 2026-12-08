"""Confined filesystem compatibility API for the local browser development app.

The production app never imports this router. Paths are resolved against one
developer-selected root, and descriptor-relative operations refuse symlinks at
every step so a changed parent cannot redirect a read or write outside it.
"""

from __future__ import annotations

import asyncio
import os
import stat
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Any

from fastapi import APIRouter, HTTPException, Query
from pydantic import BaseModel, ConfigDict, Field

MAX_TEXT_BYTES = 1024 * 1024
MAX_BODY_BYTES = MAX_TEXT_BYTES * 6 + 32_768
MAX_TREE_ENTRIES = 5_000
MAX_COPY_BYTES = 64 * 1024 * 1024
MAX_DEPTH = 6
_SKIP_DIRS = frozenset(
    {
        "node_modules",
        "__pycache__",
        ".git",
        ".venv",
        "dist",
        ".cache",
        "target",
        ".pytest_cache",
        "build",
        ".next",
        ".turbo",
        "coverage",
        ".parcel-cache",
        "out",
        ".output",
        "gen",
        "binaries",
        "graphify-out",
    }
)
_VISIBLE_DOTFILES = frozenset({".gitignore", ".env.example", ".eslintrc.cjs", ".eslintrc.js"})
_DIR_FLAGS = os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW


class PathBody(BaseModel):
    model_config = ConfigDict(extra="forbid")
    path: str = Field(min_length=1, max_length=4096)


class WriteBody(PathBody):
    content: str = Field(default="", max_length=MAX_TEXT_BYTES)


class MoveBody(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)
    source: str = Field(alias="from", min_length=1, max_length=4096)
    to: str = Field(min_length=1, max_length=4096)


def _error(exc: OSError) -> HTTPException:
    if isinstance(exc, FileNotFoundError):
        return HTTPException(404, "Path does not exist")
    if isinstance(exc, FileExistsError):
        return HTTPException(409, "Destination already exists")
    if isinstance(exc, (NotADirectoryError, IsADirectoryError)):
        return HTTPException(400, "Path has the wrong file type")
    return HTTPException(403, "Filesystem operation refused")


def _regular_or_dir(info: os.stat_result) -> None:
    if stat.S_ISLNK(info.st_mode):
        raise HTTPException(403, "Symlink paths are not allowed")
    if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
        raise HTTPException(403, "Special files are not allowed")


class DevFilesystem:
    def __init__(self, root: Path) -> None:
        self.root = root.resolve(strict=True)
        if not self.root.is_dir():
            raise ValueError("Browser development workspace must be a directory")

    def checked_path(self, raw: str, *, allow_root: bool = False) -> Path:
        if not raw or "\x00" in raw or len(raw) > 4096:
            raise HTTPException(400, "Invalid path")
        requested = Path(raw)
        if ".." in requested.parts:
            raise HTTPException(403, "Parent traversal is not allowed")
        candidate = requested if requested.is_absolute() else self.root / requested
        try:
            relative = candidate.relative_to(self.root)
            candidate.resolve(strict=False).relative_to(self.root)
        except (ValueError, OSError, RuntimeError) as exc:
            raise HTTPException(403, "Path is outside the workspace") from exc
        current = self.root
        for part in relative.parts:
            current /= part
            if current.is_symlink():
                raise HTTPException(403, "Symlink paths are not allowed")
        if not relative.parts and not allow_root:
            raise HTTPException(403, "Workspace root mutation is not allowed")
        return candidate

    @contextmanager
    def directory(self, path: Path, *, create: bool = False) -> Iterator[int]:
        """Open each parent with O_NOFOLLOW, retaining its directory descriptor."""
        opened: list[int] = []
        try:
            fd = os.open(self.root, _DIR_FLAGS)
            opened.append(fd)
            for part in path.relative_to(self.root).parts:
                if create:
                    with suppress(FileExistsError):
                        os.mkdir(part, dir_fd=fd)
                fd = os.open(part, _DIR_FLAGS, dir_fd=fd)
                opened.append(fd)
            yield fd
        except OSError as exc:
            raise _error(exc) from exc
        finally:
            for fd in reversed(opened):
                os.close(fd)

    def read(self, raw: str) -> str:
        path = self.checked_path(raw, allow_root=True)
        if path == self.root:
            raise HTTPException(400, "Path is not a regular file")
        with self.directory(path.parent) as parent:
            try:
                fd = os.open(path.name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=parent)
                with os.fdopen(fd, "rb") as source:
                    info = os.fstat(source.fileno())
                    _regular_or_dir(info)
                    if not stat.S_ISREG(info.st_mode):
                        raise HTTPException(400, "Path is not a regular file")
                    content = source.read(MAX_TEXT_BYTES + 1)
            except OSError as exc:
                raise _error(exc) from exc
        if len(content) > MAX_TEXT_BYTES:
            raise HTTPException(413, "Text file exceeds the development size limit")
        try:
            text = content.decode("utf-8")
        except UnicodeDecodeError as exc:
            raise HTTPException(415, "File is not UTF-8 text") from exc
        if "\x00" in text:
            raise HTTPException(415, "File is not text")
        return text

    def write(self, raw: str, content: str, *, only_create: bool = False) -> str:
        path = self.checked_path(raw)
        encoded = content.encode("utf-8")
        if len(encoded) > MAX_TEXT_BYTES:
            raise HTTPException(413, "Text exceeds the development size limit")
        if "\x00" in content:
            raise HTTPException(415, "Content is not text")
        with self.directory(path.parent, create=True) as parent:
            try:
                try:
                    info = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
                except FileNotFoundError:
                    pass
                else:
                    _regular_or_dir(info)
                    if not stat.S_ISREG(info.st_mode):
                        raise HTTPException(409, "Path already exists as a directory")
                    if only_create:
                        return str(path)
                flags = os.O_WRONLY | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK
                flags |= os.O_EXCL if only_create else os.O_TRUNC
                fd = os.open(path.name, flags, 0o644, dir_fd=parent)
                with os.fdopen(fd, "wb") as target:
                    _regular_or_dir(os.fstat(target.fileno()))
                    target.write(encoded)
            except OSError as exc:
                raise _error(exc) from exc
        return str(path)

    def mkdir(self, raw: str) -> str:
        path = self.checked_path(raw)
        with self.directory(path, create=True):
            pass
        return str(path)

    def file_stat(self, raw: str) -> dict[str, Any]:
        path = self.checked_path(raw, allow_root=True)
        try:
            if path == self.root:
                with self.directory(path) as fd:
                    info = os.fstat(fd)
            else:
                with self.directory(path.parent) as fd:
                    info = os.stat(path.name, dir_fd=fd, follow_symlinks=False)
            _regular_or_dir(info)
        except FileNotFoundError:
            return self._missing_stat()
        except HTTPException as exc:
            if exc.status_code == 404:
                return self._missing_stat()
            raise
        except OSError as exc:
            raise _error(exc) from exc
        return {
            "exists": True,
            "is_dir": stat.S_ISDIR(info.st_mode),
            "is_file": stat.S_ISREG(info.st_mode),
            "size": info.st_size,
            "modified_ms": info.st_mtime_ns / 1_000_000,
        }

    @staticmethod
    def _missing_stat() -> dict[str, Any]:
        return {"exists": False, "is_dir": False, "is_file": False, "size": 0, "modified_ms": None}

    def list_tree(self, raw: str, depth: int) -> list[dict[str, Any]]:
        path = self.checked_path(raw, allow_root=True)
        remaining = [MAX_TREE_ENTRIES]

        def walk(fd: int, location: Path, level: int) -> list[dict[str, Any]]:
            entries: list[str] = []
            with os.scandir(fd) as scan:
                for entry in scan:
                    # Bound scanning as well as returned entries, including hidden entries.
                    if len(entries) >= MAX_TREE_ENTRIES:
                        break
                    entries.append(entry.name)
            nodes: list[dict[str, Any]] = []
            for name in sorted(entries):
                if remaining[0] <= 0:
                    break
                if name.startswith(".") and name not in _VISIBLE_DOTFILES:
                    continue
                info = os.stat(name, dir_fd=fd, follow_symlinks=False)
                if stat.S_ISLNK(info.st_mode):
                    continue
                if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
                    continue
                is_dir = stat.S_ISDIR(info.st_mode)
                if is_dir and name in _SKIP_DIRS:
                    continue
                remaining[0] -= 1
                child = location / name
                children = None
                if is_dir and level < depth and remaining[0] > 0:
                    child_fd = os.open(name, _DIR_FLAGS, dir_fd=fd)
                    try:
                        children = walk(child_fd, child, level + 1)
                    finally:
                        os.close(child_fd)
                nodes.append(
                    {
                        "name": name,
                        "path": str(child),
                        "kind": "dir" if is_dir else "file",
                        "children": children,
                    }
                )
            return sorted(nodes, key=lambda node: (node["kind"] != "dir", node["name"]))

        try:
            with self.directory(path) as fd:
                return walk(fd, path, 0)
        except OSError as exc:
            raise _error(exc) from exc

    def _inspect_tree(
        self, parent: int, name: str, budget: list[int], depth: int = 0, *, copying: bool = False
    ) -> None:
        """Validate the entire source before a recursive mutation begins."""
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        _regular_or_dir(info)
        budget[0] += 1
        budget[1] += info.st_size if stat.S_ISREG(info.st_mode) else 0
        if budget[0] > MAX_TREE_ENTRIES or (copying and budget[1] > MAX_COPY_BYTES) or depth > 64:
            raise HTTPException(413, "Tree exceeds the development operation limit")
        if stat.S_ISDIR(info.st_mode):
            fd = os.open(name, _DIR_FLAGS, dir_fd=parent)
            try:
                with os.scandir(fd) as scan:
                    for child in scan:
                        self._inspect_tree(fd, child.name, budget, depth + 1, copying=copying)
            finally:
                os.close(fd)

    def move(self, source: str, destination: str) -> str:
        origin = self.checked_path(source)
        target = self.checked_path(destination)
        if target == origin or origin in target.parents:
            raise HTTPException(400, "Destination must be outside the source tree")
        try:
            with (
                self.directory(origin.parent) as src,
                self.directory(target.parent, create=True) as dst,
            ):
                self._inspect_tree(src, origin.name, [0, 0])
                try:
                    os.stat(target.name, dir_fd=dst, follow_symlinks=False)
                except FileNotFoundError:
                    pass
                else:
                    raise HTTPException(409, "Destination already exists")
                os.rename(origin.name, target.name, src_dir_fd=src, dst_dir_fd=dst)
        except OSError as exc:
            raise _error(exc) from exc
        return str(target)

    def _remove(self, parent: int, name: str, budget: list[int], depth: int = 0) -> None:
        info = os.stat(name, dir_fd=parent, follow_symlinks=False)
        _regular_or_dir(info)
        budget[0] += 1
        if budget[0] > MAX_TREE_ENTRIES or depth > 64:
            raise HTTPException(413, "Tree exceeds the development operation limit")
        if stat.S_ISDIR(info.st_mode):
            fd = os.open(name, _DIR_FLAGS, dir_fd=parent)
            try:
                with os.scandir(fd) as scan:
                    for child in scan:
                        self._remove(fd, child.name, budget, depth + 1)
            finally:
                os.close(fd)
            os.rmdir(name, dir_fd=parent)
        else:
            os.unlink(name, dir_fd=parent)

    def delete(self, raw: str) -> None:
        path = self.checked_path(raw)
        try:
            with self.directory(path.parent) as parent:
                self._inspect_tree(parent, path.name, [0, 0])
                self._remove(parent, path.name, [0])
        except OSError as exc:
            raise _error(exc) from exc

    def _copy(
        self, src: int, source: str, dst: int, target: str, budget: list[int], depth: int = 0
    ) -> None:
        info = os.stat(source, dir_fd=src, follow_symlinks=False)
        _regular_or_dir(info)
        budget[0] += 1
        if budget[0] > MAX_TREE_ENTRIES or depth > 64:
            raise HTTPException(413, "Tree exceeds the development operation limit")
        if stat.S_ISDIR(info.st_mode):
            source_fd = os.open(source, _DIR_FLAGS, dir_fd=src)
            try:
                os.mkdir(target, dir_fd=dst)
                target_fd = os.open(target, _DIR_FLAGS, dir_fd=dst)
                try:
                    with os.scandir(source_fd) as scan:
                        for child in scan:
                            self._copy(
                                source_fd, child.name, target_fd, child.name, budget, depth + 1
                            )
                finally:
                    os.close(target_fd)
            finally:
                os.close(source_fd)
        else:
            source_fd = os.open(source, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=src)
            with os.fdopen(source_fd, "rb") as infile:
                _regular_or_dir(os.fstat(infile.fileno()))
                target_fd = os.open(
                    target, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=dst
                )
                with os.fdopen(target_fd, "wb") as outfile:
                    while chunk := infile.read(64 * 1024):
                        budget[1] += len(chunk)
                        if budget[1] > MAX_COPY_BYTES:
                            raise HTTPException(413, "Copy exceeds the development size limit")
                        outfile.write(chunk)

    def duplicate(self, raw: str) -> str:
        path = self.checked_path(raw)
        try:
            with self.directory(path.parent) as parent:
                self._inspect_tree(parent, path.name, [0, 0], copying=True)
                info = os.stat(path.name, dir_fd=parent, follow_symlinks=False)
                suffix = path.suffix if stat.S_ISREG(info.st_mode) else ""
                base = path.name[: -len(suffix)] if suffix else path.name
                for n in range(1, 1001):
                    name = f"{base} copy{'' if n == 1 else ' ' + str(n)}{suffix}"
                    try:
                        os.stat(name, dir_fd=parent, follow_symlinks=False)
                    except FileNotFoundError:
                        break
                else:
                    raise HTTPException(409, "Too many duplicate siblings")
                self._copy(parent, path.name, parent, name, [0, 0])
        except OSError as exc:
            raise _error(exc) from exc
        return str(path.parent / name)


def create_dev_fs_router(root: Path) -> APIRouter:
    fs = DevFilesystem(root)
    router = APIRouter(prefix="/api")

    @router.get("/workspace")
    async def workspace() -> dict[str, str]:
        return {"root": str(fs.root)}

    @router.get("/fs/list")
    async def list_dir(
        path: str | None = Query(None, max_length=4096), depth: int = Query(4, ge=0, le=MAX_DEPTH)
    ) -> list[dict[str, Any]]:
        return await asyncio.to_thread(
            fs.list_tree, path if path is not None else str(fs.root), depth
        )

    @router.get("/fs/read")
    async def read(path: str = Query(..., min_length=1, max_length=4096)) -> dict[str, str]:
        return {"content": await asyncio.to_thread(fs.read, path)}

    @router.post("/fs/write")
    async def write(body: WriteBody) -> dict[str, Any]:
        return {"ok": True, "path": await asyncio.to_thread(fs.write, body.path, body.content)}

    @router.get("/fs/stat")
    async def file_stat(path: str = Query(..., min_length=1, max_length=4096)) -> dict[str, Any]:
        return await asyncio.to_thread(fs.file_stat, path)

    @router.post("/fs/create")
    async def create(body: PathBody) -> dict[str, Any]:
        return {
            "ok": True,
            "path": await asyncio.to_thread(fs.write, body.path, "", only_create=True),
        }

    @router.post("/fs/mkdir")
    async def mkdir(body: PathBody) -> dict[str, Any]:
        return {"ok": True, "path": await asyncio.to_thread(fs.mkdir, body.path)}

    @router.post("/fs/rename")
    @router.post("/fs/move")
    async def move(body: MoveBody) -> dict[str, Any]:
        return {"ok": True, "path": await asyncio.to_thread(fs.move, body.source, body.to)}

    @router.delete("/fs/delete")
    async def delete(path: str = Query(..., min_length=1, max_length=4096)) -> dict[str, bool]:
        await asyncio.to_thread(fs.delete, path)
        return {"ok": True}

    @router.post("/fs/duplicate")
    async def duplicate(body: PathBody) -> dict[str, Any]:
        return {"ok": True, "path": await asyncio.to_thread(fs.duplicate, body.path)}

    return router
