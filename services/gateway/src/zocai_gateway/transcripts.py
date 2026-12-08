"""Durable Session metadata and transcripts — zoc-agent-chat-rebuild R15.2, R15.6, R23.5.

The store the design assumed existed. `SessionRegistry` held sessions in a dict
and there was no transcript store at all, so `GET /v1/sessions/{id}/messages`
answered 404 and the Agent_Runtime's composition root documented the consequence
in its header: every Run was single-turn, because the port that loads prior turns
had nothing to load them from.

Two things live here, in one module because they share a directory layout and a
failure model:

1. **Session metadata** (`session.json`) — id, title, status, workspace root,
   provider, model, timestamps. Never the transcript: R2.4 keeps part data out of
   the metadata row, and R15.11's archive is a status write that must not rewrite
   a single message.
2. **The transcript** (`messages.json`) — the Chat_Surface's UI messages, stored
   verbatim.

## Why the transcript is opaque JSON

A stored message is an AI SDK `UIMessage`: native parts (`text`, `reasoning`, one
per tool call), the eight `data-zoc-*` parts, and the per-Run metadata
`ZocMessageMetadata`. That union is the SDK's and the Chat_Surface's, and it has
no Python mirror by design — R2.2 forbids one app importing another's source, and
mirroring it here would mean a second definition that drifts the first time the
SDK adds a part kind.

So this store validates the *envelope* it has to index by — a string `id`, one of
the four roles, a `parts` list — and preserves everything else byte-for-byte. It
is a store, not a schema. The wire union in `shared_schema.message_parts` remains
the contract for the *stream*; this is the contract for the *file*, and the two
are deliberately different things.

## Why one directory per Session

`<root>/<session_id>/{session.json,messages.json}`.

R23.5 requires that persisting a Session leaves every pre-existing record
byte-identical, and per-Session files make that true by construction rather than
by careful merging: writing session B cannot touch session A's bytes because it
never opens A's file. It also isolates corruption — one unreadable transcript
costs that Session rather than the list (R23.4) — and it makes delete a
`rmtree` rather than a rewrite of a shared document.

## Revisioned mutations

The authoritative `messages.json` now holds a versioned envelope. Clients mutate
individual messages, drafts, journal events and checkpoints using an expected
revision and idempotency key. This prevents a completed run's old snapshot from
erasing a later user turn. A process lock, an advisory file lock, a durable
versioned backup, and temp-then-rename protect the commit. Legacy list files are
readable and migrate only on a write; their original bytes are backed up first.
"""

from __future__ import annotations

import hashlib
import json
import logging
import math
import os
import shutil
import sys
import tempfile
import threading
from collections.abc import Callable, Iterable, Iterator, Mapping, Sequence
from contextlib import contextmanager
from datetime import UTC, datetime
from pathlib import Path
from typing import Any, Final, Literal, cast

from pydantic import ValidationError
from shared_schema.models import Session
from shared_schema.persistence_contracts import TranscriptSnapshot

logger = logging.getLogger(__name__)

#: The four roles a stored message may carry, matching `MessageRole`.
ROLES: Final[frozenset[str]] = frozenset({"user", "assistant", "system", "tool"})

SESSION_FILE: Final = "session.json"
MESSAGES_FILE: Final = "messages.json"
TRANSCRIPT_VERSION: Final = 1
BACKUP_LIMIT: Final = 10
RECEIPT_LIMIT: Final = 256


def default_transcript_root() -> Path:
    """``~/.zoc-studio/sessions``, beside the other Desktop_Core-owned state.

    A function rather than a module constant so a test can monkeypatch it, the
    same shape `workspace_binder.default_desktop_config_path` already uses. A
    constant would bake a developer's real home directory into every test run.
    """
    return Path.home() / ".zoc-studio" / "sessions"


class TranscriptRecordError(ValueError):
    """A message that cannot be stored, because its envelope is unusable."""


class TranscriptRevisionConflict(TranscriptRecordError):
    """A caller tried to mutate a revision it no longer owns."""

    def __init__(self, expected: int, actual: int) -> None:
        self.expected = expected
        self.actual = actual
        super().__init__(f"expected transcript revision {expected}, actual revision {actual}")


class TranscriptOperationConflict(TranscriptRecordError):
    """An idempotency key was reused for a different mutation."""


class TranscriptMessageConflict(TranscriptRecordError):
    """A stale assistant snapshot would regress progress or erase a receipt."""


class TranscriptCorruptionError(RuntimeError):
    """A corrupt store cannot be safely mutated without a readable backup."""


class TranscriptVersionError(TranscriptCorruptionError):
    """A newer format must never be downgraded through an older backup."""


def _stamp() -> str:
    return datetime.now(UTC).isoformat()


def _json_float(value: str) -> float:
    number = float(value)
    if not math.isfinite(number):
        raise ValueError("store JSON contains a non-finite number")
    return number


def _json_constant(value: str) -> Any:
    raise ValueError(f"store JSON contains an invalid constant: {value}")


def normalise_record(value: Any) -> dict[str, Any]:
    """Validate the envelope and stamp `createdAt`, preserving everything else.

    Raises `TranscriptRecordError` rather than coercing. A message with no id
    cannot be reconciled on restore and a message with an unknown role cannot be
    rendered, so accepting either would trade a 400 the caller can fix for a
    transcript that silently loses a turn.
    """
    if not isinstance(value, Mapping):
        raise TranscriptRecordError("a transcript message must be an object")
    record: dict[str, Any] = dict(value)

    identifier = record.get("id")
    if not isinstance(identifier, str) or identifier == "":
        raise TranscriptRecordError("a transcript message needs a non-empty string id")

    role = record.get("role")
    if not isinstance(role, str) or role not in ROLES:
        raise TranscriptRecordError(f"unknown message role: {role!r}")

    parts = record.get("parts")
    if parts is None:
        record["parts"] = []
    elif not isinstance(parts, list):
        raise TranscriptRecordError("a transcript message's parts must be a list")

    # Server-stamped only when absent: a restored record keeps the timestamp it
    # was first written with, or `messages.json` would re-date the whole
    # transcript on every replace and R15.3's last-activity figure would follow.
    if not isinstance(record.get("createdAt"), str):
        record["createdAt"] = _stamp()

    return record


def _readable_record(value: Any) -> dict[str, Any] | None:
    try:
        return normalise_record(value)
    except TranscriptRecordError as exc:
        # Skipped, not raised: one unreadable message must not cost the rest of
        # the transcript, and the transcript is what the user is looking at.
        logger.warning("skipping unreadable transcript message: %s", exc)
        return None


class TranscriptStore:
    """Session metadata plus transcripts, on disk, one directory per Session."""

    def __init__(self, root: Path | str | None = None) -> None:
        self._root = Path(root) if root is not None else default_transcript_root()
        # One lock for the store rather than one per Session: the operations are
        # short file rewrites, the gateway is a single process, and a per-Session
        # lock map is a leak waiting to happen for no measurable gain.
        self._lock = threading.RLock()

    @property
    def root(self) -> Path:
        return self._root

    # ── Layout ────────────────────────────────────────────────────────────

    def _dir(self, session_id: str) -> Path:
        if (
            not isinstance(session_id, str)
            or session_id == ""
            or "/" in session_id
            or "\\" in session_id
            or "\0" in session_id
            or session_id in {".", ".."}
        ):
            # A session id reaches this from a URL path parameter. It is a UUID in
            # practice, and anything that could climb out of the store's root is
            # refused rather than sanitised.
            raise TranscriptRecordError(f"unusable session id: {session_id!r}")
        directory = self._root / session_id
        if directory.is_symlink():
            raise TranscriptRecordError("a session directory must not be a symbolic link")
        return directory

    @contextmanager
    def _transaction(self) -> Iterator[None]:
        """Serialize mutations across store instances and gateway processes."""
        with self._lock:
            self._root.mkdir(parents=True, exist_ok=True)
            lock_path = self._root / ".store.lock"
            if lock_path.is_symlink():
                raise TranscriptRecordError("the store lock must not be a symbolic link")
            with lock_path.open("a+b") as handle:
                if sys.platform == "win32":
                    import msvcrt

                    handle.seek(0)
                    if handle.read(1) == b"":
                        handle.write(b"\0")
                        handle.flush()
                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_LOCK, 1)
                else:
                    import fcntl

                    fcntl.flock(handle.fileno(), fcntl.LOCK_EX)
                try:
                    yield
                finally:
                    if sys.platform == "win32":
                        handle.seek(0)
                        msvcrt.locking(handle.fileno(), msvcrt.LK_UNLCK, 1)
                    else:
                        fcntl.flock(handle.fileno(), fcntl.LOCK_UN)

    @staticmethod
    def _sync_directory(directory: Path) -> None:
        # Windows does not expose directory fsync through Python's os.open.
        if os.name == "nt":
            return
        descriptor = os.open(directory, os.O_RDONLY)
        try:
            os.fsync(descriptor)
        finally:
            os.close(descriptor)

    def _write_bytes(self, path: Path, payload: bytes) -> None:
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary: str | None = None
        try:
            with tempfile.NamedTemporaryFile(
                dir=path.parent, prefix=f".{path.name}.", delete=False
            ) as handle:
                temporary = handle.name
                handle.write(payload)
                handle.flush()
                os.fsync(handle.fileno())
            os.replace(temporary, path)
            temporary = None
            self._sync_directory(path.parent)
        finally:
            if temporary is not None:
                Path(temporary).unlink(missing_ok=True)

    def _write_json(self, path: Path, payload: Any) -> None:
        text = json.dumps(payload, indent=2, sort_keys=False, allow_nan=False)
        self._write_bytes(path, text.encode("utf-8"))

    @staticmethod
    def _read_json(path: Path) -> Any | None:
        try:
            with path.open("r", encoding="utf-8") as handle:
                return json.load(handle, parse_float=_json_float, parse_constant=_json_constant)
        except FileNotFoundError:
            return None
        except (OSError, ValueError, UnicodeError) as exc:
            logger.warning("unreadable store file %s: %s", path, exc)
            return None

    # ── Session metadata (R15.1–R15.4, R15.11) ────────────────────────────

    def load_sessions(self) -> list[Session]:
        """Every readable Session, newest activity first.

        An unreadable `session.json` is skipped with a log line rather than
        raising: a single corrupt directory would otherwise take the whole list
        with it, and the list is the surface a user needs in order to reach any
        of their other Sessions.
        """
        if not self._root.is_dir():
            return []
        sessions: list[Session] = []
        for entry in sorted(self._root.iterdir()):
            if entry.name.startswith(".") or not entry.is_dir():
                continue
            payload = self._read_json(entry / SESSION_FILE)
            if payload is None:
                continue
            try:
                sessions.append(Session.model_validate(payload))
            except Exception as exc:
                logger.warning("skipping unreadable session %s: %s", entry.name, exc)
        sessions.sort(key=lambda session: session.updated_at, reverse=True)
        return sessions

    def save_session(self, session: Session) -> None:
        """Persist metadata only. The transcript is never touched by this call."""
        with self._transaction():
            # `messages` is dropped on the way to disk: R2.4 keeps part data out of
            # the metadata row, and a Session carrying a copy of its own transcript
            # would make `messages.json` the second source of truth for it.
            payload = session.model_copy(update={"messages": []}).model_dump(
                mode="json", by_alias=True
            )
            self._write_json(self._dir(str(session.id)) / SESSION_FILE, payload)

    def import_legacy_diary_session(
        self,
        session: Session,
        messages: Sequence[Mapping[str, Any]],
        provenance: Mapping[str, Any],
        *,
        before_publish: Callable[[], None] | None = None,
    ) -> Literal["created", "already-imported", "source-changed", "identity-conflict"]:
        """Create a versioned historical copy, never replace an existing session.

        A store-level receipt survives deletion of the imported session, so automatic migration
        cannot resurrect a conversation the user deleted. The directory is published only after
        metadata, transcript and inert original records are durable; incomplete staging is hidden.
        """
        identifier = str(session.id)
        digest = provenance.get("sourceDigest")
        if (
            provenance.get("schemaVersion") != 1
            or not isinstance(digest, str)
            or len(digest) != 64
            or any(char not in "0123456789abcdef" for char in digest)
        ):
            raise TranscriptRecordError("invalid legacy diary migration provenance")
        records = [normalise_record(message) for message in messages]
        if len(records) > 5_000 or len({record["id"] for record in records}) != len(records):
            raise TranscriptRecordError("invalid legacy diary transcript identities or size")
        with self._transaction():
            directory = self._dir(identifier)
            ledger_path = self._root / ".legacy-diary-migrations.v1.json"
            if ledger_path.is_symlink() or (
                ledger_path.exists() and ledger_path.stat().st_size > 1_048_576
            ):
                raise TranscriptCorruptionError("legacy migration ledger is unavailable")
            ledger = self._read_json(ledger_path)
            if ledger is None:
                if ledger_path.exists():
                    raise TranscriptCorruptionError("legacy migration ledger is unreadable")
                ledger = {"schemaVersion": 1, "sessions": {}}
            if (
                not isinstance(ledger, dict)
                or ledger.get("schemaVersion") != 1
                or not isinstance(ledger.get("sessions"), dict)
            ):
                raise TranscriptVersionError("unsupported legacy migration ledger version")
            receipt = ledger["sessions"].get(identifier)
            if receipt is not None:
                if not isinstance(receipt, dict) or not isinstance(
                    receipt.get("sourceDigest"), str
                ):
                    raise TranscriptCorruptionError("legacy migration receipt is unreadable")
                return "already-imported" if receipt["sourceDigest"] == digest else "source-changed"
            if len(ledger["sessions"]) >= 4_096:
                raise TranscriptRecordError("legacy migration session limit reached")
            if directory.exists():
                marker_path = directory / "legacy-diary.v1.json"
                marker = None if marker_path.is_symlink() else self._read_json(marker_path)
                if not isinstance(marker, dict) or marker.get("schemaVersion") != 1:
                    return "identity-conflict"
                if marker.get("sourceDigest") != digest:
                    return "source-changed"
                # Recover a directory published before the receipt was committed.
                outcome = "already-imported"
            else:
                stage = Path(tempfile.mkdtemp(prefix=".legacy-diary-stage-", dir=self._root))
                try:
                    state = self._empty_state()
                    state.update(
                        revision=1,
                        messages=records,
                        updatedAt=session.updated_at.isoformat(),
                    )
                    self._write_json(stage / MESSAGES_FILE, state)
                    self._write_json(stage / "legacy-diary.v1.json", dict(provenance))
                    self._write_json(
                        stage / SESSION_FILE,
                        session.model_copy(update={"messages": []}).model_dump(
                            mode="json", by_alias=True
                        ),
                    )
                    if directory.exists():
                        return "identity-conflict"
                    if before_publish is not None:
                        before_publish()
                    stage.rename(directory)
                    self._sync_directory(self._root)
                finally:
                    if stage.exists():
                        shutil.rmtree(stage)
                outcome = "created"
            ledger["sessions"][identifier] = {"sourceDigest": digest}
            if before_publish is not None:
                before_publish()
            self._write_json(ledger_path, ledger)
            return cast(
                Literal["created", "already-imported", "source-changed", "identity-conflict"],
                outcome,
            )

    def update_session(self, session_id: str, changes: Mapping[str, Any]) -> Session | None:
        """Merge metadata under the durable lock instead of saving an old cached row."""
        with self._transaction():
            payload = self._read_json(self._dir(session_id) / SESSION_FILE)
            if payload is None:
                if (self._dir(session_id) / SESSION_FILE).exists():
                    raise TranscriptCorruptionError("session metadata is unreadable")
                return None
            session = Session.model_validate(payload)
            merged = {**session.model_dump(), **changes, "messages": []}
            updated = Session.model_validate(merged)
            self._write_json(
                self._dir(session_id) / SESSION_FILE, updated.model_dump(mode="json", by_alias=True)
            )
            return updated

    def export_session(self, session_id: str) -> dict[str, Any] | None:
        """One consistent, portable metadata and transcript snapshot."""
        with self._transaction():
            payload = self._read_json(self._dir(session_id) / SESSION_FILE)
            if payload is None:
                if (self._dir(session_id) / SESSION_FILE).exists():
                    raise TranscriptCorruptionError("session metadata is unreadable")
                return None
            session = Session.model_validate(payload)
            return {
                "exportVersion": 1,
                "session": session.model_copy(update={"messages": []}).model_dump(
                    mode="json", by_alias=True
                ),
                "transcript": self._public_state(self._load_state(session_id)),
            }

    def delete_session(self, session_id: str) -> bool:
        """Remove the Session and its transcript. `False` when it was not there."""
        with self._transaction():
            directory = self._dir(session_id)
            if not directory.is_dir():
                return False
            shutil.rmtree(directory)
            return not directory.exists()

    # ── Transcript (R15.6) ────────────────────────────────────────────────

    @staticmethod
    def _empty_state() -> dict[str, Any]:
        return {
            "schemaVersion": TRANSCRIPT_VERSION,
            "revision": 0,
            "messages": [],
            "draft": None,
            "runJournal": [],
            "checkpoints": [],
            "updatedAt": None,
            "_appliedOperations": [],
        }

    def _decode_state(self, payload: Any, *, strict: bool = False) -> dict[str, Any]:
        if isinstance(payload, list):
            state = self._empty_state()
            state["messages"] = payload
        elif (
            isinstance(payload, dict)
            and type(payload.get("schemaVersion")) is int
            and payload.get("schemaVersion") == TRANSCRIPT_VERSION
        ):
            state = {**self._empty_state(), **payload}
            revision = payload.get("revision")
            if type(revision) is not int or revision < 0:
                raise TranscriptCorruptionError("invalid transcript revision")
        elif (
            isinstance(payload, dict)
            and isinstance(payload.get("schemaVersion"), int)
            and payload["schemaVersion"] > TRANSCRIPT_VERSION
        ):
            raise TranscriptVersionError("transcript was written by a newer application version")
        else:
            raise TranscriptCorruptionError("unreadable or unsupported transcript format")
        for key in ("messages", "runJournal", "checkpoints", "_appliedOperations"):
            if not isinstance(state.get(key), list):
                raise TranscriptCorruptionError(f"invalid transcript {key}")
        for receipt in state["_appliedOperations"]:
            if (
                not isinstance(receipt, dict)
                or not isinstance(receipt.get("id"), str)
                or not isinstance(receipt.get("digest"), str)
            ):
                raise TranscriptCorruptionError("invalid operation receipt")
        for key in ("runJournal", "checkpoints"):
            for entry in state[key]:
                if not isinstance(entry, dict) or any(
                    not isinstance(entry.get(field), str) for field in ("id", "runId")
                ):
                    raise TranscriptCorruptionError(f"invalid transcript {key} entry")
        records = [_readable_record(item) for item in state["messages"]]
        if strict and any(record is None for record in records):
            raise TranscriptCorruptionError("transcript contains invalid messages")
        state["messages"] = [record for record in records if record is not None]
        if len({record["id"] for record in state["messages"]}) != len(state["messages"]):
            raise TranscriptCorruptionError("transcript contains duplicate message ids")
        try:
            TranscriptSnapshot.model_validate(
                {key: value for key, value in state.items() if not key.startswith("_")}
            )
        except ValidationError as exc:
            raise TranscriptCorruptionError("transcript contains invalid snapshot fields") from exc
        return state

    @staticmethod
    def _backup_revision(backup: Path) -> int:
        try:
            return int(backup.stem.rsplit(".r", 1)[-1])
        except ValueError:
            return -1

    def _load_state(self, session_id: str, *, strict: bool = False) -> dict[str, Any]:
        directory = self._dir(session_id)
        path = directory / MESSAGES_FILE
        if path.is_symlink():
            raise TranscriptRecordError("a transcript file must not be a symbolic link")
        backup_directory = directory / "backups"
        if (
            not path.exists()
            and not backup_directory.exists()
            and not backup_directory.is_symlink()
        ):
            return self._empty_state()
        try:
            # Readers and writers must choose the same complete revision. Otherwise
            # a partial read appears writable but every retry conflicts with recovery.
            return self._decode_state(self._read_json(path), strict=True)
        except TranscriptVersionError:
            raise
        except TranscriptCorruptionError:
            backups = (
                []
                if backup_directory.is_symlink()
                else sorted(
                    backup_directory.glob("messages.v*.r*.json"),
                    key=self._backup_revision,
                    reverse=True,
                )
            )
            backups = [
                backup
                for backup in backups
                if not backup.is_symlink() and self._backup_revision(backup) >= 0
            ]
            highest_backed_revision = max(
                (self._backup_revision(backup) for backup in backups), default=0
            )
            for backup in backups:
                try:
                    state = self._decode_state(self._read_json(backup), strict=True)
                    # Every commit backs up its predecessor. Recovery advances beyond
                    # both that predecessor and the lost primary to prevent revision ABA.
                    state["revision"] = highest_backed_revision + 2
                    state["recovery"] = {"backup": backup.name}
                    logger.warning("recovered transcript %s from %s", session_id, backup.name)
                    return state
                except TranscriptCorruptionError:
                    continue
            if strict:
                raise TranscriptCorruptionError(
                    "transcript is corrupt and no readable backup is available"
                ) from None
            # With no complete backup, retain readable messages for display only.
            # The error makes this a failed restore; strict mutations still refuse it.
            try:
                state = self._decode_state(self._read_json(path))
            except TranscriptCorruptionError:
                state = self._empty_state()
            state["recovery"] = {
                "error": "transcript is corrupt and no readable backup is available"
            }
            return state

    @staticmethod
    def _public_state(state: Mapping[str, Any]) -> dict[str, Any]:
        # JSON detaches nested opaque records from the internal mutation state.
        return cast(
            dict[str, Any],
            json.loads(
                json.dumps({key: value for key, value in state.items() if not key.startswith("_")})
            ),
        )

    def snapshot(self, session_id: str) -> dict[str, Any]:
        """Messages, draft and run recovery records at one consistent revision."""
        with self._transaction():
            return self._public_state(self._load_state(session_id))

    def _commit(self, session_id: str, state: dict[str, Any]) -> None:
        directory = self._dir(session_id)
        if (directory / "backups").is_symlink():
            raise TranscriptRecordError("the backup directory must not be a symbolic link")
        path = directory / MESSAGES_FILE
        if path.exists():
            prior = path.read_bytes()
            payload = self._read_json(path)
            version = payload.get("schemaVersion", 0) if isinstance(payload, dict) else 0
            revision = payload.get("revision", 0) if isinstance(payload, dict) else 0
            # A recovered corrupt primary is preserved separately, never overwriting
            # the last valid versioned backup with corrupt bytes.
            if state.get("recovery") is not None:
                name = f"corrupt-{datetime.now(UTC).strftime('%Y%m%d%H%M%S%f')}.json"
            else:
                name = f"messages.v{version}.r{revision:012}.json"
            self._write_bytes(directory / "backups" / name, prior)
        state.pop("recovery", None)
        state["revision"] += 1
        state["updatedAt"] = _stamp()
        self._write_json(path, state)
        backups = sorted(
            (directory / "backups").glob("messages.v*.r*.json"),
            key=self._backup_revision,
            reverse=True,
        )
        for backup in backups[BACKUP_LIMIT:]:
            try:
                backup.unlink(missing_ok=True)
            except OSError as exc:
                # Retention is maintenance after the durable commit. Failure here
                # must not report the user's already-published mutation as lost.
                logger.warning("could not prune transcript backup %s: %s", backup, exc)

    @staticmethod
    def _check_revision(state: Mapping[str, Any], expected_revision: int | None) -> None:
        if expected_revision is None:
            return
        if type(expected_revision) is not int or expected_revision < 0:
            raise TranscriptRecordError("expectedRevision must be a non-negative integer")
        if expected_revision != state["revision"]:
            raise TranscriptRevisionConflict(expected_revision, state["revision"])

    def apply_operations(
        self,
        session_id: str,
        *,
        expected_revision: int,
        operation_id: str,
        operations: Sequence[Mapping[str, Any]],
    ) -> dict[str, Any]:
        """Commit a message/draft/journal batch once, only against its expected revision."""
        if not isinstance(operation_id, str) or not operation_id.strip() or len(operation_id) > 200:
            raise TranscriptRecordError(
                "operationId must be a non-empty string of at most 200 characters"
            )
        if not operations or len(operations) > 100:
            raise TranscriptRecordError("a mutation needs between 1 and 100 operations")
        try:
            encoded = json.dumps(operations, sort_keys=True, separators=(",", ":"), allow_nan=False)
        except (TypeError, ValueError) as exc:
            raise TranscriptRecordError("operations must contain JSON values") from exc
        digest = hashlib.sha256(encoded.encode("utf-8")).hexdigest()
        with self._transaction():
            state = self._load_state(session_id, strict=True)
            for receipt in state["_appliedOperations"]:
                if receipt.get("id") == operation_id:
                    if receipt.get("digest") != digest:
                        raise TranscriptOperationConflict(
                            "operationId was already used for different operations"
                        )
                    return self._public_state(state)
            self._check_revision(state, expected_revision)
            for operation in operations:
                self._apply_operation(state, operation)
            if len(state["messages"]) > 5_000:
                raise TranscriptRecordError("a transcript cannot exceed 5000 messages")
            state["_appliedOperations"].append({"id": operation_id, "digest": digest})
            state["_appliedOperations"] = state["_appliedOperations"][-RECEIPT_LIMIT:]
            self._commit(session_id, state)
            return self._public_state(state)

    @staticmethod
    def _message_progress(record: Mapping[str, Any]) -> tuple[int | None, str | None]:
        metadata = record.get("metadata")
        sequence = metadata.get("lastSeq") if isinstance(metadata, Mapping) else None
        if sequence is not None and (type(sequence) is not int or sequence < 0):
            raise TranscriptRecordError("message metadata.lastSeq must be a non-negative integer")
        lifecycle: str | None = None
        lifecycle_sequence = -1
        for part in record.get("parts", []):
            if not isinstance(part, Mapping) or not isinstance(part.get("data"), Mapping):
                continue
            data = part["data"]
            part_sequence = data.get("seq")
            if type(part_sequence) is int and part_sequence >= 0:
                sequence = max(sequence or 0, part_sequence)
            if data.get("type") == "run-lifecycle" and isinstance(data.get("state"), str):
                rank = part_sequence if type(part_sequence) is int else 0
                if rank >= lifecycle_sequence:
                    lifecycle, lifecycle_sequence = data["state"], rank
        return sequence, lifecycle

    @staticmethod
    def _is_receipt(part: Any) -> bool:
        if not isinstance(part, Mapping):
            return False
        data = part.get("data")
        if isinstance(data, Mapping):
            return data.get("type") in {"tool-output", "tool-error"} or (
                data.get("type") == "permission-request" and data.get("decision") is not None
            )
        return (
            isinstance(part.get("type"), str)
            and (part["type"].startswith("tool-") or part["type"] == "dynamic-tool")
            and part.get("state") in {"output-available", "output-error", "output-denied"}
        )

    @classmethod
    def _guard_message_update(
        cls, existing: Mapping[str, Any], candidate: Mapping[str, Any], incoming: Mapping[str, Any]
    ) -> None:
        if existing["id"] != candidate["id"] or existing["role"] != candidate["role"]:
            raise TranscriptRecordError("message id and role cannot be changed")
        if existing["role"] != "assistant":
            return
        old_metadata, new_metadata = existing.get("metadata"), candidate.get("metadata")
        if (
            isinstance(old_metadata, Mapping)
            and old_metadata.get("runId") is not None
            and (
                not isinstance(new_metadata, Mapping)
                or new_metadata.get("runId") != old_metadata["runId"]
            )
        ):
            raise TranscriptMessageConflict("assistant message runId cannot be changed")
        old_sequence, old_lifecycle = cls._message_progress(existing)
        new_sequence, new_lifecycle = cls._message_progress(candidate)
        incoming_sequence, _ = cls._message_progress(incoming)
        incoming_metadata = incoming.get("metadata")
        explicit_cursor = (
            incoming_metadata.get("lastSeq") if isinstance(incoming_metadata, Mapping) else None
        )
        if old_sequence is not None and (
            new_sequence is None
            or new_sequence < old_sequence
            or (
                "parts" in incoming
                and (incoming_sequence is None or incoming_sequence < old_sequence)
            )
            or (explicit_cursor is not None and explicit_cursor < old_sequence)
        ):
            raise TranscriptMessageConflict("assistant snapshot is older than the stored sequence")
        if (
            old_sequence is not None
            and new_sequence == old_sequence
            and "parts" in incoming
            and candidate.get("parts") != existing.get("parts")
        ):
            raise TranscriptMessageConflict(
                "conflicting assistant content at the same stored sequence"
            )
        if (
            old_lifecycle in {"completed", "failed", "cancelled", "interrupted"}
            and new_lifecycle != old_lifecycle
        ):
            raise TranscriptMessageConflict(
                "a terminal assistant lifecycle cannot be removed or regressed"
            )
        for part in existing.get("parts", []):
            if cls._is_receipt(part) and part not in candidate.get("parts", []):
                raise TranscriptMessageConflict(
                    "a stored tool or approval receipt cannot be removed or changed"
                )

    @staticmethod
    def _apply_operation(state: dict[str, Any], operation: Mapping[str, Any]) -> None:
        kind = operation.get("type")
        if kind == "append-message":
            record = normalise_record(operation.get("message"))
            existing = next(
                (item for item in state["messages"] if item["id"] == record["id"]), None
            )
            if existing is None:
                state["messages"].append(record)
            else:
                # Server stamps do not make an otherwise identical retry a conflict.
                candidate = {**record, "createdAt": existing["createdAt"]}
                if existing != candidate:
                    raise TranscriptRecordError("message id already exists; use update-message")
        elif kind == "update-message":
            identifier = operation.get("messageId")
            patch = operation.get("patch")
            if not isinstance(identifier, str) or not isinstance(patch, Mapping):
                raise TranscriptRecordError("update-message needs messageId and an object patch")
            for index, existing in enumerate(state["messages"]):
                if existing["id"] != identifier:
                    continue
                if any(
                    key in patch and patch[key] != existing.get(key)
                    for key in ("id", "role", "createdAt")
                ):
                    raise TranscriptRecordError("message id, role and createdAt cannot be changed")
                candidate = normalise_record({**existing, **patch})
                if isinstance(existing.get("metadata"), Mapping) and isinstance(
                    patch.get("metadata"), Mapping
                ):
                    candidate["metadata"] = {**existing["metadata"], **patch["metadata"]}
                TranscriptStore._guard_message_update(existing, candidate, patch)
                state["messages"][index] = candidate
                break
            else:
                raise TranscriptRecordError("message to update does not exist")
        elif kind == "set-draft":
            draft = operation.get("draft")
            if draft is not None and (
                not isinstance(draft, Mapping)
                or not isinstance(draft.get("text"), str)
                or not isinstance(draft.get("attachments", []), list)
            ):
                raise TranscriptRecordError("a draft needs text and an attachments list")
            state["draft"] = None if draft is None else {"attachments": [], **draft}
        elif kind in {"append-run-event", "set-checkpoint"}:
            field = "event" if kind == "append-run-event" else "checkpoint"
            value = operation.get(field)
            if not isinstance(value, Mapping) or any(
                not isinstance(value.get(key), str) or not value[key].strip()
                for key in ("id", "runId")
            ):
                raise TranscriptRecordError(f"{field} needs non-empty id and runId")
            if field == "event" and (
                not isinstance(value.get("type"), str) or not value["type"].strip()
            ):
                raise TranscriptRecordError("a run event needs a type")
            target = state["runJournal" if field == "event" else "checkpoints"]
            for index, existing in enumerate(target):
                if existing["id"] != value["id"]:
                    continue
                if existing["runId"] != value["runId"] or (field == "event" and existing != value):
                    raise TranscriptRecordError(f"conflicting {field} id")
                target[index] = dict(value)
                break
            else:
                target.append(dict(value))
        else:
            raise TranscriptRecordError(f"unknown transcript operation: {kind!r}")

    def list_messages(self, session_id: str) -> list[dict[str, Any]]:
        """The stored transcript, in stored order, unreadable records skipped."""
        return cast(list[dict[str, Any]], self.snapshot(session_id)["messages"])

    def replace_messages(
        self,
        session_id: str,
        messages: Sequence[Mapping[str, Any]],
        *,
        expected_revision: int | None = None,
    ) -> list[dict[str, Any]]:
        """Compatibility helper; clients use revisioned operations or explicit CAS."""
        return cast(
            list[dict[str, Any]],
            self.replace_messages_at_revision(
                session_id, messages, expected_revision=expected_revision
            )["messages"],
        )

    def replace_messages_at_revision(
        self,
        session_id: str,
        messages: Sequence[Mapping[str, Any]],
        *,
        expected_revision: int | None,
    ) -> dict[str, Any]:
        records = [normalise_record(message) for message in messages]
        if len({record["id"] for record in records}) != len(records):
            raise TranscriptRecordError("a transcript cannot contain duplicate message ids")
        with self._transaction():
            state = self._load_state(session_id, strict=True)
            self._check_revision(state, expected_revision)
            previous = {record["id"]: record for record in state["messages"]}
            for record in records:
                if record["id"] in previous:
                    self._guard_message_update(previous[record["id"]], record, record)
            if any(
                self._is_receipt(part)
                for record in state["messages"]
                if record["id"] not in {item["id"] for item in records}
                for part in record.get("parts", [])
            ):
                raise TranscriptMessageConflict(
                    "a transcript replacement cannot erase stored receipts"
                )
            state["messages"] = records
            self._commit(session_id, state)
            return self._public_state(state)

    def append_message(self, session_id: str, message: Mapping[str, Any]) -> dict[str, Any]:
        """Add one message, replacing any earlier record with the same id.

        Replace-by-id rather than blind append: the renderer writes the user turn
        on submit and the runtime rewrites the same turn on finish, and two rows
        for one message would render the user's prompt twice.
        """
        record = normalise_record(message)
        with self._transaction():
            state = self._load_state(session_id, strict=True)
            for index, existing in enumerate(state["messages"]):
                if existing["id"] == record["id"]:
                    record["createdAt"] = existing["createdAt"]
                    self._guard_message_update(existing, record, record)
                    state["messages"][index] = record
                    break
            else:
                state["messages"].append(record)
            self._commit(session_id, state)
        return record

    def append_message_at_revision(
        self, session_id: str, message: Mapping[str, Any], *, expected_revision: int
    ) -> dict[str, Any]:
        """Legacy append adapter using the same revision gate as modern mutations."""
        record = normalise_record(message)
        with self._transaction():
            state = self._load_state(session_id, strict=True)
            self._check_revision(state, expected_revision)
            for index, existing in enumerate(state["messages"]):
                if existing["id"] == record["id"]:
                    if existing["role"] != record["role"]:
                        raise TranscriptRecordError("message role cannot be changed")
                    record["createdAt"] = existing["createdAt"]
                    self._guard_message_update(existing, record, record)
                    state["messages"][index] = record
                    break
            else:
                state["messages"].append(record)
            self._commit(session_id, state)
            return self._public_state(state)

    # ── Search (R15.5) ────────────────────────────────────────────────────

    def message_text(self, session_id: str) -> list[str]:
        """The text a Session search matches against, oldest first.

        Text and reasoning parts only. A search over serialised tool payloads
        would match on JSON keys and paths the user never wrote, which is how a
        recall tool turns into a corpus grep with no explicable results.
        """
        texts: list[str] = []
        for record in self.list_messages(session_id):
            for part in record.get("parts", []):
                if not isinstance(part, Mapping):
                    continue
                if part.get("type") in {"text", "reasoning"}:
                    value = part.get("text")
                    if isinstance(value, str) and value != "":
                        texts.append(value)
        return texts

    def session_ids(self) -> Iterable[str]:
        if not self._root.is_dir():
            return ()
        return tuple(entry.name for entry in sorted(self._root.iterdir()) if entry.is_dir())
