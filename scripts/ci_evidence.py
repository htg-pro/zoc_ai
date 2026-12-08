#!/usr/bin/env python3
"""Retain bounded, source-bound command evidence; never imply installed qualification.

Commands are argv arrays, not shell-interpolated strings. GitHub's temporary run
scripts are recorded by content hash when --script is used. Only sanitized output
is written to disk. A pending receipt cannot be mistaken for a completed check.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import stat
import subprocess
import sys
import tempfile
import time
from datetime import UTC, datetime
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
MAX_INPUT_BYTES = 64 * 1024 * 1024
MAX_SOURCE_FILE_BYTES = 2 * 1024 * 1024 * 1024
MAX_LOG_BYTES = 4 * 1024 * 1024
KINDS = ("source-validation", "release-build", "installed-smoke")


def json_bytes(value: Any) -> bytes:
    return (
        json.dumps(value, sort_keys=True, allow_nan=False, separators=(",", ":")) + "\n"
    ).encode()


def sha256(value: bytes) -> str:
    return hashlib.sha256(value).hexdigest()


def git(root: Path, *arguments: str) -> bytes:
    value = subprocess.check_output(
        ["git", "-c", "core.fsmonitor=false", "--no-pager", *arguments],
        cwd=root,
        stderr=subprocess.PIPE,
        timeout=30,
    )
    if len(value) > MAX_INPUT_BYTES:
        raise ValueError("Source identity exceeds its byte bound")
    return value


def file_hash(path: Path) -> str:
    if path.is_symlink():
        return sha256(b"symlink\0" + os.fsencode(os.readlink(path)))
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > MAX_SOURCE_FILE_BYTES:
            raise ValueError("Source input is not a bounded regular file")
        digest = hashlib.sha256()
        size = 0
        while chunk := stream.read(65536):
            size += len(chunk)
            if size > MAX_SOURCE_FILE_BYTES:
                raise ValueError("Source input exceeds its byte bound")
            digest.update(chunk)
        after = os.fstat(stream.fileno())
    current = path.stat(follow_symlinks=False)

    def identity(value: os.stat_result) -> tuple[int, int, int, int, int]:
        return value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns

    if (
        size != before.st_size
        or identity(before) != identity(after)
        or identity(after) != identity(current)
    ):
        raise ValueError("Source input changed while fingerprinting")
    return digest.hexdigest()


def changes(root: Path) -> dict[str, Any]:
    staged = git(
        root,
        "diff",
        "--cached",
        "HEAD",
        "--raw",
        "--no-abbrev",
        "-z",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=none",
    )
    changed = git(
        root,
        "diff",
        "HEAD",
        "--name-status",
        "--no-renames",
        "-z",
        "--no-ext-diff",
        "--no-textconv",
        "--ignore-submodules=all",
    )
    entries = changed.split(b"\0")
    if entries[-1] != b"" or (len(entries) - 1) % 2:
        raise ValueError("Tracked source inventory is malformed")
    if (len(entries) - 1) // 2 > 100000:
        raise ValueError("Tracked source inventory exceeds its file bound")
    tracked = []
    for index in range(0, len(entries) - 1, 2):
        status, raw = entries[index : index + 2]
        name = os.fsdecode(raw)
        relative = Path(name)
        if relative.is_absolute() or ".." in relative.parts:
            raise ValueError("Tracked source path escaped the checkout")
        tracked.append(
            {
                "path": name,
                "status": status.decode(),
                "mode": None if status == b"D" else stat.S_IMODE((root / relative).lstat().st_mode),
                "sha256": None if status == b"D" else file_hash(root / relative),
            }
        )
    names = sorted(
        name
        for name in git(root, "ls-files", "--others", "--exclude-standard", "-z").split(b"\0")
        if name
    )
    if len(names) > 100000:
        raise ValueError("Untracked source inventory exceeds its file bound")
    records = []
    for raw in names:
        name = os.fsdecode(raw)
        relative = Path(name)
        if relative.is_absolute() or ".." in relative.parts:
            raise ValueError("Source path escaped the checkout")
        path = root / relative
        if any(
            parent.is_symlink()
            for parent in path.parents
            if parent != root and root in parent.parents
        ):
            raise ValueError("Source input has a symlinked ancestor")
        records.append(
            {"path": name, "mode": stat.S_IMODE(path.lstat().st_mode), "sha256": file_hash(path)}
        )
    return {
        "trackedChangesSha256": sha256(json_bytes(tracked)),
        "indexChangesSha256": sha256(staged),
        "trackedFiles": len(tracked),
        "untrackedFiles": len(records),
        "untrackedSha256": sha256(json_bytes(records)),
        "dirty": bool(tracked or records or staged),
    }


def source_identity(root: Path) -> dict[str, Any]:
    """Bind clean commits and dirty local edits without retaining source contents."""
    source = {
        "commit": git(root, "rev-parse", "HEAD").decode().strip(),
        "tree": git(root, "rev-parse", "HEAD^{tree}").decode().strip(),
        **changes(root),
    }
    modules = []
    for entry in git(root, "ls-files", "--stage", "-z").split(b"\0"):
        if not entry:
            continue
        attributes, raw = entry.split(b"\t", 1)
        mode, expected, stage = attributes.split()
        if stage != b"0":
            raise ValueError("Cannot qualify an unresolved source merge")
        if mode != b"160000":
            continue
        name = os.fsdecode(raw)
        path = root / name
        initialized = (path / ".git").exists()
        module = {"path": name, "expectedCommit": expected.decode(), "initialized": initialized}
        if initialized:
            module.update(
                {"commit": git(path, "rev-parse", "HEAD").decode().strip(), **changes(path)}
            )
        modules.append(module)
    source["submodules"] = sorted(modules, key=lambda item: item["path"])
    source["dirty"] = source["dirty"] or any(
        item.get("dirty") or (item["initialized"] and item.get("commit") != item["expectedCommit"])
        for item in modules
    )
    source["worktreeSha256"] = sha256(json_bytes(source))
    return source


def atomic_write(path: Path, data: bytes) -> None:
    """Publish complete evidence only, with restrictive temporary permissions."""
    descriptor, temporary = tempfile.mkstemp(
        prefix=path.name + ".", suffix=".pending", dir=path.parent
    )
    try:
        with os.fdopen(descriptor, "wb") as stream:
            stream.write(data)
            stream.flush()
            os.fsync(stream.fileno())
        os.replace(temporary, path)
        parent = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(parent)
        finally:
            os.close(parent)
    finally:
        Path(temporary).unlink(missing_ok=True)


class Redactor:
    def __init__(self, environment: dict[str, str]) -> None:
        self.secrets = sorted(
            {
                value
                for key, value in environment.items()
                if value
                and re.search(
                    r"(?:^|_)(?:KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIALS?)$", key, re.I
                )
            },
            key=len,
            reverse=True,
        )

    def text(self, value: str, partial: bool = False) -> str:
        for secret in self.secrets:
            value = value.replace(secret, "[REDACTED]")
            # A bounded/truncated stream may end in an incomplete known secret.
            if partial:
                for size in range(min(len(secret) - 1, len(value)), 0, -1):
                    if value.endswith(secret[:size]):
                        value = value[:-size] + "[REDACTED]"
                        break
        value = re.sub(
            r"\b(?:sk-[A-Za-z0-9_-]+|gh[pousr]_[A-Za-z0-9]+|github_pat_[A-Za-z0-9_]+|AKIA[0-9A-Z]+)",
            "[REDACTED]",
            value,
        )
        return re.sub(r"(?i)(\bbearer\s+)[A-Za-z0-9._~+/=-]+", r"\1[REDACTED]", value)


def script_bytes(path: Path) -> bytes:
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    with os.fdopen(descriptor, "rb") as stream:
        before = os.fstat(stream.fileno())
        if not stat.S_ISREG(before.st_mode) or before.st_size > 1024 * 1024:
            raise ValueError("Validation script is not a bounded regular file")
        content = stream.read(1024 * 1024 + 1)
        after = os.fstat(stream.fileno())
    current = path.stat(follow_symlinks=False)

    def identity(value: os.stat_result) -> tuple[int, int, int, int, int]:
        return value.st_dev, value.st_ino, value.st_size, value.st_mtime_ns, value.st_ctime_ns

    if len(content) != before.st_size or any(
        identity(item) != identity(before) for item in (after, current)
    ):
        raise ValueError("Validation script changed while reading")
    return content


def record_command(
    root: Path,
    output: Path,
    label: str,
    argv: list[str],
    kind: str = "source-validation",
    max_log_bytes: int = MAX_LOG_BYTES,
    script: Path | None = None,
) -> int:
    if not re.fullmatch(r"[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}", label) or kind not in KINDS:
        raise ValueError("Invalid validation label or evidence kind")
    if (
        not argv
        or len(argv) > 1000
        or any(not isinstance(value, str) or "\0" in value or len(value) > 65536 for value in argv)
    ):
        raise ValueError("Validation requires an exact command argv array")
    if not 1 <= max_log_bytes <= 16 * 1024 * 1024:
        raise ValueError("Invalid validation log bound")
    if any(path.is_symlink() for path in (output, *output.parents)):
        raise ValueError("Evidence output must not follow a symlink")
    output.mkdir(parents=True, exist_ok=True)
    receipt_path, log_path = output / (label + ".json"), output / (label + ".log")
    if receipt_path.exists() or log_path.exists():
        raise ValueError("Use a fresh evidence directory or validation label")
    redactor = Redactor(dict(os.environ))
    command: dict[str, Any] = {
        "argv": [redactor.text(value) for value in argv],
        "argvSha256": sha256(json_bytes(argv)),
    }
    if script is not None:
        content = script_bytes(script)
        command["script"] = {
            "sha256": sha256(content),
            "text": redactor.text(content.decode("utf-8")),
        }
    receipt: dict[str, Any] = {
        "schemaVersion": 1,
        "kind": kind,
        "establishesInstalledQualification": False,
        "label": label,
        "command": command,
        "startedAt": datetime.now(UTC).isoformat(),
        "finishedAt": None,
        "status": "running",
        "exitCode": None,
        "sourceBefore": source_identity(root),
        "sourceAfter": None,
        "sourceChanged": None,
        "scriptChanged": None,
        "log": None,
        "error": None,
    }
    atomic_write(log_path, b"")
    atomic_write(receipt_path, json_bytes(receipt))
    captured = bytearray()
    count = 0
    last_publication = float("-inf")
    last_published_bytes = -1
    process = None
    error = None
    exit_code = None
    log_truncated = False

    def publish_log() -> bytes:
        nonlocal log_truncated
        sanitized = redactor.text(
            bytes(captured).decode("utf-8", errors="replace"), partial=True
        ).encode()
        log_truncated = count > max_log_bytes or len(sanitized) > max_log_bytes
        data = sanitized[:max_log_bytes]
        atomic_write(log_path, data)
        return data

    try:
        process = subprocess.Popen(argv, cwd=root, stdout=subprocess.PIPE, stderr=subprocess.STDOUT)
        assert process.stdout is not None
        read = getattr(process.stdout, "read1", process.stdout.read)
        while chunk := read(65536):
            count += len(chunk)
            captured.extend(chunk[: max(0, max_log_bytes - len(captured))])
            if len(captured) != last_published_bytes and time.monotonic() - last_publication >= 1:
                publish_log()
                last_publication = time.monotonic()
                last_published_bytes = len(captured)
        exit_code = process.wait()
    except (OSError, ValueError, KeyboardInterrupt) as failure:
        error = redactor.text(str(failure) or type(failure).__name__)[:2000]
        if process is not None:
            process.terminate()
            try:
                exit_code = process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                exit_code = process.wait(timeout=5)
    finally:
        if process is not None and process.stdout is not None:
            process.stdout.close()
    try:
        receipt["sourceAfter"] = source_identity(root)
        receipt["scriptChanged"] = (
            script is not None and sha256(script_bytes(script)) != command["script"]["sha256"]
        )
        receipt["sourceChanged"] = (
            receipt["sourceBefore"] != receipt["sourceAfter"] or receipt["scriptChanged"]
        )
    except (OSError, ValueError, subprocess.SubprocessError) as failure:
        error = redactor.text(str(failure))[:2000]
    data = publish_log()
    receipt.update(
        {
            "finishedAt": datetime.now(UTC).isoformat(),
            "status": "passed"
            if exit_code == 0 and error is None and receipt["sourceChanged"] is False
            else "failed",
            "exitCode": exit_code,
            "error": error,
            "log": {
                "path": log_path.name,
                "bytes": len(data),
                "sha256": sha256(data),
                "totalOutputBytes": count,
                "truncated": log_truncated,
            },
        }
    )
    atomic_write(receipt_path, json_bytes(receipt))
    sys.stdout.write(data.decode("utf-8", errors="replace"))
    print(f"\nValidation {receipt['status']}: {receipt_path}")
    if receipt["status"] == "passed":
        return 0
    return (128 - exit_code if exit_code < 0 else exit_code) if exit_code else 1


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--root", type=Path, default=ROOT)
    parser.add_argument("--output", type=Path, default=ROOT / "dist/ci-evidence")
    parser.add_argument("--label", default=os.environ.get("GITHUB_ACTION", "validation"))
    parser.add_argument("--kind", choices=KINDS, default="source-validation")
    parser.add_argument("--script", type=Path)
    parser.add_argument("--max-log-bytes", type=int, default=MAX_LOG_BYTES)
    parser.add_argument("argv", nargs=argparse.REMAINDER)
    args = parser.parse_args()
    argv = args.argv[1:] if args.argv[:1] == ["--"] else args.argv
    if args.script is not None:
        if argv:
            parser.error("--script and command argv are mutually exclusive")
        argv = ["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", str(args.script)]
    return record_command(
        args.root, args.output, args.label, argv, args.kind, args.max_log_bytes, args.script
    )


if __name__ == "__main__":
    raise SystemExit(main())
