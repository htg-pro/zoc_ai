from __future__ import annotations

import hashlib
import io
import json
import os
import re
import stat
import subprocess
import sys
import tarfile
from email.message import Message
from pathlib import Path
from types import SimpleNamespace

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import installed_app_smoke
import release_manifest
import verify_linux_packages
from installed_app_smoke import announced_port, isolated_environment, stop_process
from test_release_manifest import fixture
from verify_linux_packages import cpio_entries, safe_name, tar_entries, verify_entries


def release_workflow() -> dict:
    yaml = pytest.importorskip("yaml", reason="PyYAML is not a declared dependency")
    path = Path(__file__).resolve().parents[2] / ".github/workflows/release.yml"
    return yaml.load(path.read_text(), Loader=yaml.BaseLoader)


def test_release_checks_and_packages_share_the_immutable_selected_source() -> None:
    jobs = release_workflow()["jobs"]
    assert jobs["checks"]["needs"] == "source"
    assert jobs["checks"]["uses"] == "./.github/workflows/ci.yml"
    assert jobs["linux"]["needs"] == "checks"
    assert jobs["clean-install"]["needs"] == "linux"
    for name in ("source", "checks", "linux", "clean-install"):
        assert "if" not in jobs[name], f"{name} must not bypass failed prerequisite gates"
        assert "continue-on-error" not in jobs[name]
    [checkout] = [step for step in jobs["source"]["steps"] if "checkout@" in step.get("uses", "")]
    assert checkout["with"]["ref"] == (
        "${{ inputs.tag && format('refs/tags/{0}', inputs.tag) || github.ref }}"
    )
    assert checkout["with"]["submodules"] == "recursive"
    [guard] = [step for step in jobs["source"]["steps"] if "run" in step]
    assert guard["env"] == {
        "ZOC_RELEASE_TAG": "${{ inputs.tag || github.ref_name }}",
        "ZOC_VALIDATION_COMMIT": "${{ github.sha }}",
    }
    [retained] = [
        step for step in jobs["source"]["steps"] if "upload-artifact@" in step.get("uses", "")
    ]
    assert retained["if"] == "always()"
    assert retained["with"]["path"] == "dist/ci-evidence/"
    assert retained["with"]["retention-days"] == "30"
    for name in ("linux", "clean-install"):
        [checkout] = [step for step in jobs[name]["steps"] if "checkout@" in step.get("uses", "")]
        assert checkout["with"]["ref"] == "${{ github.sha }}"
        assert checkout["with"]["fetch-depth"] == "0"
    package_artifact = (
        "fresh-linux-release-${{ matrix.backend }}-${{ github.run_id }}-${{ github.run_attempt }}"
    )
    assert any(
        entry.get("with", {}).get("name") == package_artifact for entry in jobs["linux"]["steps"]
    )
    provenance = (
        "linux-release-provenance-${{ matrix.backend }}-${{ github.run_id }}-${{ github.run_attempt }}"
    )
    [manifest_upload] = [
        step for step in jobs["linux"]["steps"] if step.get("with", {}).get("name") == provenance
    ]
    steps = jobs["linux"]["steps"]
    assert steps[steps.index(manifest_upload) - 1]["run"] == (
        "python3 scripts/verify_linux_packages.py"
    )
    assert manifest_upload["with"]["path"] == "dist/installers/PROVENANCE.json"
    [download] = [
        entry
        for entry in jobs["clean-install"]["steps"]
        if "download-artifact@" in entry.get("uses", "")
    ]
    assert download["with"]["name"] == package_artifact
    [package_schema_check] = [
        step["run"] for step in jobs["linux"]["steps"] if "generate_ts.py" in step.get("run", "")
    ]
    assert (
        "uv run --no-sync python packages/shared-types/scripts/generate_ts.py --check"
        in package_schema_check
    )

    yaml = pytest.importorskip("yaml")
    ci = Path(__file__).resolve().parents[2] / ".github/workflows/ci.yml"
    checks = yaml.load(ci.read_text(), Loader=yaml.BaseLoader)["jobs"]
    for job in checks.values():
        assert "if" not in job and "continue-on-error" not in job
        [checkout] = [step for step in job["steps"] if "checkout@" in step.get("uses", "")]
        # Checkout's default is the caller's event commit; overrides must retain it.
        assert checkout["with"].get("ref", "${{ github.sha }}") == "${{ github.sha }}"
        assert checkout["with"]["submodules"] == "recursive"
    run_steps = [step for job in checks.values() for step in job["steps"] if "run" in step]
    for command in (
        "pnpm lint", "pnpm typecheck", "pnpm lint:suppressions", "pnpm traceability",
        "pnpm --filter @zoc-studio/frontend test",
        "pnpm --filter @zoc-studio/frontend test:perf",
        "pnpm --filter @zoc-studio/agent-runtime test", "scripts/check_bundle.py",
        "scripts/deps_policy.py", "generate_ts.py --check", "ruff check", "mypy",
        "pytest", "cargo fmt --all -- --check", "cargo clippy --workspace",
        "cargo test --workspace --locked",
        "integration_linux_secret_service_reopens_credentials",
        "integration_linux_bubblewrap_enforces_required_isolation",
        "integration_linux_language_server_pinned_read_only_mount",
        "integration_linux_task_command_resources",
    ):
        required_steps = [
            step for step in run_steps
            if re.search(re.escape(command) + r"(?=\s|$)", step["run"])
        ]
        assert required_steps, f"The release must retain the {command} gate"
        assert all("if" not in step and "continue-on-error" not in step for step in required_steps)


@pytest.mark.parametrize("fault", [None, "revision", "tag", "dirty"])
def test_release_source_guard_refuses_checks_for_another_revision(
    tmp_path: Path, fault: str | None
) -> None:
    root = tmp_path / "source"
    (root / "scripts").mkdir(parents=True)
    source = Path(__file__).resolve().parents[1] / "release_manifest.py"
    (root / "scripts/release_manifest.py").write_bytes(source.read_bytes())
    (root / "VERSION").write_text("1.0.0\n")

    def git(*arguments: str) -> str:
        return subprocess.check_output(
            ["git", "-c", "core.fsmonitor=false", *arguments], cwd=root, text=True,
            stderr=subprocess.PIPE,
        ).strip()

    git("init")
    git("add", ".")
    git("-c", "user.name=Release fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "source")
    git("tag", "v1.0.0")
    commit = git("rev-parse", "HEAD")
    if fault == "dirty":
        (root / "changed.txt").write_text("untested source\n")
    [guard] = [step for step in release_workflow()["jobs"]["source"]["steps"] if "run" in step]
    result = subprocess.run(
        ["bash", "--noprofile", "--norc", "-e", "-o", "pipefail", "-c", guard["run"]],
        cwd=root,
        env={
            **os.environ,
            "PYTHONDONTWRITEBYTECODE": "1",
            "ZOC_RELEASE_TAG": "v0.9.0" if fault == "tag" else "v1.0.0",
            "ZOC_VALIDATION_COMMIT": "0" * 40 if fault == "revision" else commit,
        },
        text=True, capture_output=True, timeout=10,
    )
    assert (result.returncode == 0) == (fault is None), result.stderr
    if fault == "revision":
        assert "Dispatch this workflow from the selected release tag" in result.stderr
    elif fault == "tag":
        assert "must match the checkout's VERSION" in result.stderr
    elif fault == "dirty":
        assert "clean checkout" in result.stderr


def test_tar_payload_checks_exact_executable_bytes_and_missing_sidecars() -> None:
    payload = io.BytesIO()
    with tarfile.open(fileobj=payload, mode="w") as archive:
        entry = tarfile.TarInfo("usr/bin/runtime")
        entry.mode = 0o755
        entry.size = 6
        archive.addfile(entry, io.BytesIO(b"tested"))
    expected = {"runtime": hashlib.sha256(b"tested").hexdigest()}
    verify_entries(tar_entries(io.BytesIO(payload.getvalue())), expected)
    with pytest.raises(ValueError, match="differ"):
        verify_entries(tar_entries(io.BytesIO(payload.getvalue())), {"runtime": "0" * 64})
    with pytest.raises(ValueError, match="missing"):
        verify_entries(
            tar_entries(io.BytesIO(payload.getvalue())), {**expected, "engine": "0" * 64}
        )
    with pytest.raises(ValueError, match="duplicate"):
        verify_entries(iter([("usr/bin/runtime", 0, None)]), expected)


def newc(name: str, payload: bytes, mode: int = stat.S_IFREG | 0o755) -> bytes:
    raw_name = name.encode() + b"\0"
    fields = [1, mode, 0, 0, 1, 0, len(payload), 0, 0, 0, 0, len(raw_name), 0]
    header = b"070701" + "".join(f"{field:08x}" for field in fields).encode()
    return (
        header
        + raw_name
        + b"\0" * (-(110 + len(raw_name)) % 4)
        + payload
        + b"\0" * (-len(payload) % 4)
    )


def test_cpio_stream_verifies_content_and_rejects_truncation() -> None:
    payload = newc("./usr/bin/runtime", b"tested") + newc("TRAILER!!!", b"")
    verify_entries(
        cpio_entries(io.BytesIO(payload)), {"runtime": hashlib.sha256(b"tested").hexdigest()}
    )
    with pytest.raises(ValueError, match="Truncated"):
        list(cpio_entries(io.BytesIO(payload[:-20])))
    with pytest.raises(ValueError, match="archive path"):
        safe_name("../../credentials")


def test_smoke_environment_does_not_inherit_credentials_or_toolchain(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setenv("AWS_SECRET_ACCESS_KEY", "must-not-inherit")
    monkeypatch.setenv("NODE_OPTIONS", "must-not-inherit")
    env = isolated_environment(tmp_path / "home", tmp_path / "repo")
    assert "AWS_SECRET_ACCESS_KEY" not in env and "NODE_OPTIONS" not in env
    assert env["HOME"] == str(tmp_path / "home")
    assert env["PATH"] == "/usr/bin:/bin" and env["ZOC_OFFLINE"] == "1"


@pytest.mark.skipif(os.name != "posix", reason="selector pipe checks run on Linux")
def test_port_announcement_timeout_and_cleanup_need_no_socket() -> None:
    process = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(30)"],
        stdout=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        with pytest.raises(RuntimeError, match="timed out"):
            announced_port(process, "PORT=", timeout=0.1)
    finally:
        stop_process(process)
    assert process.poll() is not None


@pytest.mark.skipif(os.name != "posix", reason="selector pipe checks run on Linux")
def test_port_announcement_uses_protocol_and_rejects_zero() -> None:
    for value, valid in (("38491", True), ("0", False)):
        process = subprocess.Popen(
            [sys.executable, "-c", f"print('PORT={value}', flush=True)"],
            stdout=subprocess.PIPE,
            start_new_session=True,
        )
        try:
            if valid:
                assert announced_port(process, "PORT=", timeout=1) == 38491
            else:
                with pytest.raises(RuntimeError, match="invalid port"):
                    announced_port(process, "PORT=", timeout=1)
        finally:
            stop_process(process)


@pytest.mark.parametrize(
    "name",
    [
        "/usr/bin/runtime",
        "../runtime",
        "usr/../runtime",
        "usr//bin/runtime",
        "usr/./bin/runtime",
        "usr\\bin\\runtime",
        "runtime\nsecond",
    ],
)
def test_archive_paths_do_not_normalize_unsafe_names(name: str) -> None:
    with pytest.raises(ValueError, match="archive path"):
        safe_name(name)


def test_tar_refuses_links_duplicates_and_non_directory_ancestors() -> None:
    payload = io.BytesIO()
    with tarfile.open(fileobj=payload, mode="w") as archive:
        entry = tarfile.TarInfo("usr/bin")
        entry.type = tarfile.SYMTYPE
        entry.linkname = "/tmp/elsewhere"
        archive.addfile(entry)
    with pytest.raises(ValueError, match="link"):
        list(tar_entries(io.BytesIO(payload.getvalue())))
    sha = hashlib.sha256(b"tested").hexdigest()
    entries = [("usr/bin/runtime", stat.S_IFREG | 0o755, sha)] * 2
    with pytest.raises(ValueError, match="Duplicate"):
        verify_entries(iter(entries), {"runtime": sha})
    for entries in (
        [("usr/bin", stat.S_IFREG | 0o644, sha), ("usr/bin/runtime", stat.S_IFREG | 0o755, sha)],
        [("usr/bin/runtime", stat.S_IFREG | 0o755, sha), ("usr/bin", stat.S_IFREG | 0o644, sha)],
    ):
        with pytest.raises(ValueError, match="ancestor"):
            verify_entries(iter(entries), {"runtime": sha})


def test_tar_metadata_is_bounded_before_decoder_allocates_the_declared_size() -> None:
    entry = tarfile.TarInfo("pax-header")
    entry.type = tarfile.XHDTYPE
    entry.size = 100_000_000
    payload = entry.tobuf(format=tarfile.USTAR_FORMAT)
    with pytest.raises(ValueError, match="metadata byte budget"):
        list(tar_entries(io.BytesIO(payload)))


def test_portable_binaries_share_the_expected_application_root() -> None:
    sha = hashlib.sha256(b"tested").hexdigest()
    entries = [
        ("zoc-studio-1.0.0/bin/runtime", stat.S_IFREG | 0o755, sha),
        ("old-version/bin/engine", stat.S_IFREG | 0o755, sha),
    ]
    with pytest.raises(ValueError, match="roots"):
        verify_entries(
            iter(entries),
            {"runtime": sha, "engine": sha},
            portable=True,
            portable_root="zoc-studio-1.0.0",
        )


def test_cpio_accepts_short_reads_and_rejects_links_crc_and_hidden_trailing_data() -> None:
    class ShortReads(io.BytesIO):
        def read(self, size: int = -1) -> bytes:
            return super().read(min(size, 3))

    payload = newc("./usr/bin/runtime", b"tested") + newc("TRAILER!!!", b"")
    entries = list(cpio_entries(ShortReads(payload)))
    assert entries == [
        ("usr/bin/runtime", stat.S_IFREG | 0o755, hashlib.sha256(b"tested").hexdigest())
    ]
    for invalid, match in (
        (b"070702" + payload[6:], "format"),
        (payload[:38] + b"00000002" + payload[46:], "hard-linked"),
        (newc("usr/bin", b"/tmp", stat.S_IFLNK | 0o755) + newc("TRAILER!!!", b""), "link"),
        (payload + b"hidden", "after cpio trailer"),
    ):
        with pytest.raises(ValueError, match=match):
            list(cpio_entries(io.BytesIO(invalid)))


def rewrite_sums(out: Path) -> None:
    (out / "SHA256SUMS").write_text(
        "".join(
            f"{release_manifest.digest(path)}  {path.relative_to(out).as_posix()}\n"
            for path in sorted(out.rglob("*"))
            if path.is_file() and path.name != "SHA256SUMS"
        )
    )


@pytest.mark.parametrize(
    "kind",
    [
        "empty-checksums",
        "missing-checksum",
        "duplicate-checksum",
        "empty-assets",
        "duplicate-executable",
        "invalid-native-hash",
        "wrong-size",
        "missing-lock",
        "symlink",
    ],
)
def test_release_verifier_refuses_incomplete_or_ambiguous_evidence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    root, out = fixture(tmp_path, monkeypatch)
    release_manifest.generate(root, out)
    monkeypatch.setattr(
        verify_linux_packages,
        "verify_package",
        lambda *_args, **_kwargs: pytest.fail("Invalid evidence must fail before opening packages"),
    )
    if kind in {"empty-checksums", "missing-checksum", "duplicate-checksum"}:
        sums = out / "SHA256SUMS"
        lines = sums.read_text().splitlines()
        sums.write_text(
            ""
            if kind == "empty-checksums"
            else "\n".join(lines[1:] if kind == "missing-checksum" else [*lines, lines[0]]) + "\n"
        )
    elif kind == "symlink":
        path = out / "dependency-locks/uv.lock"
        external = tmp_path / "external-lock"
        external.write_bytes(path.read_bytes())
        path.unlink()
        path.symlink_to(external)
    else:
        path = out / "PROVENANCE.json"
        manifest = json.loads(path.read_text())
        if kind == "empty-assets":
            manifest["assets"] = []
        elif kind == "duplicate-executable":
            manifest["executables"].append(manifest["executables"][0])
        elif kind == "invalid-native-hash":
            del manifest["nativeDesktopSha256"]["rpm"]
        elif kind == "wrong-size":
            manifest["assets"][0]["bytes"] += 1
        else:
            manifest["dependencies"].pop()
        path.write_text(json.dumps(manifest))
        rewrite_sums(out)
    with pytest.raises(ValueError):
        verify_linux_packages.verify(out)


def test_complete_evidence_is_checked_before_verifying_all_three_packages(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, out = fixture(tmp_path, monkeypatch)
    manifest = release_manifest.generate(root, out)
    checked = {}

    def record(path, expected, version, *, native_desktop):
        assert version == "1.0.0"
        assert set(expected) == {"zoc-studio", "runtime", "engine"}
        assert native_desktop == manifest["nativeDesktopSha256"]
        checked[release_manifest.asset_format(path.name)] = expected["zoc-studio"]

    monkeypatch.setattr(
        verify_linux_packages,
        "verify_package",
        record,
    )
    verify_linux_packages.verify(out)
    assert checked == {
        ".deb": manifest["nativeDesktopSha256"]["deb"],
        ".rpm": manifest["nativeDesktopSha256"]["rpm"],
        ".tar.gz": release_manifest.digest(root / "target/release/zoc-studio"),
    }


def test_portable_package_rederives_native_hashes_from_linked_bytes(tmp_path: Path) -> None:
    linked = b"ELF" + release_manifest.TAURI_BUNDLE_MARKER + b"desktop"
    package = tmp_path / "zoc.tar.gz"
    with tarfile.open(package, "w:gz") as archive:
        member = tarfile.TarInfo("zoc-studio-1.0.0/bin/zoc-studio")
        member.mode = 0o755
        member.size = len(linked)
        archive.addfile(member, io.BytesIO(linked))
    expected = {"zoc-studio": hashlib.sha256(linked).hexdigest()}
    stamped = {
        fmt: hashlib.sha256(linked.replace(release_manifest.TAURI_BUNDLE_MARKER, marker)).hexdigest()
        for fmt, marker in release_manifest.NATIVE_BUNDLE_MARKERS.items()
    }
    verify_linux_packages.verify_package(package, expected, "1.0.0", native_desktop=stamped)
    with pytest.raises(ValueError, match="Tauri format stamping"):
        verify_linux_packages.verify_package(
            package, expected, "1.0.0", native_desktop={**stamped, "rpm": "f" * 64}
        )


@pytest.mark.parametrize("field", ["systemDependencies", "rpmSystemDependencies"])
def test_vulkan_release_refuses_missing_loader_evidence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, field: str
) -> None:
    root, out = fixture(tmp_path, monkeypatch)
    monkeypatch.setenv("ZOC_LLAMACPP_GPU", "vulkan")
    manifest = release_manifest.generate(root, out)
    assert "libgtk-3-0" in manifest["systemDependencies"]
    assert "libvulkan1" in manifest["systemDependencies"]
    assert "vulkan-loader" in manifest["rpmSystemDependencies"]
    manifest[field] = []
    (out / "PROVENANCE.json").write_text(json.dumps(manifest))
    rewrite_sums(out)
    with pytest.raises(ValueError, match="missing its package loader dependencies"):
        verify_linux_packages.verify(out)


@pytest.mark.parametrize(
    "kind, fields, valid",
    [
        ("deb", "libgtk-3-0, libvulkan1 (>= 1.3)", True),
        ("deb", "libgtk-3-0, libvulkan1 | unrelated", False),
        ("rpm", "webkit2gtk4.1\nvulkan-loader\n", True),
        ("rpm", "webkit2gtk4.1\nunrelated-vulkan-loader\n", False),
    ],
)
def test_verifier_checks_the_actual_package_vulkan_loader_dependency(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str, fields: str, valid: bool
) -> None:
    process = subprocess.Popen(
        [sys.executable, "-c", "import sys; print(sys.argv[1])", fields], stdout=subprocess.PIPE
    )
    monkeypatch.setattr(verify_linux_packages.subprocess, "Popen", lambda *args, **kwargs: process)
    package = tmp_path / f"zoc.{kind}"
    if valid:
        verify_linux_packages.verify_vulkan_loader(package, kind)
    else:
        with pytest.raises(ValueError, match="does not require the Vulkan loader"):
            verify_linux_packages.verify_vulkan_loader(package, kind)


def test_decoder_timeout_and_failure_are_bounded_and_reaped(
    monkeypatch: pytest.MonkeyPatch, tmp_path: Path
) -> None:
    process = subprocess.Popen(
        [sys.executable, "-c", "import time; time.sleep(30)"],
        stdout=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        assert process.stdout is not None
        reader = verify_linux_packages.BoundedReader(process.stdout, timeout=0.05)
        try:
            with pytest.raises(ValueError, match="timed out"):
                reader.read(1)
        finally:
            reader.close()
    finally:
        stop_process(process)
    process = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import sys,time; sys.stdout.write('invalid tar'); sys.stdout.flush(); time.sleep(30)",
        ],
        stdout=subprocess.PIPE,
    )
    monkeypatch.setattr(
        verify_linux_packages.subprocess, "Popen", lambda *_args, **_kwargs: process
    )
    monkeypatch.setattr(
        verify_linux_packages,
        "tar_entries",
        lambda _handle: (_ for _ in ()).throw(ValueError("decoder failure")),
    )
    with pytest.raises(ValueError, match="decoder failure"):
        verify_linux_packages.verify_package(tmp_path / "release.deb", {"runtime": "a" * 64})
    assert process.poll() is not None and process.stdout is not None and process.stdout.closed


def test_smoke_startup_output_budget_counts_processed_noise_lines() -> None:
    process = subprocess.Popen(
        [
            sys.executable,
            "-c",
            "import sys; sys.stdout.write(('noise'*20+'\\n')*1000+'PORT=38491\\n'); sys.stdout.flush()",
        ],
        stdout=subprocess.PIPE,
        start_new_session=True,
    )
    try:
        with pytest.raises(RuntimeError, match="output budget"):
            announced_port(process, "PORT=", timeout=1)
    finally:
        stop_process(process)


def test_probe_output_is_bounded_without_sockets(tmp_path: Path) -> None:
    env = isolated_environment(tmp_path / "home", tmp_path / "repo")
    with pytest.raises(RuntimeError, match="output budget"):
        installed_app_smoke.run_probe([sys.executable, "-c", "print('x'*100000, flush=True)"], env)


def test_health_disallows_redirects_and_limits_response_bytes(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    with pytest.raises(RuntimeError, match="redirect"):
        installed_app_smoke.NoRedirect().redirect_request(
            None, None, 302, "found", {}, "https://example.com"
        )
    headers = Message()
    headers["Content-Type"] = "application/json"

    class Response(io.BytesIO):
        status = 200

    response = Response(b"x" * 262145)
    response.headers = headers
    seen = []

    def opener(*handlers: object) -> SimpleNamespace:
        assert any(isinstance(handler, installed_app_smoke.NoRedirect) for handler in handlers)
        return SimpleNamespace(
            open=lambda request, timeout: seen.append((request, timeout)) or response
        )

    monkeypatch.setattr(installed_app_smoke.urllib.request, "build_opener", opener)
    with pytest.raises(RuntimeError, match="byte budget"):
        installed_app_smoke.get_json(1234, "/health", "private-token")
    assert seen[0][0].get_header("Authorization") == "Bearer private-token"
    with pytest.raises(ValueError):
        installed_app_smoke.get_json(1234, "//example.com")


def test_cleanup_attempts_every_process_even_when_one_teardown_fails(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    seen = []

    def stop(process: object) -> None:
        seen.append(process)
        if process == "failed":
            raise subprocess.TimeoutExpired("failed", 5)

    monkeypatch.setattr(installed_app_smoke, "stop_process", stop)
    with pytest.raises(RuntimeError, match="1 process"):
        installed_app_smoke.cleanup_processes(["first", "failed", "last"])
    assert seen == ["last", "failed", "first"]


def test_descendant_discovery_tracks_separate_sessions_and_ignores_pid_reuse(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    for pid, parent, start in ((10, 1, "100"), (11, 10, "101"), (12, 11, "102"), (20, 1, "200")):
        directory = tmp_path / str(pid)
        directory.mkdir()
        fields = ["S", str(parent), *("0" for _ in range(17)), start]
        (directory / "stat").write_text(f"{pid} (fixture process) " + " ".join(fields))
    assert installed_app_smoke.descendants(10, tmp_path) == {11: "101", 12: "102"}
    signals = []
    monkeypatch.setattr(
        installed_app_smoke, "process_identity", lambda pid: (1, "101" if pid == 11 else "reused")
    )
    monkeypatch.setattr(installed_app_smoke.os, "kill", lambda pid, sig: signals.append((pid, sig)))
    installed_app_smoke.signal_descendants(
        {11: "101", 12: "102"}, installed_app_smoke.signal.SIGTERM
    )
    assert signals == [(11, installed_app_smoke.signal.SIGTERM)]


def test_teardown_closes_pipes_even_if_process_cannot_be_reaped(
    monkeypatch: pytest.MonkeyPatch,
) -> None:
    stdout, stderr = io.BytesIO(), io.BytesIO()

    def wait(*, timeout: float) -> None:
        raise subprocess.TimeoutExpired("fixture", timeout)

    process = SimpleNamespace(
        pid=999999, stdout=stdout, stderr=stderr, poll=lambda: None, wait=wait
    )
    monkeypatch.setattr(installed_app_smoke, "descendants", lambda _pid: {})
    monkeypatch.setattr(installed_app_smoke.os, "killpg", lambda *_args: None)
    with pytest.raises(subprocess.TimeoutExpired):
        stop_process(process)
    assert stdout.closed and stderr.closed


@pytest.mark.parametrize("kind", ["valid", "tampered", "symlink", "duplicate", "deb", "rpm", "portable"])
def test_installed_preflight_binds_every_binary_to_release_bytes(tmp_path: Path, kind: str) -> None:
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    records = []
    for name in (
        "zoc-studio",
        "zoc-studio-agent",
        "zoc-studio-agent-runtime",
        "zoc-studio-hotpath",
        "llama-server",
    ):
        path = bin_dir / name
        path.write_bytes(f"tested {name}".encode())
        path.chmod(0o755)
        records.append(
            {"name": name, "bytes": path.stat().st_size, "sha256": release_manifest.digest(path)}
        )
    if kind == "tampered":
        (bin_dir / "zoc-studio-agent-runtime").write_bytes(b"stale installed runtime")
    elif kind == "symlink":
        (bin_dir / "llama-server").rename(tmp_path / "external-engine")
        (bin_dir / "llama-server").symlink_to(tmp_path / "external-engine")
    elif kind == "duplicate":
        records[-1] = records[0]
    provenance = tmp_path / "PROVENANCE.json"
    manifest: dict = {"executables": records}
    if kind in {"deb", "rpm", "portable"}:
        manifest["nativeDesktopSha256"] = {
            fmt: hashlib.sha256(marker).hexdigest()
            for fmt, marker in release_manifest.NATIVE_BUNDLE_MARKERS.items()
        }
        if kind != "portable":
            (bin_dir / "zoc-studio").write_bytes(release_manifest.NATIVE_BUNDLE_MARKERS[kind])
        [desktop] = [record for record in records if record["name"] == "zoc-studio"]
        if kind != "portable":
            desktop["bytes"] = len(release_manifest.TAURI_BUNDLE_MARKER)
    provenance.write_text(json.dumps(manifest))
    if kind in {"deb", "rpm", "portable"}:
        installed_app_smoke.verify_installed_binaries(bin_dir, provenance, kind)
        wrong_format = "rpm" if kind == "deb" else "deb"
        with pytest.raises(RuntimeError, match="zoc-studio"):
            installed_app_smoke.verify_installed_binaries(bin_dir, provenance, wrong_format)
    elif kind == "valid":
        installed_app_smoke.verify_installed_binaries(bin_dir, provenance)
    else:
        with pytest.raises((ValueError, RuntimeError)):
            installed_app_smoke.verify_installed_binaries(bin_dir, provenance)
