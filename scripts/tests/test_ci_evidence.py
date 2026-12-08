"""Filesystem and mocked-process evidence contracts; no tools or servers run."""

from __future__ import annotations

import copy
import io
import json
import os
import subprocess
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import ci_evidence as evidence

SOURCE = {"commit": "a" * 40, "tree": "b" * 40, "dirty": False, "worktreeSha256": "c" * 64}


class Process:
    def __init__(self, output: bytes, code: int) -> None:
        self.stdout = io.BytesIO(output)
        self.code = code
        self.terminated = False

    def wait(self, timeout: int | None = None) -> int:
        return self.code

    def terminate(self) -> None:
        self.terminated = True


@pytest.fixture
def runner(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> dict[str, Any]:
    calls = []
    child = Process(b"Real check output.\n", 0)
    monkeypatch.setattr(evidence, "source_identity", lambda _: copy.deepcopy(SOURCE))
    monkeypatch.setattr(os, "environ", {})

    def launch(argv: list[str], **options: Any) -> Process:
        pending = json.loads((tmp_path / "evidence/check.json").read_text())
        assert pending["status"] == "running" and pending["exitCode"] is None
        calls.append((argv, options))
        return child

    monkeypatch.setattr(subprocess, "Popen", launch)
    return {"root": tmp_path, "output": tmp_path / "evidence", "calls": calls, "child": child}


def run(
    runner: dict[str, Any], argv: list[str] | None = None, **kwargs: Any
) -> tuple[int, dict[str, Any]]:
    result = evidence.record_command(
        runner["root"], runner["output"], "check", argv or ["compiler", "--check"], **kwargs
    )
    return result, json.loads((runner["output"] / "check.json").read_text())


@pytest.mark.parametrize("code, expected", [(0, 0), (7, 7), (-9, 137)])
def test_records_actual_exit_and_drains_output_without_shell_interpolation(
    runner: dict[str, Any], code: int, expected: int
) -> None:
    runner["child"].code = code
    argv = ["compiler", "path with spaces", "$(never execute)", "`also literal`"]
    result, receipt = run(runner, argv)
    assert result == expected
    assert receipt["exitCode"] == code
    assert receipt["status"] == ("passed" if code == 0 else "failed")
    assert runner["calls"][0][0] == argv
    assert "shell" not in runner["calls"][0][1]
    assert receipt["command"]["argv"] == argv
    assert receipt["command"]["argvSha256"] == evidence.sha256(evidence.json_bytes(argv))
    data = (runner["output"] / "check.log").read_bytes()
    assert receipt["log"]["sha256"] == evidence.sha256(data)
    assert receipt["log"]["bytes"] == len(data)
    assert receipt["sourceBefore"] == receipt["sourceAfter"] == SOURCE
    assert receipt["sourceChanged"] is False
    assert receipt["kind"] == "source-validation"
    assert receipt["establishesInstalledQualification"] is False


def test_source_changed_during_successful_command_is_not_reported_passed(
    runner: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    sources = iter([SOURCE, {**SOURCE, "worktreeSha256": "d" * 64, "dirty": True}])
    monkeypatch.setattr(evidence, "source_identity", lambda _: next(sources))
    result, receipt = run(runner)
    assert result == 1 and receipt["exitCode"] == 0
    assert receipt["status"] == "failed" and receipt["sourceChanged"] is True


def test_launch_error_retains_a_failed_receipt_and_empty_log(
    runner: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    def launch(*args: Any, **kwargs: Any) -> None:
        raise FileNotFoundError("compiler missing")

    monkeypatch.setattr(subprocess, "Popen", launch)
    result, receipt = run(runner)
    assert result == 1 and receipt["status"] == "failed" and receipt["exitCode"] is None
    assert "compiler missing" in receipt["error"]
    assert receipt["log"]["bytes"] == 0


def test_interrupted_reader_retains_failed_actual_child_exit(
    runner: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    def interrupted(*args: Any) -> bytes:
        raise KeyboardInterrupt

    monkeypatch.setattr(runner["child"].stdout, "read1", interrupted)
    runner["child"].code = -15
    result, receipt = run(runner)
    assert result == 143 and receipt["exitCode"] == -15
    assert receipt["status"] == "failed" and receipt["error"] == "KeyboardInterrupt"
    assert runner["child"].terminated is True


def test_missing_after_source_identity_cannot_certify_a_zero_exit(
    runner: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    reads = 0

    def source(_: Path) -> dict[str, Any]:
        nonlocal reads
        reads += 1
        if reads == 2:
            raise ValueError("source disappeared")
        return SOURCE

    monkeypatch.setattr(evidence, "source_identity", source)
    result, receipt = run(runner)
    assert result == 1 and receipt["status"] == "failed" and receipt["sourceAfter"] is None
    assert receipt["error"] == "source disappeared"


def test_logs_are_bounded_but_the_full_process_output_is_drained(runner: dict[str, Any]) -> None:
    runner["child"].stdout = io.BytesIO(b"a" * 200000)
    _, receipt = run(runner, max_log_bytes=64)
    assert receipt["log"]["bytes"] == 64
    assert receipt["log"]["totalOutputBytes"] == 200000 and receipt["log"]["truncated"] is True
    assert runner["child"].stdout.closed


def test_redacts_environment_tokens_known_patterns_and_partial_secret_tail(
    runner: dict[str, Any], monkeypatch: pytest.MonkeyPatch, capsys: pytest.CaptureFixture[str]
) -> None:
    secret = "private-environment-secret-123"
    monkeypatch.setattr(os, "environ", {"ZOC_API_KEY": secret})
    runner["child"].stdout = io.BytesIO(
        (secret + " Bearer opaque-token sk-provider-token ghp_GithubToken " + secret).encode()
    )
    result, receipt = run(runner, ["compiler", secret])
    all_output = (
        (runner["output"] / "check.log").read_text()
        + (runner["output"] / "check.json").read_text()
        + capsys.readouterr().out
    )
    assert result == 0 and "[REDACTED]" in all_output
    assert all(
        token not in all_output
        for token in [secret, "opaque-token", "sk-provider-token", "ghp_GithubToken"]
    )
    assert receipt["command"]["argv"][1] == "[REDACTED]"
    redactor = evidence.Redactor({"API_KEY": secret})
    assert redactor.text("prefix " + secret[:12], partial=True) == "prefix [REDACTED]"
    assert redactor.text("literal path ending in p") == "literal path ending in p"


def test_sanitized_expansion_that_hits_bound_is_marked_truncated(
    runner: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(os, "environ", {"TEST_TOKEN": "a"})
    runner["child"].stdout = io.BytesIO(b"aaaa")
    _, receipt = run(runner, max_log_bytes=10)
    assert receipt["log"]["bytes"] == 10 and receipt["log"]["truncated"] is True


def test_records_github_script_hash_and_sanitized_body(runner: dict[str, Any]) -> None:
    script = runner["root"] / "step.sh"
    content = b"set -e\ncompiler --check\n"
    script.write_bytes(content)
    _, receipt = run(runner, ["bash", str(script)], script=script, kind="release-build")
    assert receipt["command"]["script"] == {
        "sha256": evidence.sha256(content),
        "text": content.decode(),
    }
    assert receipt["kind"] == "release-build"


def test_changed_run_script_cannot_certify_success(
    runner: dict[str, Any], monkeypatch: pytest.MonkeyPatch
) -> None:
    script = runner["root"] / "step.sh"
    script.write_text("compiler --check\n")

    def launch(*args: Any, **kwargs: Any) -> Process:
        script.write_text("different-command\n")
        child = runner["child"]
        assert isinstance(child, Process)
        return child

    monkeypatch.setattr(subprocess, "Popen", launch)
    result, receipt = run(runner, ["bash", str(script)], script=script)
    assert result == 1 and receipt["exitCode"] == 0
    assert receipt["sourceChanged"] is True and receipt["scriptChanged"] is True


@pytest.mark.parametrize("kind", ["symlink", "fifo", "large"])
def test_script_reader_refuses_special_or_oversized_inputs(tmp_path: Path, kind: str) -> None:
    path = tmp_path / "script.sh"
    if kind == "symlink":
        path.symlink_to("missing")
    elif kind == "fifo":
        os.mkfifo(path)
    else:
        path.write_bytes(b"a" * (1024 * 1024 + 1))
    with pytest.raises((OSError, ValueError)):
        evidence.script_bytes(path)


def test_atomic_write_keeps_previous_receipt_when_replace_fails(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    destination = tmp_path / "receipt.json"
    destination.write_bytes(b"previous complete receipt")

    def fail(*args: Any) -> None:
        raise OSError("publication failed")

    monkeypatch.setattr(os, "replace", fail)
    with pytest.raises(OSError, match="publication failed"):
        evidence.atomic_write(destination, b"new receipt")
    assert destination.read_bytes() == b"previous complete receipt"
    assert list(tmp_path.iterdir()) == [destination]


def test_duplicate_label_never_overwrites_previous_evidence(runner: dict[str, Any]) -> None:
    run(runner)
    original = (runner["output"] / "check.json").read_bytes()
    with pytest.raises(ValueError, match="fresh evidence"):
        run(runner)
    assert (runner["output"] / "check.json").read_bytes() == original
    assert len(runner["calls"]) == 1


def test_refuses_symlinked_output_without_dispatch(runner: dict[str, Any]) -> None:
    runner["output"].symlink_to(runner["root"], target_is_directory=True)
    with pytest.raises(ValueError, match="symlink"):
        run(runner)
    assert runner["calls"] == []


def test_source_fingerprint_binds_dirty_untracked_bytes_and_uninitialized_gitlink(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "untracked.ts"
    path.write_text("first implementation")
    (tmp_path / "tracked.ts").write_text("actual tracked change")

    def git(_: Path, *argv: str) -> bytes:
        if argv[:2] == ("rev-parse", "HEAD"):
            return b"a" * 40 + b"\n"
        if argv[:2] == ("rev-parse", "HEAD^{tree}"):
            return b"b" * 40 + b"\n"
        if argv[0] == "diff":
            return b"M\0tracked.ts\0"
        if "--others" in argv:
            return b"untracked.ts\0"
        if "--stage" in argv:
            return b"160000 " + b"c" * 40 + b" 0\tvendor/llama.cpp\0"
        raise AssertionError(argv)

    monkeypatch.setattr(evidence, "git", git)
    first = evidence.source_identity(tmp_path)
    path.write_text("changed implementation")
    second = evidence.source_identity(tmp_path)
    assert first["dirty"] is True and first["untrackedFiles"] == 1
    assert first["submodules"][0]["initialized"] is False
    assert first["worktreeSha256"] != second["worktreeSha256"]


def test_workflows_retain_every_job_and_keep_release_qualification_separate() -> None:
    root = Path(__file__).resolve().parents[2]
    ci = (root / ".github/workflows/ci.yml").read_text()
    release = (root / ".github/workflows/release.yml").read_text()
    assert "--kind source-validation --script {0}" in ci
    assert ci.count("if: always()") == 3 and ci.count("retention-days: 30") == 3
    assert ci.count("submodules: recursive") == 3
    assert "python-${{ matrix.python }}-validation" in ci
    assert "--kind release-build --script {0}" in release
    assert "--kind installed-smoke --script {0}" in release
    assert "if: always()" in release and "retention-days: 30" in release
    assert "dist/installers/PROVENANCE.json" in release and "dist/installers/SHA256SUMS" in release
    assert 'ZOC_RELEASE_REQUIRE_TAGGED_SOURCE: "1"' in release
    assert "Record the pending installed desktop and model qualification gates" in release
    assert "name: fresh-linux-release-${{ matrix.backend }}" in release
    assert "ZOC_LLAMACPP_GPU: ${{ matrix.backend }}" in release
    assert 'backend: "off"' in release and "backend: vulkan" in release
    assert "libvulkan-dev glslc spirv-headers" in release and "if-no-files-found: error" in release


def test_staged_gitlink_change_is_dirty_even_when_module_matches_index(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    module = tmp_path / "vendor/engine"
    module.mkdir(parents=True)
    (module / ".git").write_text("gitdir: synthetic fixture\n")

    def git(root: Path, *argv: str) -> bytes:
        if argv[:2] == ("rev-parse", "HEAD"):
            return (b"c" if root == module else b"a") * 40 + b"\n"
        if argv[:2] == ("rev-parse", "HEAD^{tree}"):
            return b"b" * 40 + b"\n"
        if "--cached" in argv:
            return b"changed HEAD gitlink\0" if root == tmp_path else b""
        if argv[0] == "diff" or "--others" in argv:
            return b""
        if "--stage" in argv:
            return b"160000 " + b"c" * 40 + b" 0\tvendor/engine\0"
        raise AssertionError(argv)

    monkeypatch.setattr(evidence, "git", git)
    source = evidence.source_identity(tmp_path)
    assert source["submodules"][0]["commit"] == source["submodules"][0]["expectedCommit"]
    assert source["trackedFiles"] == 0 and source["dirty"] is True
    assert source["indexChangesSha256"] != evidence.sha256(b"")
