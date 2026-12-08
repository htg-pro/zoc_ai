"""Offline source registry with atomic revisions and reproducible cited excerpts."""

from __future__ import annotations

import base64
import hashlib
import heapq
import json
import os
import queue
import re
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from collections import Counter
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Literal

from pydantic import ValidationError
from shared_schema.knowledge_contracts import (
    KnowledgeCitation,
    KnowledgeCollection,
    KnowledgeDocument,
    KnowledgeImportRequest,
    KnowledgeQueryRequest,
    KnowledgeSnapshot,
    KnowledgeSource,
    KnowledgeUpdateRequest,
)

from zocai_gateway.knowledge_embeddings import MAX_CANDIDATES, KnowledgeReranker
from zocai_gateway.workspace_index import FastEmbedEmbedder, WorkspaceEmbedder

MAX_BYTES = 20_000_000
MAX_TEXT = 2_000_000
MAX_REGISTRY_BYTES = 150_000_000
PDF_TIMEOUT = 30
TEXT_SUFFIXES = {".txt", ".log", ".rst"}
MARKDOWN_SUFFIXES = {".md", ".markdown", ".mdx"}
CODE_SUFFIXES = {
    ".py",
    ".ts",
    ".tsx",
    ".js",
    ".jsx",
    ".json",
    ".yaml",
    ".yml",
    ".toml",
    ".rs",
    ".go",
    ".java",
    ".c",
    ".h",
    ".cpp",
    ".cs",
    ".css",
    ".sql",
    ".sh",
    ".xml",
    ".gd",
}


class KnowledgeConflict(ValueError):
    """A mutation must be retried from the current source registry."""


class KnowledgeCorruption(RuntimeError):
    """Unreadable or newer storage must not be overwritten."""


def _stamp() -> str:
    return datetime.now(UTC).isoformat()


def _hash(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def _title(value: str) -> str:
    value = value.strip()
    if not value or len(value) > 200:
        raise ValueError("Use a title between 1 and 200 characters.")
    return value


def _excerpt(text: str, terms: set[str]) -> tuple[str, int] | None:
    """Find a bounded original-text window that includes an actual lexical match."""
    match = next(
        (match for match in re.finditer(r"\w+", text) if match.group().casefold() in terms),
        None,
    )
    if match is None:
        return None
    offset = 0 if len(text) <= 4000 else max(0, match.start() - 1000)
    # Keep the matched word whole whenever it fits in the excerpt budget.
    if match.end() - offset > 4000 and match.end() - match.start() <= 4000:
        offset = match.end() - 4000
    excerpt = text[offset : offset + 4000].rstrip("\n")
    return excerpt, text[:offset].count("\n")


def _passages(text: str, kind: str) -> Iterator[tuple[int | None, int, str]]:
    # Poppler preserves PDF page boundaries as form feeds. Retain blank pages in
    # the numbering, and leave older text with no recorded boundary unpaged.
    pages = enumerate(text.split("\f"), 1) if kind == "pdf" and "\f" in text else ((None, text),)
    for page, contents in pages:
        lines = contents.split("\n")
        for start in range(0, len(lines), 25):
            yield page, start, "\n".join(lines[start : start + 25])


def _citation_order(row: KnowledgeCitation) -> tuple[float, str, int, int]:
    return -row.score, row.source_id, row.page or 0, row.line_start


def pdf_support() -> tuple[bool, str | None]:
    if shutil.which("pdftotext", path=os.defpath):
        return True, None
    return (
        False,
        "PDF text extraction is unavailable. Install system Poppler (pdftotext). Scanned PDFs require OCR and are unsupported.",
    )


def _extract_pdf(raw: bytes) -> str:
    executable = shutil.which("pdftotext", path=os.defpath)
    if executable is None:
        raise ValueError(pdf_support()[1])
    with tempfile.TemporaryDirectory(prefix="zoc-knowledge-pdf-") as folder:
        path = Path(folder) / "source.pdf"
        path.write_bytes(raw)
        environment = {"PATH": os.defpath}
        if "SYSTEMROOT" in os.environ:
            environment["SYSTEMROOT"] = os.environ["SYSTEMROOT"]
        process = subprocess.Popen(
            [executable, "-layout", str(path), "-"],
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            env=environment,
        )
        assert process.stdout is not None
        chunks: queue.Queue[bytes] = queue.Queue(maxsize=1)
        stopped = threading.Event()

        def read() -> None:
            assert process.stdout is not None
            while not stopped.is_set():
                chunk = process.stdout.read(65536)
                while not stopped.is_set():
                    try:
                        chunks.put(chunk, timeout=0.1)
                        break
                    except queue.Full:
                        pass
                if not chunk:
                    return

        reader = threading.Thread(target=read, daemon=True)
        reader.start()
        deadline = time.monotonic() + PDF_TIMEOUT
        output = bytearray()
        try:
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    raise TimeoutError
                chunk = chunks.get(timeout=remaining)
                if not chunk:
                    break
                output.extend(chunk)
                if len(output) > MAX_TEXT * 4:
                    raise ValueError("Extracted PDF text exceeds the 2 million character limit.")
            if process.wait(timeout=max(0.001, deadline - time.monotonic())):
                raise ValueError(
                    "PDF text extraction failed. Encrypted or damaged PDFs are unsupported."
                )
            return output.decode("utf-8", errors="strict")
        except (queue.Empty, TimeoutError, subprocess.TimeoutExpired) as exc:
            raise ValueError("PDF text extraction timed out. Use a smaller PDF.") from exc
        except UnicodeDecodeError as exc:
            raise ValueError(
                "PDF text extraction returned invalid UTF-8. Recreate or convert this PDF."
            ) from exc
        finally:
            stopped.set()
            if process.poll() is None:
                process.kill()
            process.wait(timeout=5)
            reader.join(timeout=1)
            process.stdout.close()


def _extract(
    raw: bytes, filename: str
) -> tuple[str, Literal["text", "markdown", "code", "csv", "pdf"]]:
    kind: Literal["text", "markdown", "code", "csv", "pdf"]
    if len(raw) > MAX_BYTES:
        raise ValueError("The source exceeds the 20 MB import limit.")
    suffix = Path(filename).suffix.lower()
    if suffix == ".pdf":
        available, reason = pdf_support()
        if not available:
            raise ValueError(reason)
        if not raw.startswith(b"%PDF-"):
            raise ValueError("This file is not a valid PDF.")
        text = _extract_pdf(raw)
        if not text.strip():
            raise ValueError(
                "This PDF contains no extractable text. Scanned PDFs require OCR and are unsupported."
            )
        kind = "pdf"
    else:
        if suffix in MARKDOWN_SUFFIXES:
            kind = "markdown"
        elif suffix in CODE_SUFFIXES:
            kind = "code"
        elif suffix in {".csv", ".tsv"}:
            kind = "csv"
        elif suffix in TEXT_SUFFIXES or not suffix:
            kind = "text"
        else:
            raise ValueError("Supported sources are UTF-8 text, Markdown, code, CSV and text PDFs.")
        try:
            text = raw.decode("utf-8-sig", errors="strict")
        except UnicodeDecodeError as exc:
            raise ValueError("This source is not UTF-8 text. Convert it before importing.") from exc
    if "\0" in text:
        raise ValueError("Binary files are unsupported.")
    text = text.replace("\r\n", "\n").replace("\r", "\n")
    if not text.strip():
        raise ValueError("The source contains no text to index.")
    if len(text) > MAX_TEXT:
        raise ValueError("Extracted text exceeds the 2 million character limit.")
    return text, kind


class KnowledgeStore:
    """One workspace-keyed JSON transaction holds metadata and its source text."""

    def __init__(
        self,
        root: Path | str | None = None,
        *,
        embedding_factory: Callable[[], WorkspaceEmbedder] | None = None,
    ) -> None:
        home = Path(os.environ.get("ZOC_STUDIO_HOME", str(Path.home())))
        self.root = Path(root) if root is not None else home / ".zoc-studio" / "knowledge"
        self._lock = threading.RLock()
        if embedding_factory is None and os.environ.get("ZOC_STUDIO_KNOWLEDGE_EMBEDDINGS") == "1":
            embedding_factory = FastEmbedEmbedder
        self._reranker = KnowledgeReranker(embedding_factory) if embedding_factory else None

    def _paths(self, workspace: str) -> tuple[Path, Path]:
        root = Path(workspace).expanduser().resolve()
        if not root.is_dir():
            raise ValueError("Open an existing workspace before managing knowledge.")
        directory = self.root / hashlib.sha256(str(root).encode()).hexdigest()[:32]
        if self.root.is_symlink() or directory.is_symlink():
            raise KnowledgeCorruption("Knowledge storage must not be a symbolic link.")
        path = directory / "sources.json"
        if path.is_symlink():
            raise KnowledgeCorruption("The knowledge registry must not be a symbolic link.")
        return directory, path

    @contextmanager
    def _transaction(self, workspace: str) -> Iterator[Path]:
        with self._lock:
            directory, path = self._paths(workspace)
            directory.mkdir(parents=True, exist_ok=True)
            lock_path = directory / ".lock"
            if lock_path.is_symlink():
                raise KnowledgeCorruption("The knowledge lock must not be a symbolic link.")
            with lock_path.open("a+b") as handle:
                if sys.platform == "win32":
                    import msvcrt

                    handle.seek(0)
                    if not handle.read(1):
                        handle.write(b"\0")
                        handle.flush()
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
                else:
                    import fcntl

                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
                try:
                    yield path
                finally:
                    if sys.platform == "win32":
                        handle.seek(0)
                        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                    else:
                        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)

    def _load(self, path: Path) -> dict[str, Any]:
        if not path.exists():
            backup = path.with_suffix(".json.bak")
            if backup.exists() or backup.is_symlink():
                raise KnowledgeCorruption(
                    "The knowledge registry is missing. Preserve its backup and restore it before saving."
                )
            return {
                "schemaVersion": 1,
                "revision": 0,
                "sources": [],
                "collections": [],
                "texts": {},
                "files": {},
            }
        try:
            if path.stat().st_size > MAX_REGISTRY_BYTES:
                raise ValueError("The registry exceeds its storage limit.")
            state = json.loads(path.read_text(encoding="utf-8"))
            if (
                not isinstance(state, dict)
                or set(state)
                != {"schemaVersion", "revision", "sources", "collections", "texts", "files"}
                or type(state.get("schemaVersion")) is not int
                or state["schemaVersion"] != 1
                or type(state.get("revision")) is not int
                or state["revision"] < 0
            ):
                raise ValueError("Unsupported registry version.")
            KnowledgeSnapshot.model_validate(
                {
                    **{
                        key: state[key]
                        for key in ("schemaVersion", "revision", "sources", "collections")
                    },
                    "pdfAvailable": pdf_support()[0],
                    "workspaceRoot": "/",
                }
            )
            if not isinstance(state["texts"], dict) or not isinstance(state["files"], dict):
                raise ValueError("Invalid source content.")
            source_ids = [source["id"] for source in state["sources"]]
            collection_ids = [collection["id"] for collection in state["collections"]]
            if (
                len(set(source_ids)) != len(source_ids)
                or len(source_ids) > 1000
                or len(set(collection_ids)) != len(collection_ids)
                or set(state["texts"]) != set(source_ids)
                or set(state["files"])
                != {
                    source["id"]
                    for source in state["sources"]
                    if source["origin"] not in {"note", "pasted", "uploaded"}
                }
            ):
                raise ValueError("Invalid registry identities.")
            for signature in state["files"].values():
                if (
                    not isinstance(signature, list)
                    or len(signature) != 5
                    or any(type(value) is not int for value in signature)
                    or not 0 <= signature[1] <= MAX_BYTES
                    or signature[3] < 0
                    or signature[4] < 0
                ):
                    raise ValueError("Invalid persisted file signature.")
            for source in state["sources"]:
                text = state["texts"].get(source["id"])
                if (
                    not isinstance(text, str)
                    or type(source["revision"]) is not int
                    or type(source["characters"]) is not int
                    or type(source["approvedForMemory"]) is not bool
                    or len(text) > MAX_TEXT
                    or len(text) != source["characters"]
                    or _hash(text) != source["contentHash"]
                    or (
                        source.get("collectionId") is not None
                        and source["collectionId"] not in collection_ids
                    )
                ):
                    raise ValueError("Source content hash mismatch.")
            if sum(len(value) for value in state["texts"].values()) > MAX_BYTES:
                raise ValueError("The workspace knowledge text limit has been reached.")
            return dict(state)
        except (ValueError, KeyError, ValidationError, TypeError) as exc:
            raise KnowledgeCorruption(
                "The knowledge registry is unreadable. Preserve it and restore from a backup."
            ) from exc

    @staticmethod
    def _save(path: Path, state: dict[str, Any], expected: int) -> None:
        if state["revision"] != expected:
            raise KnowledgeConflict("Knowledge changed in another window. Refresh before saving.")
        state["revision"] += 1
        descriptor, temporary = tempfile.mkstemp(prefix=".sources-", dir=path.parent)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as handle:
                json.dump(state, handle, ensure_ascii=False, separators=(",", ":"), allow_nan=False)
                handle.flush()
                os.fsync(handle.fileno())
            if path.exists():
                backup = path.with_suffix(".json.bak")
                if backup.is_symlink():
                    raise KnowledgeCorruption("The knowledge backup must not be a symbolic link.")
                backup_descriptor, backup_temporary = tempfile.mkstemp(
                    prefix=".sources-backup-", dir=path.parent
                )
                os.close(backup_descriptor)
                try:
                    shutil.copyfile(path, backup_temporary)
                    with open(backup_temporary, "rb") as handle:
                        os.fsync(handle.fileno())
                    os.replace(backup_temporary, backup)
                finally:
                    if os.path.exists(backup_temporary):
                        os.unlink(backup_temporary)
            os.replace(temporary, path)
            if os.name != "nt":
                directory = os.open(path.parent, os.O_RDONLY)
                try:
                    os.fsync(directory)
                finally:
                    os.close(directory)
        finally:
            if os.path.exists(temporary):
                os.unlink(temporary)

    @staticmethod
    def _source(state: dict[str, Any], source_id: str) -> dict[str, Any]:
        source = next((row for row in state["sources"] if row["id"] == source_id), None)
        if source is None:
            raise KeyError("The knowledge source no longer exists.")
        assert isinstance(source, dict)
        return source

    @staticmethod
    def _collection(state: dict[str, Any], collection_id: str | None) -> None:
        if collection_id is not None and not any(
            row["id"] == collection_id for row in state["collections"]
        ):
            raise KeyError("The knowledge collection no longer exists.")

    @staticmethod
    def _file(workspace: str, name: str) -> Path:
        root = Path(workspace).expanduser().resolve()
        candidate = Path(name).expanduser()
        candidate = candidate if candidate.is_absolute() else root / candidate
        resolved = candidate.resolve()
        if not resolved.is_relative_to(root) or candidate.is_symlink():
            raise ValueError("The source must be a regular file inside the current workspace.")
        if not resolved.is_file():
            raise ValueError("The source file does not exist.")
        if resolved.stat().st_size > MAX_BYTES:
            raise ValueError("The source exceeds the 20 MB import limit.")
        return resolved

    @staticmethod
    def _signature(stat: os.stat_result) -> list[int]:
        return [stat.st_mtime_ns, stat.st_size, stat.st_ctime_ns, stat.st_ino, stat.st_dev]

    def _read_file(self, workspace: str, name: str) -> tuple[Path, bytes, list[int]]:
        file = self._file(workspace, name)
        descriptor = os.open(
            file, os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
        )
        with os.fdopen(descriptor, "rb") as handle:
            metadata = os.fstat(handle.fileno())
            if not stat.S_ISREG(metadata.st_mode):
                raise ValueError("The source must be a regular file inside the current workspace.")
            before = self._signature(metadata)
            if before != self._signature(self._file(workspace, name).stat()):
                raise KnowledgeConflict("The source changed while opening it. Retry indexing.")
            raw = handle.read(MAX_BYTES + 1)
            after = self._signature(os.fstat(handle.fileno()))
        if before != after or after != self._signature(self._file(workspace, name).stat()):
            raise KnowledgeConflict("The source changed while reading it. Retry indexing.")
        return file, raw, after

    def _source_view(
        self, record: dict[str, Any], file_state: list[int] | None, workspace: str
    ) -> KnowledgeSource:
        row = dict(record)
        if file_state:
            try:
                path = self._file(workspace, row["origin"])
                if self._signature(path.stat()) != file_state:
                    row.update(
                        status="stale",
                        reason="The file changed. Reindex before using its content.",
                    )
            except (OSError, ValueError):
                row.update(
                    status="error",
                    reason="The source file is missing or outside the workspace.",
                )
        return KnowledgeSource.model_validate(row)

    def _snapshot(self, state: dict[str, Any], workspace: str) -> KnowledgeSnapshot:
        available, reason = pdf_support()
        snapshot = KnowledgeSnapshot(
            workspace_root=str(Path(workspace).resolve()),
            revision=state["revision"],
            sources=[
                self._source_view(row, state["files"].get(row["id"]), workspace)
                for row in state["sources"]
            ],
            collections=[KnowledgeCollection.model_validate(row) for row in state["collections"]],
            pdf_available=available,
            pdf_reason=reason,
        )
        if self._reranker is not None:
            state_name, embedding_reason = self._reranker.status
            snapshot.embeddings_state = state_name
            snapshot.embeddings_reason = embedding_reason
            snapshot.embeddings_available = state_name == "ready"
            snapshot.search_mode = "hybrid" if snapshot.embeddings_available else "lexical"
        return snapshot

    def snapshot(self, workspace: str) -> KnowledgeSnapshot:
        with self._transaction(workspace) as path:
            return self._snapshot(self._load(path), workspace)

    def document(self, workspace: str, source_id: str) -> KnowledgeDocument:
        with self._transaction(workspace) as path:
            state = self._load(path)
            self._source(state, source_id)
            source = next(
                row for row in self._snapshot(state, workspace).sources if row.id == source_id
            )
            return KnowledgeDocument(source=source, text=state["texts"][source_id])

    def import_source(
        self, workspace: str, req: KnowledgeImportRequest, *, note: bool = False
    ) -> KnowledgeSnapshot:
        if sum(value is not None for value in (req.path, req.text, req.data_base64)) != 1:
            raise ValueError("Supply exactly one file path, text or uploaded file.")
        file_state = None
        if req.path is not None:
            file, raw, file_state = self._read_file(workspace, req.path)
            filename, origin = file.name, str(file)
        elif req.data_base64 is not None:
            try:
                raw = base64.b64decode(req.data_base64, validate=True)
            except ValueError as exc:
                raise ValueError("The uploaded file is not valid base64.") from exc
            filename, origin = req.filename or "source.txt", "uploaded"
        else:
            raw, filename, origin = (
                (req.text or "").encode(),
                req.filename or "source.txt",
                "note" if note else "pasted",
            )
        text, kind = _extract(raw, filename)
        source_id = str(uuid.uuid4())
        source = KnowledgeSource(
            id=source_id,
            title=_title(req.title or filename),
            kind="note" if note else kind,
            origin=origin,
            content_hash=_hash(text),
            revision=1,
            status="indexed",
            collection_id=req.collection_id,
            updated_at=_stamp(),
            characters=len(text),
        )
        with self._transaction(workspace) as path:
            state = self._load(path)
            self._collection(state, req.collection_id)
            if (
                len(state["sources"]) >= 1000
                or sum(len(value) for value in state["texts"].values()) + len(text) > MAX_BYTES
            ):
                raise ValueError(
                    "The workspace knowledge limit is 1000 sources or 20 million text characters."
                )
            if not note and any(
                row["contentHash"] == source.content_hash and row["origin"] == origin
                for row in state["sources"]
            ):
                raise KnowledgeConflict("This source content is already imported.")
            state["sources"].append(source.model_dump(by_alias=True))
            state["texts"][source_id] = text
            if file_state:
                state["files"][source_id] = file_state
            self._save(path, state, req.expected_revision)
            return self._snapshot(state, workspace)

    def update_source(
        self, workspace: str, source_id: str, req: KnowledgeUpdateRequest
    ) -> KnowledgeSnapshot:
        with self._transaction(workspace) as path:
            state = self._load(path)
            source = self._source(state, source_id)
            if req.title is not None:
                source["title"] = _title(req.title)
            if "collection_id" in req.model_fields_set:
                self._collection(state, req.collection_id)
                source["collectionId"] = req.collection_id
            if req.text is not None:
                if source_id in state["files"] or source["kind"] == "pdf":
                    raise ValueError(
                        "Edit the source file and reindex it. Imported file snapshots cannot be edited here."
                    )
                text, _ = _extract(req.text.encode(), "note.txt")
                if (
                    sum(len(value) for key, value in state["texts"].items() if key != source_id)
                    + len(text)
                    > MAX_BYTES
                ):
                    raise ValueError("The workspace knowledge text limit has been reached.")
                state["texts"][source_id] = text
                source.update(
                    contentHash=_hash(text),
                    characters=len(text),
                    revision=source["revision"] + 1,
                    approvedForMemory=False,
                )
            if req.approved_for_memory is not None:
                if source["kind"] != "note":
                    raise ValueError("Only reviewed notes can be approved for memory.")
                if req.text is not None and req.approved_for_memory:
                    raise ValueError(
                        "Save the edited note, then review it before approving memory."
                    )
                source["approvedForMemory"] = req.approved_for_memory
            source["updatedAt"] = _stamp()
            self._save(path, state, req.expected_revision)
            return self._snapshot(state, workspace)

    def delete_source(self, workspace: str, source_id: str, expected: int) -> KnowledgeSnapshot:
        with self._transaction(workspace) as path:
            state = self._load(path)
            self._source(state, source_id)
            state["sources"] = [row for row in state["sources"] if row["id"] != source_id]
            state["texts"].pop(source_id)
            state["files"].pop(source_id, None)
            self._save(path, state, expected)
            return self._snapshot(state, workspace)

    def reindex_source(self, workspace: str, source_id: str, expected: int) -> KnowledgeSnapshot:
        with self._transaction(workspace) as path:
            state = self._load(path)
            source = self._source(state, source_id)
            if source_id not in state["files"]:
                raise ValueError(
                    "Pasted and uploaded sources are already indexed. Edit their saved text to update them."
                )
            file, raw, file_state = self._read_file(workspace, source["origin"])
            text, kind = _extract(raw, file.name)
            if (
                sum(len(value) for key, value in state["texts"].items() if key != source_id)
                + len(text)
                > MAX_BYTES
            ):
                raise ValueError("The workspace knowledge text limit has been reached.")
            if source["contentHash"] != _hash(text):
                source["revision"] += 1
            source.update(
                contentHash=_hash(text),
                characters=len(text),
                kind=kind,
                status="indexed",
                reason=None,
                updatedAt=_stamp(),
            )
            state["texts"][source_id] = text
            state["files"][source_id] = file_state
            self._save(path, state, expected)
            return self._snapshot(state, workspace)

    def collection(
        self, workspace: str, title: str, expected: int, collection_id: str | None = None
    ) -> KnowledgeSnapshot:
        with self._transaction(workspace) as path:
            state = self._load(path)
            title = _title(title)
            if collection_id is None:
                state["collections"].append({"id": str(uuid.uuid4()), "title": title})
            else:
                self._collection(state, collection_id)
                for row in state["collections"]:
                    if row["id"] == collection_id:
                        row["title"] = title
            self._save(path, state, expected)
            return self._snapshot(state, workspace)

    def delete_collection(
        self, workspace: str, collection_id: str, expected: int
    ) -> KnowledgeSnapshot:
        with self._transaction(workspace) as path:
            state = self._load(path)
            self._collection(state, collection_id)
            state["collections"] = [
                row for row in state["collections"] if row["id"] != collection_id
            ]
            for row in state["sources"]:
                if row["collectionId"] == collection_id:
                    row["collectionId"] = None
            self._save(path, state, expected)
            return self._snapshot(state, workspace)

    @staticmethod
    def _retrievable(source: KnowledgeSource) -> bool:
        return source.status == "indexed" and (source.kind != "note" or source.approved_for_memory)

    def _matches(
        self, state: dict[str, Any], workspace: str, req: KnowledgeQueryRequest, terms: set[str]
    ) -> Iterator[KnowledgeCitation]:
        self._collection(state, req.collection_id)
        for source_id in req.source_ids:
            self._source(state, source_id)
        wanted = set(req.source_ids)
        for row in state["sources"]:
            if (wanted and row["id"] not in wanted) or (
                req.collection_id is not None and row.get("collectionId") != req.collection_id
            ):
                continue
            source = self._source_view(row, state["files"].get(row["id"]), workspace)
            if not self._retrievable(source):
                continue
            title = source.title.casefold()
            title_score = sum(term in title for term in terms) * 0.25
            for page, start, passage in _passages(state["texts"][source.id], source.kind):
                selected = _excerpt(passage, terms)
                if selected is None:
                    continue
                excerpt, preceding_lines = selected
                counts = Counter(re.findall(r"\w{2,}", excerpt.casefold()))
                overlap = terms.intersection(counts)
                if not overlap:
                    continue
                score = sum(min(counts[term], 5) for term in overlap) / len(terms) + title_score
                yield KnowledgeCitation(
                    source_id=source.id,
                    source_revision=source.revision,
                    source_title=source.title,
                    source_path=source.origin,
                    content_hash=source.content_hash,
                    page=page,
                    line_start=start + preceding_lines + 1,
                    line_end=start + preceding_lines + excerpt.count("\n") + 1,
                    excerpt=excerpt,
                    score=score,
                )

    def query(self, workspace: str, req: KnowledgeQueryRequest) -> list[KnowledgeCitation]:
        terms = set(re.findall(r"\w{2,}", req.query.casefold()))
        if not terms:
            return []
        reranker = self._reranker
        with self._transaction(workspace) as path:
            state = self._load(path)
            candidates = heapq.nsmallest(
                MAX_CANDIDATES if reranker is not None else req.limit,
                self._matches(state, workspace, req, terms),
                key=_citation_order,
            )
            revision = state["revision"]
        if reranker is None or not candidates:
            return candidates[: req.limit]

        scores = reranker.rank(req.query, candidates)
        with self._transaction(workspace) as path:
            state = self._load(path)
            source_ids = {citation.source_id for citation in candidates}
            sources = {
                row["id"]: self._source_view(row, state["files"].get(row["id"]), workspace)
                for row in state["sources"]
                if row["id"] in source_ids
            }
            if state["revision"] != revision or any(
                (source := sources.get(citation.source_id)) is None
                or not self._retrievable(source)
                or source.revision != citation.source_revision
                or source.content_hash != citation.content_hash
                for citation in candidates
            ):
                return heapq.nsmallest(
                    req.limit, self._matches(state, workspace, req, terms), key=_citation_order
                )
        if scores is None:
            return candidates[: req.limit]
        ranked = [
            candidate.model_copy(update={"search_mode": "hybrid", "score": score})
            for candidate, score in zip(candidates, scores, strict=True)
        ]
        return sorted(ranked, key=_citation_order)[: req.limit]
