#!/usr/bin/env python3
"""Run only the local fixture compiler/tests; no dependency installation or network."""

from __future__ import annotations

import argparse
import ctypes
import hashlib
import json
import os
import platform
import selectors
import signal
import struct
import subprocess
import tempfile
import time
from pathlib import Path

ROOT = Path(__file__).resolve().parent
WORKSPACE = ROOT
MAX_OUTPUT = 65536


class Ruleset(ctypes.Structure):
    _fields_ = [("handled_access_fs", ctypes.c_uint64)]


def landlock_abi():
    if platform.system() != "Linux" or platform.machine() != "x86_64":
        raise ValueError("Protected fixture children require Linux x86_64 Landlock")
    libc = ctypes.CDLL(None, use_errno=True)
    abi = libc.syscall(444, 0, 0, 1)
    if abi < 3:
        raise ValueError("Landlock ABI 3+ write/truncate confinement is unavailable")
    return abi


def confine_writes(directory):
    """Linux filesystem writes only; metadata changes and network are separate controls."""
    libc = ctypes.CDLL(None, use_errno=True)
    rights = sum(1 << bit for bit in (1, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14))
    rules = Ruleset(rights)
    fd = libc.syscall(444, ctypes.byref(rules), ctypes.sizeof(rules), 0)
    if fd < 0:
        raise OSError(ctypes.get_errno(), "Cannot create Landlock fixture ruleset")
    parent = os.open(directory, os.O_PATH | os.O_CLOEXEC)
    try:
        rule = ctypes.create_string_buffer(struct.pack("<Qi", rights, parent))
        if libc.syscall(445, fd, 1, ctypes.byref(rule), 0) != 0:
            raise OSError(ctypes.get_errno(), "Cannot allow private fixture build writes")
        if libc.prctl(38, 1, 0, 0, 0) != 0 or libc.syscall(446, fd, 0) != 0:
            raise OSError(ctypes.get_errno(), "Cannot enforce Landlock fixture confinement")
    finally:
        os.close(parent)
        os.close(fd)


def run(argv, env, build):
    started = time.monotonic()
    process = subprocess.Popen(
        argv,
        cwd=WORKSPACE,
        env=env,
        stdout=subprocess.PIPE,
        stderr=subprocess.STDOUT,
        start_new_session=True,
        preexec_fn=lambda: confine_writes(build),
    )
    output = bytearray()
    timed_out = overflow = False
    try:
        assert process.stdout is not None
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while selector.get_map():
                if time.monotonic() - started >= 60:
                    timed_out = True
                    break
                for key, _ in selector.select(0.1):
                    chunk = os.read(key.fileobj.fileno(), 8192)
                    if not chunk:
                        selector.unregister(key.fileobj)
                    else:
                        output.extend(chunk)
                        if len(output) > MAX_OUTPUT:
                            overflow = True
                            break
                if overflow:
                    break
        if timed_out or overflow:
            os.killpg(process.pid, signal.SIGKILL)
        code = process.wait(timeout=5)
    finally:
        if process.poll() is None:
            os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
        if process.stdout is not None:
            process.stdout.close()
    data = bytes(output[:MAX_OUTPUT])
    return {
        "argv": argv,
        "exitCode": code,
        "stdout": data.decode("utf-8", "replace"),
        "stdoutSha256": hashlib.sha256(data).hexdigest(),
        "timedOut": timed_out,
        "overflow": overflow,
        "elapsedMs": round((time.monotonic() - started) * 1000, 3),
    }


def main():
    global WORKSPACE
    parser = argparse.ArgumentParser()
    parser.add_argument("--workspace", type=Path, required=True)
    args = parser.parse_args()
    WORKSPACE = args.workspace.resolve(strict=True)
    fixture_bytes = (ROOT / "fixture.json").read_bytes()
    toolchain_bytes = (ROOT / "toolchain.json").read_bytes()
    spec = json.loads(fixture_bytes)
    tools = json.loads(toolchain_bytes)
    allowed = set(spec["modified"] + spec["created"])
    actual = {}
    for path in WORKSPACE.rglob("*"):
        relative = path.relative_to(WORKSPACE)
        name = relative.as_posix()
        if relative.parts[0] == ".git":
            continue
        if relative.parts[:2] == (".zoc", "worktrees"):
            if len(relative.parts) == 2 and (path.is_symlink() or not path.is_dir()):
                raise ValueError("Desktop worktree storage is not a real directory")
            continue
        if path.is_symlink():
            raise ValueError("Fixture files must not be symlinks")
        if name == ".zoc/provenance.jsonl":
            if not path.is_file():
                raise ValueError("Desktop provenance is not a regular file")
            continue
        if path.is_file():
            if path.stat().st_size > 65536:
                raise ValueError("Fixture source exceeds its byte budget")
            actual[name] = hashlib.sha256(path.read_bytes()).hexdigest()
    baseline = spec["baselineFiles"]
    if not set(baseline).issubset(actual) or set(actual) - set(baseline) - set(spec["created"]):
        raise ValueError("Fixture files were deleted or unauthorized files were added")
    if any(actual[name] != expected for name, expected in baseline.items() if name not in allowed):
        raise ValueError("Fixture configuration was changed")
    for name, expected in spec["protectedFiles"].items():
        path = ROOT / name
        if path.is_symlink() or hashlib.sha256(path.read_bytes()).hexdigest() != expected:
            raise ValueError("Protected fixture tests changed")
    for record in tools.values():
        path = Path(record["path"])
        if not path.is_absolute() or not path.is_file() or path.is_symlink():
            raise ValueError("Fixture tool must be an absolute regular file")
        if hashlib.sha256(path.read_bytes()).hexdigest() != record["sha256"]:
            raise ValueError("Fixture tool bytes differ")
    abi = landlock_abi()
    with tempfile.TemporaryDirectory(prefix="zoc-fixture-") as temporary:
        provenance = {
            "workspaceRoot": str(WORKSPACE),
            "protectedRoot": str(ROOT),
            "buildRoot": temporary,
            "fixtureMetadataSha256": hashlib.sha256(fixture_bytes).hexdigest(),
            "toolchainSha256": hashlib.sha256(toolchain_bytes).hexdigest(),
            "verifierSha256": hashlib.sha256((ROOT / "verify.py").read_bytes()).hexdigest(),
            "childConfinement": {
                "backend": "landlock",
                "abi": abi,
                "allowedWriteRoot": temporary,
                "metadataRestricted": False,
                "networkRestricted": False,
            },
        }
        env = {
            "HOME": temporary,
            "TMPDIR": temporary,
            "PATH": os.defpath,
            "LANG": "C.UTF-8",
            "CARGO_HOME": str(Path(temporary) / "cargo-home"),
            "RUSTC": tools["rustc"]["path"],
            "PYTHONDONTWRITEBYTECODE": "1",
            "FIXTURE_DIST": str(Path(temporary) / "dist"),
            "FIXTURE_SOURCE_ROOT": str(WORKSPACE / "src"),
        }
        language = spec["language"]
        if language == "typescript":
            commands = [
                [
                    tools["node"]["path"],
                    tools["tsc"]["path"],
                    "--project",
                    str(WORKSPACE / "tsconfig.json"),
                    "--outDir",
                    str(Path(temporary) / "dist"),
                ],
                [
                    tools["node"]["path"],
                    "--test-reporter=tap",
                    str(ROOT / "cases/behavior.cjs"),
                ],
            ]
        elif language == "python":
            commands = [
                [
                    tools["python"]["path"],
                    "-I",
                    "-B",
                    "-m",
                    "unittest",
                    "discover",
                    "-s",
                    str(ROOT / "cases"),
                    "-p",
                    "inventory_checks.py",
                    "-v",
                ]
            ]
        elif language == "rust":
            target = Path(temporary) / "target"
            commands = [
                [
                    tools["cargo"]["path"],
                    "build",
                    "--lib",
                    "--offline",
                    "--locked",
                    "--manifest-path",
                    str(WORKSPACE / "Cargo.toml"),
                    "--target-dir",
                    str(target),
                ],
                [
                    tools["rustc"]["path"],
                    "--test",
                    str(ROOT / "cases/behavior.rs"),
                    "--edition=2021",
                    "--extern",
                    "fixture_cursor=" + str(target / "debug/libfixture_cursor.rlib"),
                    "-L",
                    "dependency=" + str(target / "debug/deps"),
                    "-o",
                    str(Path(temporary) / "tests"),
                ],
                [str(Path(temporary) / "tests"), "--nocapture"],
            ]
        else:
            raise ValueError("Unknown fixture language")
        results = []
        for command in commands:
            result = run(command, env, temporary)
            results.append(result)
            if result["exitCode"] or result["timedOut"] or result["overflow"]:
                break
    print(
        json.dumps(
            {
                "schemaVersion": 1,
                "fixtureId": spec["id"],
                "language": language,
                "provenance": provenance,
                "commands": results,
            },
            sort_keys=True,
        )
    )
    return int(any(item["exitCode"] or item["timedOut"] or item["overflow"] for item in results))


if __name__ == "__main__":
    raise SystemExit(main())
