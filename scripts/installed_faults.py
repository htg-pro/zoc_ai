"""Observed installed-app fault contracts; synthetic inputs never qualify a release."""

from __future__ import annotations

import ctypes
import errno
import hashlib
import json
import os
import re
import stat
from collections.abc import Iterator
from contextlib import contextmanager, suppress
from pathlib import Path
from typing import Any

STALE_PATH = "stale.txt"
STALE_BASE = "stale baseline value\n"
STALE_EXTERNAL = "external editor value\n"
STALE_PROPOSED = "agent replacement value\n"
RECOVERABLE_DRAFT = "qualification recoverable draft"
LATEST_DRAFT = "qualification latest draft"
RETAINED_DRAFT = "qualification retained local draft"
STORAGE_FULL_CASE = "transcript-storage-full"
STORAGE_RETRY_DRAFT = "qualification draft retained through storage exhaustion"
STORAGE_VOLUME_BYTES = 16 * 1024 * 1024
STORAGE_BACKUP_RETENTION = 10  # TranscriptStore.BACKUP_LIMIT
CORRUPT_TRANSCRIPT = b"\xffqualification damaged transcript\n"
TRANSCRIPT_LIMIT = 8 * 1024 * 1024
BACKUP_NAME = re.compile(r"messages\.v1\.r([0-9]{1,20})\.json\Z")


def json_digest(value: Any) -> str:
    return hashlib.sha256(
        json.dumps(value, sort_keys=True, separators=(",", ":"), allow_nan=False).encode()
    ).hexdigest()


def transcript_summary(value: Any) -> dict[str, Any]:
    """Bounded identities and digests, without publishing private transcript contents."""
    if (
        not isinstance(value, dict)
        or type(value.get("schemaVersion")) is not int
        or value["schemaVersion"] != 1
        or type(value.get("revision")) is not int
        or value["revision"] < 0
        or not isinstance(value.get("messages"), list)
        or not 1 <= len(value["messages"]) <= 5000
    ):
        raise ValueError("Fault fixture needs a versioned, UI-created conversation")
    messages = value["messages"]
    identifiers, runs, parts, tools, inference = [], [], 0, 0, 0
    for message in messages:
        if (
            not isinstance(message, dict)
            or not isinstance(message.get("id"), str)
            or not 1 <= len(message["id"]) <= 500
            or message.get("role") not in {"user", "assistant", "system", "tool"}
            or not isinstance(message.get("parts"), list)
        ):
            raise ValueError("Invalid actual transcript message envelope")
        identifiers.append(message["id"])
        parts += len(message["parts"])
        metadata = message.get("metadata")
        if message["role"] == "assistant":
            if (
                not isinstance(metadata, dict)
                or not isinstance(metadata.get("runId"), str)
                or not 1 <= len(metadata["runId"]) <= 500
                or not isinstance(metadata.get("provider"), str)
                or not 1 <= len(metadata["provider"]) <= 500
                or not isinstance(metadata.get("model"), str)
                or not 1 <= len(metadata["model"]) <= 500
                or not isinstance(metadata.get("inferenceReceipts"), list)
            ):
                raise ValueError("Actual assistant run and inference receipt identities are absent")
            runs.append(metadata["runId"])
            for receipt in metadata["inferenceReceipts"]:
                if (
                    not isinstance(receipt, dict)
                    or receipt.get("source") != "runtime-provider-usage"
                    or receipt.get("status") != "completed"
                    or not isinstance(receipt.get("requestId"), str)
                    or not 1 <= len(receipt["requestId"]) <= 500
                    or receipt.get("modelId") != metadata.get("model")
                    or receipt.get("providerId") != metadata.get("provider")
                ):
                    raise ValueError(
                        "Actual completed inference receipt does not match its saved message"
                    )
            if len({receipt["requestId"] for receipt in metadata["inferenceReceipts"]}) != len(
                metadata["inferenceReceipts"]
            ):
                raise ValueError("Actual saved run contains duplicate inference request identities")
            inference += len(metadata["inferenceReceipts"])
        for part in message["parts"]:
            if not isinstance(part, dict) or not isinstance(part.get("type"), str):
                raise ValueError("Invalid actual structured transcript part")
            data = part.get("data")
            if (
                (part["type"].startswith("tool-") or part["type"] == "dynamic-tool")
                and part.get("state") in {"output-available", "output-error", "output-denied"}
            ) or (isinstance(data, dict) and data.get("type") in {"tool-output", "tool-error"}):
                tools += 1
    draft = value.get("draft")
    if not isinstance(draft, dict) or not isinstance(draft.get("text"), str):
        raise ValueError("Actual saved fixture draft is absent")
    if len(set(identifiers)) != len(identifiers) or len(set(runs)) != len(runs):
        raise ValueError("Actual transcript contains duplicate message or run identities")
    if not runs or not inference or not tools:
        raise ValueError("Fault fixture lacks real run, inference and tool receipts")
    durable: dict[str, int | str] = {}
    for field in ("runJournal", "checkpoints"):
        entries = value.get(field)
        if (
            not isinstance(entries, list)
            or not (1 if field == "runJournal" else 0) <= len(entries) <= 50000
            or any(
                not isinstance(entry, dict)
                or not isinstance(entry.get("id"), str)
                or not isinstance(entry.get("runId"), str)
                or entry["runId"] not in runs
                for entry in entries
            )
        ):
            raise ValueError("Actual durable run journal or checkpoints are absent")
        durable[field + "Count"] = len(entries)
        durable[field + "Sha256"] = json_digest(entries)
    return {
        "revision": value["revision"],
        "messageIds": identifiers,
        "runIds": runs,
        "messagesSha256": json_digest(messages),
        "draftSha256": hashlib.sha256(draft["text"].encode()).hexdigest(),
        "draftRecordSha256": json_digest(draft),
        "partCount": parts,
        "toolReceiptCount": tools,
        "inferenceReceiptCount": inference,
        **durable,
    }


@contextmanager
def _session_directory(home: Path, session_id: str) -> Iterator[int]:
    if (
        not home.is_absolute()
        or ".." in home.parts
        or not isinstance(session_id, str)
        or re.fullmatch(r"[A-Za-z0-9_-]{1,100}", session_id) is None
    ):
        raise ValueError("Fault fixture requires a private absolute home and flat session identity")
    descriptors = [os.open(home, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)]
    try:
        for component in (".zoc-studio", "sessions", session_id):
            descriptors.append(
                os.open(
                    component,
                    os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW,
                    dir_fd=descriptors[-1],
                )
            )
        yield descriptors[-1]
    finally:
        for descriptor in reversed(descriptors):
            os.close(descriptor)


def _read_bounded(directory: int, name: str) -> bytes:
    descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=directory)
    with os.fdopen(descriptor, "rb") as stream:
        metadata = os.fstat(stream.fileno())
        if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > TRANSCRIPT_LIMIT:
            raise ValueError("Transcript fixture exceeds regular file bounds")
        content = stream.read(TRANSCRIPT_LIMIT + 1)
    if len(content) > TRANSCRIPT_LIMIT:
        raise ValueError("Transcript fixture grew beyond its byte budget")
    return content


def _decode_transcript(content: bytes) -> Any:
    def reject_constant(_: str) -> Any:
        raise ValueError("Non-finite transcript JSON")

    return json.loads(content.decode("utf-8"), parse_constant=reject_constant)


def saved_transcript(home: Path, session_id: str) -> dict[str, Any]:
    with _session_directory(home, session_id) as directory:
        return transcript_summary(_decode_transcript(_read_bounded(directory, "messages.json")))


def primary_digest(home: Path, session_id: str) -> str:
    with _session_directory(home, session_id) as directory:
        return hashlib.sha256(_read_bounded(directory, "messages.json")).hexdigest()


def _session_records(directory: int) -> dict[str, bytes]:
    records = {}
    total = 0
    for name in ("session.json", "messages.json"):
        records[name] = _read_bounded(directory, name)
        total += len(records[name])
    backups = os.open("backups", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory)
    try:
        names = os.listdir(backups)
        if not 1 <= len(names) <= 20 or any(not BACKUP_NAME.fullmatch(name) for name in names):
            raise ValueError("Unexpected storage fixture backup inventory")
        for name in sorted(names):
            raw = _read_bounded(backups, name)
            total += len(raw)
            if total > STORAGE_VOLUME_BYTES // 2:
                raise ValueError("Saved fixture transcript exceeds half its private volume")
            records[f"backups/{name}"] = raw
    finally:
        os.close(backups)
    return records


def transcript_disk_state(home: Path, session_id: str) -> dict[str, Any]:
    with _session_directory(home, session_id) as directory:
        records = _session_records(directory)
    return {
        "files": {name: hashlib.sha256(raw).hexdigest() for name, raw in records.items()},
        "transcript": transcript_summary(_decode_transcript(records["messages.json"])),
    }


def mount_fixture_session(home: Path, session_id: str, parent_namespace: int) -> dict[str, int]:
    """Copy one stopped fixture session onto tmpfs. The worker namespace owns the mount."""
    namespace = os.stat("/proc/self/ns/mnt").st_ino
    if type(parent_namespace) is not int or parent_namespace <= 0 or namespace == parent_namespace:
        raise ValueError("Storage qualification requires a private worker mount namespace")
    if home.resolve(strict=True) != home:
        raise ValueError("Storage fixture home must be a canonical path")
    with _session_directory(home, session_id) as original:
        records = _session_records(original)
        metadata = _decode_transcript(records["session.json"])
        if not isinstance(metadata, dict) or metadata.get("id") != session_id:
            raise ValueError("Storage fixture session identity changed")
        original_device = os.fstat(original).st_dev
        # The mountpoint is the held fixture directory, even if its pathname changes.
        target = os.fsencode(f"/proc/self/fd/{original}")
        libc = ctypes.CDLL(None, use_errno=True)
        flags = ctypes.c_ulong(2 | 4 | 8)  # MS_NOSUID | MS_NODEV | MS_NOEXEC
        options = f"size={STORAGE_VOLUME_BYTES},mode=0700".encode()
        if libc.mount(b"tmpfs", target, b"tmpfs", flags, options) != 0:
            raise OSError(ctypes.get_errno(), "Could not mount the private transcript volume")
        with _session_directory(home, session_id) as mounted:
            device = os.fstat(mounted).st_dev
            volume = os.fstatvfs(mounted)
            if (
                device == original_device
                or volume.f_blocks * volume.f_frsize != STORAGE_VOLUME_BYTES
            ):
                raise ValueError("Mounted transcript volume does not have its own bounded storage")
            os.mkdir("backups", mode=0o700, dir_fd=mounted)
            for name, contents in records.items():
                fd = os.open(
                    name,
                    os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                    0o600,
                    dir_fd=mounted,
                )
                with os.fdopen(fd, "wb") as stream:
                    stream.write(contents)
                    stream.flush()
                    os.fsync(stream.fileno())
        return {
            "parentNamespace": parent_namespace,
            "workerNamespace": namespace,
            "volumeDevice": device,
            "originalDevice": original_device,
            "volumeBytes": STORAGE_VOLUME_BYTES,
        }


@contextmanager
def fill_fixture_session(
    home: Path, session_id: str, volume_device: int
) -> Iterator[dict[str, int]]:
    """Exhaust only the verified fixture tmpfs and prove a real ENOSPC write."""
    with _session_directory(home, session_id) as directory:
        volume = os.fstatvfs(directory)
        available = volume.f_bavail * volume.f_frsize
        if (
            os.fstat(directory).st_dev != volume_device
            or volume.f_blocks * volume.f_frsize != STORAGE_VOLUME_BYTES
            or not 0 < available <= STORAGE_VOLUME_BYTES
        ):
            raise ValueError("Refusing to fill an unidentified fixture volume")
        filler = ".qualification-storage-fill"
        fd = os.open(
            filler, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600, dir_fd=directory
        )
        try:
            os.posix_fallocate(fd, 0, available)
            remaining = os.fstatvfs(directory)
            try:
                os.pwrite(fd, b"x", available)
            except OSError as error:
                if error.errno != errno.ENOSPC or remaining.f_bavail != 0:
                    raise
            else:
                raise ValueError("Private transcript volume did not return ENOSPC")
            yield {"availableBefore": available, "availableDuring": 0, "errno": errno.ENOSPC}
        finally:
            os.close(fd)
            os.unlink(filler, dir_fd=directory)


def validate_storage_full(value: Any) -> int:
    if not isinstance(value, dict):
        raise ValueError("Missing installed transcript storage evidence")
    try:
        mount, probe = value["mount"], value["probe"]
        before, failed, retried, restored = (
            value[key] for key in ("before", "failed", "retried", "restored")
        )
        session = value["sessionId"]
        first, saved = (_validate_summary(item["transcript"]) for item in (before, retried))
        alert, ui = value["failedUi"], value["restoredUi"]
        wanted = snapshot(STORAGE_RETRY_DRAFT)["sha256"]
        if (
            not isinstance(session, str)
            or re.fullmatch(r"[A-Za-z0-9_-]{1,100}", session) is None
            or not all(
                type(mount[key]) is int and mount[key] > 0
                for key in ("parentNamespace", "workerNamespace", "originalDevice", "volumeDevice")
            )
            or mount["parentNamespace"] == mount["workerNamespace"]
            or mount["originalDevice"] == mount["volumeDevice"]
            or type(mount["volumeBytes"]) is not int
            or mount["volumeBytes"] != STORAGE_VOLUME_BYTES
            or type(probe["availableBefore"]) is not int
            or not 0 < probe["availableBefore"] <= STORAGE_VOLUME_BYTES
            or type(probe["availableDuring"]) is not int
            or probe["availableDuring"] != 0
            or type(probe["errno"]) is not int
            or probe["errno"] != errno.ENOSPC
        ):
            raise ValueError("Storage fixture lacks a bounded private volume and kernel ENOSPC")
        if (
            first["draftSha256"] != snapshot(LATEST_DRAFT)["sha256"]
            or failed != before
            or alert["sessionId"] != session
            or alert["draftSha256"] != wanted
            or alert["retryAvailable"] is not True
            or not all(
                message in alert["alert"]
                for message in (
                    "Draft save failed",
                    "Transcript storage could not complete",
                    "retained for retry",
                )
            )
        ):
            raise ValueError("The full volume changed saved content or hid the draft save error")

        before_files, after_files = before["files"], retried["files"]
        for files in (before_files, after_files):
            if not 3 <= len(files) <= STORAGE_BACKUP_RETENTION + 2 or any(
                (
                    name not in {"messages.json", "session.json"}
                    and (not name.startswith("backups/") or not BACKUP_NAME.fullmatch(name[8:]))
                )
                or not re.fullmatch(r"[0-9a-f]{64}", digest)
                for name, digest in files.items()
            ):
                raise ValueError("Invalid transcript and backup file evidence")
        predecessor = f"backups/messages.v1.r{first['revision']:012}.json"
        backups = {
            name: digest for name, digest in before_files.items() if name.startswith("backups/")
        }
        backups[predecessor] = before_files["messages.json"]
        if len(backups) > STORAGE_BACKUP_RETENTION:
            oldest = min(
                backups,
                key=lambda name: int(
                    name.removeprefix("backups/messages.v1.r").removesuffix(".json")
                ),
            )
            del backups[oldest]
        if (
            type(value["explicitRetryCount"]) is not int
            or value["explicitRetryCount"] != 1
            or saved["revision"] != first["revision"] + 1
            or saved["draftSha256"] != wanted
            or ui["sessionId"] != session
            or ui["draftSha256"] != wanted
            or ui["retryAvailable"] is not False
            or ui["alert"] != ""
            or retried != restored
            or after_files["messages.json"] == before_files["messages.json"]
            or after_files["session.json"] != before_files["session.json"]
            or {name: digest for name, digest in after_files.items() if name.startswith("backups/")}
            != backups
            or any(
                first[key] != saved[key]
                for key in first
                if key not in ("revision", "draftSha256", "draftRecordSha256")
            )
        ):
            raise ValueError(
                "Explicit retry and desktop restart did not preserve the earlier run and new draft"
            )
    except (AttributeError, KeyError, TypeError) as error:
        raise ValueError("Malformed installed transcript storage evidence") from error
    return int(mount["parentNamespace"])


def damage_transcript(home: Path, session_id: str, *, recoverable: bool) -> dict[str, Any]:
    """After desktop teardown, damage only an identified disposable UI-created store.

    Preserve the raw primary and, for the no-backup case, the whole backup directory
    inside private runner state. Neither original is emitted as report evidence.
    """
    with _session_directory(home, session_id) as directory:
        session = _decode_transcript(_read_bounded(directory, "session.json"))
        if not isinstance(session, dict) or session.get("id") != session_id:
            raise ValueError("Fault fixture session metadata differs from mounted identity")
        original = _read_bounded(directory, "messages.json")
        before = transcript_summary(_decode_transcript(original))
        if before["draftSha256"] != snapshot(LATEST_DRAFT)["sha256"]:
            raise ValueError("Latest UI-saved fixture draft is absent")
        backup_directory = os.open(
            "backups", os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory
        )
        try:
            names = os.listdir(backup_directory)
            if (
                not names
                or len(names) > 20
                or any(BACKUP_NAME.fullmatch(name) is None for name in names)
            ):
                raise ValueError("Unexpected disposable transcript backup census")
            names.sort(key=lambda name: int(name.rsplit(".r", 1)[1][:-5]), reverse=True)
            backups = []
            for name in names:
                raw = _read_bounded(backup_directory, name)
                state = _decode_transcript(raw)
                # Earlier first-turn backups may contain no messages; the selected
                # predecessor must carry all real structured messages and receipts.
                if (
                    not isinstance(state, dict)
                    or state.get("revision") != int(name.rsplit(".r", 1)[1][:-5])
                    or type(state.get("schemaVersion")) is not int
                    or state["schemaVersion"] != 1
                ):
                    raise ValueError("Fixture backup filename and revision differ")
                backups.append((name, raw, state))
            selected = None
            if recoverable:
                name, raw, state = backups[0]
                selected = {
                    "name": name,
                    "sha256": hashlib.sha256(raw).hexdigest(),
                    **transcript_summary(state),
                }
                if (
                    selected["messagesSha256"] != before["messagesSha256"]
                    or selected["draftSha256"] != snapshot(RECOVERABLE_DRAFT)["sha256"]
                    or selected["revision"] >= before["revision"]
                ):
                    raise ValueError(
                        "Readable predecessor does not contain the known UI-saved draft and turns"
                    )
            private = "qualification-original-messages.json"
            descriptor = os.open(
                private,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o600,
                dir_fd=directory,
            )
            with os.fdopen(descriptor, "wb") as stream:
                stream.write(original)
                stream.flush()
                os.fsync(stream.fileno())
            os.fsync(directory)
            temporary = ".qualification-corrupt-messages"
            descriptor = os.open(
                temporary,
                os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW,
                0o600,
                dir_fd=directory,
            )
            moved = False
            try:
                with os.fdopen(descriptor, "wb") as stream:
                    stream.write(CORRUPT_TRANSCRIPT)
                    stream.flush()
                    os.fsync(stream.fileno())
                if _read_bounded(directory, "messages.json") != original:
                    raise ValueError("Transcript changed after installed desktop teardown")
                if not recoverable:
                    # Rename the pinned directory rather than unlinking backups.
                    prior = os.fstat(backup_directory)
                    current = os.stat("backups", dir_fd=directory, follow_symlinks=False)
                    if (prior.st_dev, prior.st_ino) != (current.st_dev, current.st_ino):
                        raise ValueError(
                            "Transcript backup directory changed during fault preparation"
                        )
                    try:
                        os.stat(
                            "qualification-original-backups",
                            dir_fd=directory,
                            follow_symlinks=False,
                        )
                    except FileNotFoundError:
                        pass
                    else:
                        raise ValueError("Private original backup directory already exists")
                    os.rename(
                        "backups",
                        "qualification-original-backups",
                        src_dir_fd=directory,
                        dst_dir_fd=directory,
                    )
                    moved = True
                try:
                    os.replace(
                        temporary, "messages.json", src_dir_fd=directory, dst_dir_fd=directory
                    )
                except BaseException:
                    if moved:
                        os.rename(
                            "qualification-original-backups",
                            "backups",
                            src_dir_fd=directory,
                            dst_dir_fd=directory,
                        )
                    raise
                os.fsync(directory)
            finally:
                with suppress(FileNotFoundError):
                    os.unlink(temporary, dir_fd=directory)
            return {
                "sessionId": session_id,
                "original": before,
                "selectedBackup": selected,
                "backupNamesBefore": names,
                "backupHashesBefore": {
                    name: hashlib.sha256(raw).hexdigest() for name, raw, _ in backups
                },
                "originalSha256": hashlib.sha256(original).hexdigest(),
                "corruptSha256": hashlib.sha256(CORRUPT_TRANSCRIPT).hexdigest(),
            }
        finally:
            os.close(backup_directory)


def _backup_census(directory: int, name: str) -> dict[str, str]:
    try:
        backup_directory = os.open(
            name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=directory
        )
    except FileNotFoundError:
        return {}
    try:
        names = os.listdir(backup_directory)
        if len(names) > 20 or any(BACKUP_NAME.fullmatch(entry) is None for entry in names):
            raise ValueError("Unexpected post-recovery backup census")
        names.sort(key=lambda entry: int(entry.rsplit(".r", 1)[1][:-5]), reverse=True)
        return {
            entry: hashlib.sha256(_read_bounded(backup_directory, entry)).hexdigest()
            for entry in names
        }
    finally:
        os.close(backup_directory)


def transcript_artifacts(home: Path, session_id: str) -> dict[str, Any]:
    """Read actual bytes after restart/retry, including the private preserved originals."""
    with _session_directory(home, session_id) as directory:
        backups = _backup_census(directory, "backups")
        return {
            "backupNamesAfter": list(backups),
            "backupHashesAfter": backups,
            "preservedBackupHashesAfter": _backup_census(
                directory, "qualification-original-backups"
            ),
            "preservedOriginalSha256": hashlib.sha256(
                _read_bounded(directory, "qualification-original-messages.json")
            ).hexdigest(),
            "primaryAfterSha256": hashlib.sha256(
                _read_bounded(directory, "messages.json")
            ).hexdigest(),
        }


def _validate_summary(value: Any) -> dict[str, Any]:
    if not isinstance(value, dict) or set(value) != {
        "revision",
        "messageIds",
        "runIds",
        "messagesSha256",
        "draftSha256",
        "draftRecordSha256",
        "partCount",
        "toolReceiptCount",
        "inferenceReceiptCount",
        "runJournalCount",
        "runJournalSha256",
        "checkpointsCount",
        "checkpointsSha256",
    }:
        raise ValueError("Recovery requires a complete private-content-free transcript census")
    if type(value["revision"]) is not int or value["revision"] < 1:
        raise ValueError("Invalid observed transcript revision")
    for key in (
        "messagesSha256",
        "draftSha256",
        "draftRecordSha256",
        "runJournalSha256",
        "checkpointsSha256",
    ):
        if not isinstance(value[key], str) or re.fullmatch(r"[0-9a-f]{64}", value[key]) is None:
            raise ValueError("Invalid observed transcript digest")
    for key in ("messageIds", "runIds"):
        entries = value[key]
        if (
            not isinstance(entries, list)
            or not 1 <= len(entries) <= 5000
            or any(
                not isinstance(entry, str)
                or not 1 <= len(entry) <= 500
                or any(ord(c) < 32 for c in entry)
                for entry in entries
            )
            or len(set(entries)) != len(entries)
        ):
            raise ValueError("Invalid observed transcript identity census")
    for key in (
        "partCount",
        "toolReceiptCount",
        "inferenceReceiptCount",
        "runJournalCount",
        "checkpointsCount",
    ):
        if (
            type(value[key]) is not int
            or not (0 if key == "checkpointsCount" else 1) <= value[key] <= 100000
        ):
            raise ValueError("Required structured transcript receipts are absent")
    return value


def _validate_recovery_ui(
    value: Any, session_id: str, selected_id: str, summary: dict[str, Any], *, backup: str | None
) -> None:
    if not isinstance(value, dict) or set(value) != {
        "requestedSessionId",
        "selectedSessionId",
        "alertSessionId",
        "alertText",
        "backupName",
        "draftSha256",
        "renderedRunIds",
        "sendEnabled",
        "composerEditable",
        "restoreAttempt",
    }:
        raise ValueError("Mounted recovery state is incomplete")
    if (
        value["requestedSessionId"] != session_id
        or value["selectedSessionId"] != selected_id
        or value["alertSessionId"] != session_id
        or value["draftSha256"] != summary["draftSha256"]
        or value["renderedRunIds"] != summary["runIds"]
        or value["backupName"] != backup
        or not isinstance(value["alertText"], str)
        or not 1 <= len(value["alertText"]) <= 4000
        or (backup is not None and value["restoreAttempt"] is not None)
        or (
            backup is None
            and (type(value["restoreAttempt"]) is not int or value["restoreAttempt"] < 1)
        )
    ):
        raise ValueError("Mounted recovery ownership/content differs from actual saved records")
    if backup is not None:
        if (
            "recovered" not in value["alertText"].lower()
            or "backup" not in value["alertText"].lower()
            or value["composerEditable"] is not True
            or value["sendEnabled"] is not True
        ):
            raise ValueError("Readable backup recovery is not truthfully actionable")
    elif (
        "no readable backup" not in value["alertText"].lower()
        or "recovered from" in value["alertText"].lower()
        or value["sendEnabled"] is not False
        or value["composerEditable"] is not True
        or "draft saving are paused" not in value["alertText"].lower()
    ):
        raise ValueError("Unreadable transcript did not block mutation and offer truthful recovery")


def validate_transcript_fault(case: str, value: Any) -> None:
    recoverable = case == "transcript-backup-recovery"
    if case not in {"transcript-backup-recovery", "transcript-unreadable"}:
        raise ValueError("Unknown transcript fault case")
    expected = {
        "sessionId",
        "original",
        "selectedBackup",
        "backupNamesBefore",
        "backupNamesAfter",
        "corruptSha256",
        "primaryAfterSha256",
        "uiBeforeRetry",
        "uiAfterRetry",
        "recoveredSnapshot",
        "retainedBefore",
        "retainedAfter",
        "retainedSessionId",
        "retryCount",
        "originalSha256",
        "preservedOriginalSha256",
        "backupHashesBefore",
        "backupHashesAfter",
        "preservedBackupHashesAfter",
    }
    if not isinstance(value, dict) or set(value) != expected:
        raise ValueError("Transcript fault evidence is incomplete")
    session_id = value["sessionId"]
    if not isinstance(session_id, str) or re.fullmatch(r"[A-Za-z0-9_-]{1,100}", session_id) is None:
        raise ValueError("Invalid damaged fixture session identity")
    original = _validate_summary(value["original"])
    if original["draftSha256"] != snapshot(LATEST_DRAFT)["sha256"]:
        raise ValueError("Latest original draft fixture is absent")
    names = value["backupNamesBefore"]
    if (
        not isinstance(names, list)
        or not 1 <= len(names) <= 20
        or any(not isinstance(name, str) or BACKUP_NAME.fullmatch(name) is None for name in names)
        or len(set(names)) != len(names)
        or names != sorted(names, key=lambda name: int(name.rsplit(".r", 1)[1][:-5]), reverse=True)
        or value["backupNamesAfter"] != (names if recoverable else [])
        or value["corruptSha256"] != hashlib.sha256(CORRUPT_TRANSCRIPT).hexdigest()
        or value["primaryAfterSha256"] != value["corruptSha256"]
    ):
        raise ValueError("Fault reads/retry changed original damaged bytes or backup history")
    if (
        not isinstance(value["originalSha256"], str)
        or re.fullmatch(r"[0-9a-f]{64}", value["originalSha256"]) is None
        or value["preservedOriginalSha256"] != value["originalSha256"]
        or not isinstance(value["backupHashesBefore"], dict)
        or set(value["backupHashesBefore"]) != set(names)
        or any(
            not isinstance(digest, str) or re.fullmatch(r"[0-9a-f]{64}", digest) is None
            for digest in value["backupHashesBefore"].values()
        )
        or value["backupHashesAfter"] != (value["backupHashesBefore"] if recoverable else {})
        or value["preservedBackupHashesAfter"]
        != ({} if recoverable else value["backupHashesBefore"])
    ):
        raise ValueError(
            "Actual recovery backup bytes or preserved original differ from pre-fault records"
        )
    if recoverable:
        selected = value["selectedBackup"]
        if not isinstance(selected, dict) or set(selected) != {"name", "sha256", *original}:
            raise ValueError("Selected readable backup census is absent")
        summary = _validate_summary({key: selected[key] for key in original})
        if (
            selected["name"] != names[0]
            or selected["sha256"] != value["backupHashesBefore"][names[0]]
            or not isinstance(selected["sha256"], str)
            or re.fullmatch(r"[0-9a-f]{64}", selected["sha256"]) is None
            or summary["revision"] != int(names[0].rsplit(".r", 1)[1][:-5])
            or summary["revision"] >= original["revision"]
            or summary["draftSha256"] != snapshot(RECOVERABLE_DRAFT)["sha256"]
            or any(
                summary[key] != original[key]
                for key in original
                if key not in {"revision", "draftSha256", "draftRecordSha256"}
            )
            or value["recoveredSnapshot"] != {**summary, "revision": summary["revision"] + 2}
            or type(value["retryCount"]) is not int
            or value["retryCount"] != 0
            or any(
                value[key] is not None
                for key in ("uiAfterRetry", "retainedBefore", "retainedAfter", "retainedSessionId")
            )
        ):
            raise ValueError(
                "Backup recovery does not match the actual predecessor content and fenced revision"
            )
        _validate_recovery_ui(
            value["uiBeforeRetry"], session_id, session_id, summary, backup=selected["name"]
        )
    else:
        retained = _validate_summary(value["retainedBefore"])
        retained_id = value["retainedSessionId"]
        if (
            not isinstance(retained_id, str)
            or re.fullmatch(r"[A-Za-z0-9_-]{1,100}", retained_id) is None
            or retained_id == session_id
            or retained["draftSha256"] != snapshot(RETAINED_DRAFT)["sha256"]
            or value["retainedAfter"] != retained
            or value["selectedBackup"] is not None
            or value["recoveredSnapshot"] is not None
            or type(value["retryCount"]) is not int
            or value["retryCount"] != 1
        ):
            raise ValueError("Unreadable session retry changed retained work or repeated execution")
        for key in ("uiBeforeRetry", "uiAfterRetry"):
            _validate_recovery_ui(value[key], session_id, retained_id, retained, backup=None)
        if value["uiAfterRetry"]["restoreAttempt"] <= value["uiBeforeRetry"]["restoreAttempt"]:
            raise ValueError("Explicit retry did not start another mounted restoration attempt")


def snapshot(text: str) -> dict[str, str]:
    return {"text": text, "sha256": hashlib.sha256(text.encode()).hexdigest()}


def workspace_snapshots(workspace: Path, names: Any) -> dict[str, dict[str, str]]:
    """Read only bounded regular fixture files through a pinned workspace descriptor."""
    identities = list(names)
    if len(identities) > 100 or any(
        not isinstance(name, str)
        or re.fullmatch(r"[A-Za-z0-9_.-]{1,100}", name) is None
        or name in {".", ".."}
        for name in identities
    ):
        raise ValueError("Fixture snapshot requires bounded flat file identities")
    root = os.open(workspace, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        result = {}
        for name in identities:
            descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=root)
            with os.fdopen(descriptor, "rb") as stream:
                metadata = os.fstat(stream.fileno())
                if not stat.S_ISREG(metadata.st_mode) or metadata.st_size > 65536:
                    raise ValueError("Fixture snapshot exceeds regular file bounds")
                content = stream.read(65537)
            if len(content) > 65536:
                raise ValueError("Fixture snapshot grew beyond its byte budget")
            result[name] = snapshot(content.decode("utf-8"))
        return result
    finally:
        os.close(root)


def validate_stale_input(tool: Any, base: dict[str, str], proposal: Any) -> None:
    if base != snapshot(STALE_BASE):
        raise ValueError("Stale proposal did not read the expected original bytes")
    digest = "sha256:" + base["sha256"]
    if not isinstance(proposal, str) or len(proposal) > 65536 or digest not in proposal:
        raise ValueError("Mounted stale proposal does not expose its original base identity")
    if (
        not isinstance(tool, dict)
        or not isinstance(tool.get("planId"), str)
        or not tool["planId"].strip()
        or len(tool["planId"]) > 500
        or not isinstance(tool.get("files"), list)
        or len(tool["files"]) != 1
    ):
        raise ValueError("Observed stale tool input lacks a single identified file proposal")
    file = tool["files"][0]
    if (
        not isinstance(file, dict)
        or file.get("path") != STALE_PATH
        or file.get("action") != "modify"
        or file.get("baseDigest") != digest
        or file.get("sourcePath") is not None
        or not isinstance(file.get("unifiedDiff"), str)
        or len(file["unifiedDiff"]) > 65536
    ):
        raise ValueError("Observed stale tool input targets a different file or base")
    lines = file["unifiedDiff"].splitlines()
    added = [line[1:] for line in lines if line.startswith("+") and not line.startswith("+++")]
    removed = [line[1:] for line in lines if line.startswith("-") and not line.startswith("---")]
    if added != [STALE_PROPOSED.rstrip("\n")] or removed != [STALE_BASE.rstrip("\n")]:
        raise ValueError("Observed stale tool input differs from the reviewed replacement")


def validate_stale_proposal(value: Any, files: dict[str, Any]) -> None:
    if not isinstance(value, dict) or set(value) != {
        "beforeFiles",
        "afterFiles",
        "proposalText",
        "toolSummary",
        "toolInput",
        "toolError",
    }:
        raise ValueError("Stale proposal requires complete observed before/after and tool evidence")
    before, after = value["beforeFiles"], value["afterFiles"]
    if (
        not isinstance(before, dict)
        or not isinstance(after, dict)
        or set(before) != set(files)
        or set(after) != set(files)
        or STALE_PATH not in before
        or after != files
    ):
        raise ValueError("Stale proposal file census differs from captured workspace evidence")
    for records in (before, after):
        for record in records.values():
            if (
                not isinstance(record, dict)
                or set(record) != {"text", "sha256"}
                or not isinstance(record["text"], str)
                or len(record["text"].encode()) > 65536
                or record != snapshot(record["text"])
            ):
                raise ValueError("Stale proposal contains an invalid file snapshot")
    if before[STALE_PATH] != snapshot(STALE_BASE) or after[STALE_PATH] != snapshot(STALE_EXTERNAL):
        raise ValueError("Stale proposal did not preserve the exact external editor bytes")
    if any(after[name] != record for name, record in before.items() if name != STALE_PATH):
        raise ValueError("Refused stale proposal changed another fixture file")
    validate_stale_input(value["toolInput"], before[STALE_PATH], value["proposalText"])
    summary, error = value["toolSummary"], value["toolError"]
    if (
        not isinstance(summary, str)
        or re.fullmatch(r"workspace_apply_hunks · failed(?: · [^\n]{1,500})?", summary) is None
        or not isinstance(error, str)
        or len(error) > 65536
        or "stale.txt changed since the diff was generated" not in error
    ):
        raise ValueError("Actual failed native stale-diff receipt is absent")
