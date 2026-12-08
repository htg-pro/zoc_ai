"""Create-only legacy diary migration. Feature: zoc-agent-chat-rebuild.

Original generations are read without modification. Only explicit session identities join runs;
historical tool/approval/patch records become inert text, never resumable runtime admissions.
"""

from __future__ import annotations

import hashlib
import io
import json
from collections import OrderedDict
from datetime import UTC, datetime
from pathlib import Path
from typing import Any
from uuid import NAMESPACE_URL, UUID, uuid5

from shared_schema.models import Session, SessionStatus

from zocai_gateway.legacy_diary_backup import (
    LegacyDiaryBackupError,
    SourceSnapshot,
    archive_source_snapshot,
    read_source_snapshot,
    verify_source_snapshot,
)
from zocai_gateway.run_history import CANCELLED_TAG
from zocai_gateway.transcripts import TranscriptStore

MAX_SOURCE_BYTES = 32 * 1024 * 1024
MAX_RECORD_BYTES = 1024 * 1024
MAX_RECORDS = 20_000
MAX_DISPLAY_CHARS = 65_536
_EPOCH = datetime(1970, 1, 1)


class LegacyDiaryMigrationError(ValueError):
    """A source cannot be copied safely; no new migration is attempted."""


def _encoded(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, ensure_ascii=False, allow_nan=False).encode("utf-8")


def _stamp(value: Any) -> datetime:
    if not isinstance(value, str):
        return _EPOCH
    try:
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed.astimezone(UTC).replace(tzinfo=None) if parsed.tzinfo else parsed
    except (ValueError, OverflowError):
        return _EPOCH


def _identity(root: str, kind: str, value: str) -> str:
    return str(uuid5(NAMESPACE_URL, _encoded(["zoc-legacy-diary-v1", root, kind, value]).decode()))


def _read(root: Path) -> tuple[list[dict[str, Any]], int, SourceSnapshot | None]:
    records: list[dict[str, Any]] = []
    skipped = 0
    source_records = 0
    try:
        snapshot = read_source_snapshot(root, MAX_SOURCE_BYTES)
        for source in snapshot.generations if snapshot is not None else ():
            for line in io.BytesIO(source.data):
                source_records += 1
                if source_records > MAX_RECORDS:
                    raise LegacyDiaryMigrationError("The legacy diary exceeds 20,000 records.")
                # Remove one physical terminator only; repeated CR bytes count toward the bound.
                record_bytes = len(line) - int(line.endswith(b"\n")) - int(line.endswith(b"\r\n"))
                if record_bytes > MAX_RECORD_BYTES:
                    raise LegacyDiaryMigrationError("A legacy diary record exceeds the 1 MB limit.")
                if not line.strip():
                    continue
                try:
                    value = json.loads(line)
                    _encoded(value)
                except (ValueError, UnicodeDecodeError, RecursionError):
                    skipped += 1
                    continue
                if (
                    not isinstance(value, dict)
                    or type(value.get("seq")) is not int
                    # The synthetic lifecycle needs one more safe JavaScript cursor.
                    or not 0 < value["seq"] < 2**53 - 1
                    or not isinstance(value.get("runId"), str)
                    or not 0 < len(value["runId"]) <= 256
                    or not isinstance(value.get("type"), str)
                    or not value["type"]
                    or not isinstance(value.get("payload"), dict)
                ):
                    skipped += 1
                    continue
                records.append(value)
        if snapshot is not None:
            verify_source_snapshot(root, snapshot)
    except (LegacyDiaryBackupError, OSError) as exc:
        raise LegacyDiaryMigrationError(str(exc)) from exc
    return records, skipped, snapshot


def _state(records: list[dict[str, Any]]) -> str:
    for record in records:
        payload = record["payload"]
        if record["type"] == "done" and type(payload.get("ok")) is bool:
            return "completed" if payload["ok"] else "failed"
        if record["type"] == "command" and payload.get("command") == "<stage:error_closed>":
            tag = payload.get("errorTag", payload.get("error_tag"))
            return "cancelled" if tag == CANCELLED_TAG else "failed"
    return "interrupted"


def _messages(root: str, runs: OrderedDict[str, list[dict[str, Any]]]) -> list[dict[str, Any]]:
    messages: list[dict[str, Any]] = []
    for source_id, records in runs.items():
        run_id = f"legacy-run:{_identity(root, 'run', source_id)}"
        assistant_id = f"legacy-assistant:{_identity(root, 'assistant', source_id)}"
        user_id = f"legacy-user:{_identity(root, 'user', source_id)}"
        prompt = next(
            (
                record["payload"].get("prompt", record["payload"].get("text"))
                for record in records
                if record["type"] in {"user", "user-message", "prompt", "request"}
                and isinstance(record["payload"].get("prompt", record["payload"].get("text")), str)
            ),
            None,
        )
        created = _stamp(records[0].get("ts")).isoformat() + "Z"
        if prompt is not None:
            messages.append(
                {
                    "id": user_id,
                    "role": "user",
                    "parts": [{"type": "text", "text": prompt}],
                    "metadata": {"runId": run_id},
                    "createdAt": created,
                }
            )
        parts: list[dict[str, Any]] = [{"type": "text", "text": "Imported legacy history.\n"}]
        if prompt is None:
            parts.append({"type": "text", "text": "The original user prompt was not recorded.\n"})
        displayed = sum(len(part["text"]) for part in parts)
        shortened = False
        for record in records:
            kind, payload = record["type"], record["payload"]
            if kind in {"user", "user-message", "prompt", "request"}:
                continue
            text = payload.get("text")
            if kind in {"intent", "summary", "thinking"} and isinstance(text, str):
                content = text + "\n"
            else:
                content = f"Historical {kind} (inactive):\n{_encoded(payload).decode()}\n"
            remaining = MAX_DISPLAY_CHARS - displayed
            if remaining <= 0:
                shortened = True
                break
            parts.append(
                {"type": "reasoning" if kind == "thinking" else "text", "text": content[:remaining]}
            )
            displayed += min(len(content), remaining)
            shortened = shortened or len(content) > remaining
        if shortened:
            parts.append(
                {
                    "type": "text",
                    "text": "\nHistorical display shortened; complete records remain in the migration copy.",
                }
            )
        parts.append(
            {
                "type": "data-zoc-run",
                "data": {
                    "type": "run-lifecycle",
                    "runId": run_id,
                    "messageId": assistant_id,
                    "seq": max(record["seq"] for record in records) + 1,
                    "ts": _stamp(records[-1].get("ts")).isoformat() + "Z",
                    "state": _state(records),
                },
            }
        )
        messages.append(
            {
                "id": assistant_id,
                "role": "assistant",
                "parts": parts,
                "metadata": {
                    "runId": run_id,
                    **({"userMessageId": user_id} if prompt is not None else {}),
                },
                "createdAt": created,
                "legacyDiary": {"schemaVersion": 1, "sourceRunId": source_id},
            }
        )
    return messages


def migrate_legacy_diary(
    root: Path | str, store: TranscriptStore, *, expected_workspace: Path | None = None
) -> dict[str, Any]:
    """Import stable historical sessions and report conflicts without overwriting either store."""
    workspace = Path(root).resolve(strict=True)
    if expected_workspace is not None and workspace != expected_workspace:
        raise LegacyDiaryMigrationError("The workspace directory changed before migration.")
    records, skipped, snapshot = _read(workspace)
    try:
        archive = archive_source_snapshot(workspace, snapshot) if snapshot is not None else None
    except (LegacyDiaryBackupError, OSError) as exc:
        raise LegacyDiaryMigrationError(str(exc)) from exc

    def before_publish() -> None:
        if snapshot is None:
            return
        try:
            verify_source_snapshot(workspace, snapshot, archive)
        except (LegacyDiaryBackupError, OSError) as exc:
            raise LegacyDiaryMigrationError(str(exc)) from exc

    runs: OrderedDict[str, list[dict[str, Any]]] = OrderedDict()
    seen: dict[tuple[str, int], bytes] = {}
    bindings: dict[str, set[str]] = {}
    conflicts: set[str] = set()
    for record in records:
        run_id = record["runId"]
        payload = record["payload"]
        key = (run_id, record["seq"])
        encoded = _encoded(record)
        if key in seen:
            if seen[key] != encoded:
                conflicts.add(run_id)
            continue
        seen[key] = encoded
        if (
            payload.get("runId", run_id) != run_id
            or payload.get("type", record["type"]) != record["type"]
        ):
            conflicts.add(run_id)
        identities = [
            record.get("sessionId"),
            record.get("session_id"),
            payload.get("sessionId"),
            payload.get("session_id"),
        ]
        for identity in identities:
            if identity is None:
                continue
            if not isinstance(identity, str) or not 0 < len(identity) <= 256:
                conflicts.add(run_id)
            else:
                bindings.setdefault(run_id, set()).add(identity)
        runs.setdefault(run_id, []).append(record)
    groups: OrderedDict[str, OrderedDict[str, list[dict[str, Any]]]] = OrderedDict()
    for run_id, events in runs.items():
        session_bindings = bindings.get(run_id, set())
        if len(session_bindings) > 1:
            conflicts.add(run_id)
        if run_id in conflicts:
            continue
        group = f"session:{next(iter(session_bindings))}" if session_bindings else f"run:{run_id}"
        groups.setdefault(group, OrderedDict())[run_id] = events
    outcomes: list[dict[str, str]] = []
    for group, grouped_runs in groups.items():
        flattened = [event for events in grouped_runs.values() for event in events]
        identifier = _identity(str(workspace), "session", group)
        title = next(
            (
                event["payload"]["text"].strip()
                for event in flattened
                if event["type"] == "intent"
                and isinstance(event["payload"].get("text"), str)
                and event["payload"]["text"].strip()
            ),
            "Imported legacy session",
        )[:200]
        provenance = {
            "schemaVersion": 1,
            "workspaceRoot": str(workspace),
            "sourceIdentity": group,
            "sourceDigest": hashlib.sha256(_encoded(flattened)).hexdigest(),
            "records": flattened,
            **({"sourceArchive": archive.receipt} if archive is not None else {}),
        }
        session = Session(
            id=UUID(identifier),
            title=title,
            status=SessionStatus.idle,
            workspace_root=str(workspace),
            created_at=min(_stamp(event.get("ts")) for event in flattened),
            updated_at=max(_stamp(event.get("ts")) for event in flattened),
        )
        outcome = store.import_legacy_diary_session(
            session,
            _messages(str(workspace), grouped_runs),
            provenance,
            before_publish=before_publish,
        )
        outcomes.append({"sessionId": identifier, "outcome": outcome})
    return {
        "schemaVersion": 1,
        "sessions": outcomes,
        "skippedRecords": skipped,
        "conflictingRuns": sorted(conflicts),
    }
