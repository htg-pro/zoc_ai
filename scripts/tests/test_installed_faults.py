"""Fault evidence validator regressions; no desktop, socket or model is started."""

from __future__ import annotations

import copy
import errno
import hashlib
import json
import os
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import installed_faults as faults


def observation() -> tuple[dict[str, Any], dict[str, Any]]:
    before = {
        faults.STALE_PATH: faults.snapshot(faults.STALE_BASE),
        "untouched.txt": faults.snapshot("keep\n"),
    }
    after = {**before, faults.STALE_PATH: faults.snapshot(faults.STALE_EXTERNAL)}
    return {
        "beforeFiles": before,
        "afterFiles": after,
        "proposalText": "Base: sha256:" + before[faults.STALE_PATH]["sha256"],
        "toolSummary": "workspace_apply_hunks · failed",
        "toolError": "hunk_stale: stale.txt changed since the diff was generated",
        "toolInput": {
            "planId": "synthetic-validator-input",
            "files": [
                {
                    "path": faults.STALE_PATH,
                    "action": "modify",
                    "baseDigest": "sha256:" + before[faults.STALE_PATH]["sha256"],
                    "unifiedDiff": "@@ -1 +1 @@\n-stale baseline value\n+agent replacement value\n",
                }
            ],
        },
    }, after


def test_accepts_complete_synthetic_fault_contract_only() -> None:
    value, files = observation()
    faults.validate_stale_proposal(value, files)


@pytest.mark.parametrize(
    "change",
    [
        lambda value: value.pop("beforeFiles"),
        lambda value: value.update({"toolSummary": "workspace_apply_hunks · succeeded"}),
        lambda value: value.update(
            {"toolSummary": "assistant says workspace_apply_hunks · failed"}
        ),
        lambda value: value.update({"toolError": "assistant repeated stale"}),
        lambda value: value.update({"toolError": None}),
        lambda value: value.update({"proposalText": "Base: unknown"}),
        lambda value: value["toolInput"].update({"planId": ""}),
        lambda value: value["toolInput"].update({"files": []}),
        lambda value: value["toolInput"]["files"].append(dict(value["toolInput"]["files"][0])),
        lambda value: value["toolInput"]["files"][0].update({"path": "untouched.txt"}),
        lambda value: value["toolInput"]["files"][0].update({"action": "delete"}),
        lambda value: value["toolInput"]["files"][0].update({"sourcePath": "untouched.txt"}),
        lambda value: value["toolInput"]["files"][0].update({"baseDigest": "sha256:" + "a" * 64}),
        lambda value: value["toolInput"]["files"][0].update(
            {"unifiedDiff": "@@ -1 +1 @@\n-stale baseline value\n+different agent text\n"}
        ),
        lambda value: value["beforeFiles"][faults.STALE_PATH].update({"sha256": "b" * 64}),
        lambda value: value["beforeFiles"].update(
            {faults.STALE_PATH: faults.snapshot("different baseline\n")}
        ),
        lambda value: value["beforeFiles"].update({"extra.txt": faults.snapshot("extra\n")}),
        lambda value: value["afterFiles"].update(
            {faults.STALE_PATH: faults.snapshot(faults.STALE_PROPOSED)}
        ),
        lambda value: value["afterFiles"].update({"untouched.txt": faults.snapshot("mutated\n")}),
        lambda value: value["afterFiles"][faults.STALE_PATH].update({"text": "a" * 65537}),
    ],
)
def test_rejects_absent_or_mismatched_actual_fault_evidence(change: Any) -> None:
    value, files = observation()
    value = copy.deepcopy(value)
    change(value)
    with pytest.raises(ValueError):
        faults.validate_stale_proposal(value, files)


def test_workspace_snapshot_keeps_literal_utf8_crlf_and_hash(tmp_path: Path) -> None:
    text = "literal é\r\n"
    (tmp_path / "source.txt").write_bytes(text.encode())
    assert faults.workspace_snapshots(tmp_path, ["source.txt"]) == {
        "source.txt": faults.snapshot(text)
    }


@pytest.mark.parametrize(
    "shape", ["symlink", "fifo", "oversize", "non-utf8", "directory", "workspace-symlink", "escape"]
)
def test_workspace_snapshot_refuses_untrusted_file_shapes(tmp_path: Path, shape: str) -> None:
    source = tmp_path / "source.txt"
    workspace, names = tmp_path, ["source.txt"]
    if shape == "symlink":
        source.symlink_to(tmp_path / "outside")
    elif shape == "fifo":
        os.mkfifo(source)
    elif shape == "directory":
        source.mkdir()
    elif shape == "workspace-symlink":
        workspace = tmp_path / "alias"
        workspace.symlink_to(tmp_path, target_is_directory=True)
    elif shape == "escape":
        names = ["../outside"]
    else:
        source.write_bytes(b"a" * 65537 if shape == "oversize" else b"\xff")
    with pytest.raises((ValueError, OSError)):
        faults.workspace_snapshots(workspace, names)


def transcript_state(draft: str, revision: int = 5, identity: str = "fixture") -> dict[str, Any]:
    """Synthetic validator input only; the installed workflow creates its own real turns."""
    return {
        "schemaVersion": 1,
        "revision": revision,
        "draft": {"text": draft, "attachments": []},
        "runJournal": [
            {"id": identity + "-event", "runId": identity + "-run", "type": "checkpoint"}
        ],
        "checkpoints": [
            {"id": identity + "-checkpoint", "runId": identity + "-run", "lastSeq": 12}
        ],
        "messages": [
            {
                "id": identity + "-user",
                "role": "user",
                "parts": [{"type": "text", "text": "read fixture"}],
            },
            {
                "id": identity + "-assistant",
                "role": "assistant",
                "metadata": {
                    "runId": identity + "-run",
                    "provider": "local-llamacpp",
                    "model": "local:fixture",
                    "inferenceReceipts": [
                        {
                            "source": "runtime-provider-usage",
                            "requestId": "request-fixture",
                            "status": "completed",
                            "modelId": "local:fixture",
                            "providerId": "local-llamacpp",
                        }
                    ],
                },
                "parts": [
                    {
                        "type": "tool-read",
                        "state": "output-available",
                        "toolCallId": "tool-fixture",
                        "output": "fixture",
                    }
                ],
            },
        ],
    }


def recovery_observation(recoverable: bool) -> dict[str, Any]:
    original = faults.transcript_summary(transcript_state(faults.LATEST_DRAFT, 6))
    selected = faults.transcript_summary(transcript_state(faults.RECOVERABLE_DRAFT))
    retained = faults.transcript_summary(transcript_state(faults.RETAINED_DRAFT, 8, "retained"))
    backup = "messages.v1.r000000000005.json"
    ui = {
        "requestedSessionId": "fixture-session",
        "selectedSessionId": "fixture-session" if recoverable else "retained-session",
        "alertSessionId": "fixture-session",
        "alertText": "Conversation recovered from a backup."
        if recoverable
        else "Conversation unavailable: transcript is corrupt and no readable backup is available. Current messages and local input are retained. Sending and draft saving are paused.",
        "backupName": backup if recoverable else None,
        "draftSha256": (selected if recoverable else retained)["draftSha256"],
        "renderedRunIds": (selected if recoverable else retained)["runIds"],
        "sendEnabled": recoverable,
        "composerEditable": True,
        "restoreAttempt": None if recoverable else 5,
    }
    return {
        "sessionId": "fixture-session",
        "original": original,
        "selectedBackup": {"name": backup, "sha256": "a" * 64, **selected} if recoverable else None,
        "backupNamesBefore": [backup],
        "backupNamesAfter": [backup] if recoverable else [],
        "corruptSha256": hashlib.sha256(faults.CORRUPT_TRANSCRIPT).hexdigest(),
        "primaryAfterSha256": hashlib.sha256(faults.CORRUPT_TRANSCRIPT).hexdigest(),
        "uiBeforeRetry": ui,
        "uiAfterRetry": None if recoverable else {**copy.deepcopy(ui), "restoreAttempt": 6},
        "recoveredSnapshot": {**selected, "revision": 7} if recoverable else None,
        "retainedBefore": None if recoverable else retained,
        "retainedAfter": None if recoverable else copy.deepcopy(retained),
        "retainedSessionId": None if recoverable else "retained-session",
        "retryCount": 0 if recoverable else 1,
        "backupHashesBefore": {backup: "a" * 64},
        "backupHashesAfter": {backup: "a" * 64} if recoverable else {},
        "preservedBackupHashesAfter": {} if recoverable else {backup: "a" * 64},
        "originalSha256": "c" * 64,
        "preservedOriginalSha256": "c" * 64,
    }


@pytest.mark.parametrize("recoverable", [True, False])
def test_transcript_fault_validator_accepts_contract_input_only(recoverable: bool) -> None:
    faults.validate_transcript_fault(
        "transcript-backup-recovery" if recoverable else "transcript-unreadable",
        recovery_observation(recoverable),
    )


@pytest.mark.parametrize("recoverable", [True, False])
@pytest.mark.parametrize(
    "field", ["original", "sessionId", "primaryAfterSha256", "backupNamesBefore", "uiBeforeRetry"]
)
def test_transcript_fault_validator_refuses_missing_evidence(recoverable: bool, field: str) -> None:
    value = recovery_observation(recoverable)
    value.pop(field)
    with pytest.raises(ValueError):
        faults.validate_transcript_fault(
            "transcript-backup-recovery" if recoverable else "transcript-unreadable", value
        )


@pytest.mark.parametrize(
    "change",
    [
        lambda value: value.update({"primaryAfterSha256": "b" * 64}),
        lambda value: value.update({"retryCount": 1}),
        lambda value: value.update({"retryCount": False}),
        lambda value: value["selectedBackup"].update(
            {"draftSha256": faults.snapshot(faults.LATEST_DRAFT)["sha256"]}
        ),
        lambda value: value["selectedBackup"].update({"revision": 6}),
        lambda value: value["selectedBackup"].update({"messagesSha256": "b" * 64}),
        lambda value: value["recoveredSnapshot"].update({"draftRecordSha256": "b" * 64}),
        lambda value: value["recoveredSnapshot"].update({"revision": 5}),
        lambda value: value["uiBeforeRetry"].update({"selectedSessionId": "other"}),
        lambda value: value["uiBeforeRetry"].update({"backupName": "other.json"}),
        lambda value: value["uiBeforeRetry"].update({"renderedRunIds": []}),
        lambda value: value["original"].update({"partCount": True}),
        lambda value: value["recoveredSnapshot"].update({"runJournalSha256": "b" * 64}),
        lambda value: value["recoveredSnapshot"].update({"checkpointsCount": 0}),
        lambda value: value["backupHashesAfter"].update(
            {"messages.v1.r000000000005.json": "b" * 64}
        ),
        lambda value: value.update({"preservedOriginalSha256": "b" * 64}),
    ],
)
def test_backup_fault_validator_rejects_invented_latest_recovery(change: Any) -> None:
    value = recovery_observation(True)
    change(value)
    with pytest.raises(ValueError):
        faults.validate_transcript_fault("transcript-backup-recovery", value)


@pytest.mark.parametrize(
    "change",
    [
        lambda value: value.update({"primaryAfterSha256": "b" * 64}),
        lambda value: value.update({"backupNamesAfter": value["backupNamesBefore"]}),
        lambda value: value.update({"retryCount": True}),
        lambda value: value["retainedAfter"].update({"revision": 9}),
        lambda value: value["uiAfterRetry"].update({"selectedSessionId": "fixture-session"}),
        lambda value: value["uiAfterRetry"].update({"alertSessionId": "retained-session"}),
        lambda value: value["uiAfterRetry"].update({"sendEnabled": True}),
        lambda value: value["uiBeforeRetry"].update({"alertText": "Recovered from a backup"}),
        lambda value: value["uiAfterRetry"].update({"draftSha256": "b" * 64}),
        lambda value: value["uiAfterRetry"].update({"restoreAttempt": 5}),
        lambda value: value["uiAfterRetry"].update({"restoreAttempt": True}),
        lambda value: value.update({"preservedBackupHashesAfter": {}}),
    ],
)
def test_unreadable_fault_validator_rejects_mutation_or_false_success(change: Any) -> None:
    value = recovery_observation(False)
    change(value)
    with pytest.raises(ValueError):
        faults.validate_transcript_fault("transcript-unreadable", value)


def transcript_directory(tmp_path: Path) -> tuple[Path, Path, bytes]:
    directory = tmp_path / ".zoc-studio/sessions/fixture-session"
    directory.mkdir(parents=True)
    (directory / "session.json").write_text(json.dumps({"id": "fixture-session"}))
    raw = json.dumps(transcript_state(faults.LATEST_DRAFT, 6)).encode()
    (directory / "messages.json").write_bytes(raw)
    (directory / "backups").mkdir()
    (directory / "backups/messages.v1.r000000000005.json").write_text(
        json.dumps(transcript_state(faults.RECOVERABLE_DRAFT))
    )
    return tmp_path, directory, raw


@pytest.mark.parametrize("recoverable", [True, False])
def test_pinned_fault_preserves_original_bytes_and_expected_backups(
    tmp_path: Path, recoverable: bool
) -> None:
    home, directory, raw = transcript_directory(tmp_path)
    result = faults.damage_transcript(home, "fixture-session", recoverable=recoverable)
    result.update(faults.transcript_artifacts(home, "fixture-session"))
    assert (directory / "qualification-original-messages.json").read_bytes() == raw
    assert (directory / "messages.json").read_bytes() == faults.CORRUPT_TRANSCRIPT
    assert faults.primary_digest(home, "fixture-session") == result["corruptSha256"]
    assert (directory / "backups").exists() is recoverable
    assert (directory / "qualification-original-backups").exists() is not recoverable
    assert (result["selectedBackup"] is not None) is recoverable
    assert result["preservedOriginalSha256"] == result["originalSha256"]
    assert result["backupHashesBefore"] == (
        result["backupHashesAfter"] if recoverable else result["preservedBackupHashesAfter"]
    )
    assert "messages" not in result["original"]
    assert "text" not in result["original"]


@pytest.mark.parametrize(
    "shape",
    [
        "primary-symlink",
        "backup-symlink",
        "session-symlink",
        "backup-file-symlink",
        "fifo",
        "oversize",
        "wrong-id",
        "non-finite",
        "escaped-id",
        "wrong-draft",
    ],
)
def test_fault_preparation_refuses_unsafe_or_mismatched_store_without_damage(
    tmp_path: Path, shape: str
) -> None:
    home, directory, raw = transcript_directory(tmp_path)
    session_id = "fixture-session"
    primary = directory / "messages.json"
    if shape == "primary-symlink":
        primary.unlink()
        outside = tmp_path / "outside.json"
        outside.write_bytes(raw)
        primary.symlink_to(outside)
    elif shape == "backup-symlink":
        backup = directory / "backups"
        backup.rename(directory / "backup-original")
        backup.symlink_to(directory / "backup-original", target_is_directory=True)
    elif shape == "session-symlink":
        directory.rename(directory.with_name("original-session"))
        directory.symlink_to(directory.with_name("original-session"), target_is_directory=True)
    elif shape == "backup-file-symlink":
        backup = directory / "backups/messages.v1.r000000000005.json"
        backup.unlink()
        backup.symlink_to(primary)
    elif shape == "fifo":
        primary.unlink()
        os.mkfifo(primary)
    elif shape == "oversize":
        primary.write_bytes(b"a" * (faults.TRANSCRIPT_LIMIT + 1))
    elif shape == "wrong-id":
        (directory / "session.json").write_text('{"id":"other"}')
    elif shape == "non-finite":
        primary.write_bytes(raw.replace(b'"revision": 6', b'"revision": NaN'))
    elif shape == "escaped-id":
        session_id = "../fixture-session"
    else:
        primary.write_text(json.dumps(transcript_state("wrong draft", 6)))
    with pytest.raises((ValueError, OSError)):
        faults.damage_transcript(home, session_id, recoverable=True)
    assert not (directory / "qualification-original-messages.json").exists()


@pytest.mark.parametrize("failure_call", [2, 3])
def test_fault_disk_full_before_replace_keeps_primary_and_backup(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure_call: int
) -> None:
    home, directory, raw = transcript_directory(tmp_path)
    fsync = faults.os.fsync
    calls = 0

    def interrupted(descriptor: int) -> None:
        nonlocal calls
        calls += 1
        if calls == failure_call:
            raise OSError(errno.ENOSPC, "synthetic full disk")
        fsync(descriptor)

    monkeypatch.setattr(faults.os, "fsync", interrupted)
    with pytest.raises(OSError):
        faults.damage_transcript(home, "fixture-session", recoverable=False)
    assert (directory / "messages.json").read_bytes() == raw
    assert (directory / "backups").is_dir()
    assert not (directory / ".qualification-corrupt-messages").exists()


def test_fault_replace_failure_restores_renamed_backup_directory(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    home, directory, raw = transcript_directory(tmp_path)

    def interrupted(*_args: Any, **_kwargs: Any) -> None:
        raise OSError(errno.ENOSPC, "synthetic replace failure")

    monkeypatch.setattr(faults.os, "replace", interrupted)
    with pytest.raises(OSError):
        faults.damage_transcript(home, "fixture-session", recoverable=False)
    assert (directory / "messages.json").read_bytes() == raw
    assert (directory / "backups").is_dir()
    assert not (directory / "qualification-original-backups").exists()


@pytest.mark.parametrize("artifact", ["backup", "preserved-original"])
def test_post_restart_census_detects_actual_backup_or_original_changes(
    tmp_path: Path, artifact: str
) -> None:
    home, directory, _ = transcript_directory(tmp_path)
    value = faults.damage_transcript(home, "fixture-session", recoverable=True)
    template = recovery_observation(True)
    template.update(value)
    template["recoveredSnapshot"] = {
        key: item for key, item in value["selectedBackup"].items() if key not in {"name", "sha256"}
    }
    template["recoveredSnapshot"]["revision"] += 2
    template.update(faults.transcript_artifacts(home, "fixture-session"))
    faults.validate_transcript_fault("transcript-backup-recovery", template)
    changed = directory / (
        "backups/messages.v1.r000000000005.json"
        if artifact == "backup"
        else "qualification-original-messages.json"
    )
    changed.write_bytes(changed.read_bytes() + b" ")
    template.update(faults.transcript_artifacts(home, "fixture-session"))
    with pytest.raises(ValueError, match="backup bytes or preserved original"):
        faults.validate_transcript_fault("transcript-backup-recovery", template)


def test_cited_read_session_can_have_journal_checkpoints_without_filesystem_checkpoints() -> None:
    state = transcript_state(faults.LATEST_DRAFT)
    state["checkpoints"] = []
    summary = faults.transcript_summary(state)
    assert summary["checkpointsCount"] == 0
    assert summary["checkpointsSha256"] == faults.json_digest([])
    assert summary["runJournalCount"] == 1
