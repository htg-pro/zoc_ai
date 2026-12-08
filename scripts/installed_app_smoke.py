#!/usr/bin/env python3
"""Exercise installed Linux sidecars in CI with a private home and bounded waits.

This needs unrestricted localhost sockets. Process launch and protocol health are
smoke checks; imported-model inference and desktop UI workflows remain separate gates.
"""

from __future__ import annotations

import argparse
import contextlib
import json
import os
import secrets
import selectors
import signal
import subprocess
import sys
import tempfile
import time
import urllib.request
from pathlib import Path
from typing import Any

from release_manifest import ROOT, digest, installed_executables, regular_file
from verify_linux_packages import checked_json


def isolated_environment(home: Path, workspace: Path) -> dict[str, str]:
    for directory in (home, home / "config", home / "data", home / "cache", workspace):
        directory.mkdir(parents=True, exist_ok=True)
    return {
        "PATH": "/usr/bin:/bin",
        "HOME": str(home),
        "XDG_CONFIG_HOME": str(home / "config"),
        "XDG_DATA_HOME": str(home / "data"),
        "XDG_CACHE_HOME": str(home / "cache"),
        "LANG": "C.UTF-8",
        "ZOC_STUDIO_WORKSPACE": str(workspace),
        "ZOC_OFFLINE": "1",
        "ZOC_STUDIO_LAZY_INDEX": "1",
    }


def process_identity(pid: int, proc_root: Path = Path("/proc")) -> tuple[int, str] | None:
    try:
        fields = (proc_root / str(pid) / "stat").read_text()[:4096].rsplit(") ", 1)[1].split()
        return int(fields[1]), fields[19]
    except (OSError, ValueError, IndexError):
        return None


def descendants(pid: int, proc_root: Path = Path("/proc")) -> dict[int, str]:
    """Track native sidecars that start separate sessions below the desktop."""
    table = {}
    for path in proc_root.iterdir():
        if path.name.isdigit() and (identity := process_identity(int(path.name), proc_root)):
            table[int(path.name)] = identity
    result: dict[int, str] = {}
    parents = {pid}
    while True:
        children = {
            child
            for child, (parent, _) in table.items()
            if parent in parents and child not in parents
        }
        if not children:
            return result
        result.update({child: table[child][1] for child in children})
        parents.update(children)


def signal_descendants(tracked: dict[int, str], sig: signal.Signals) -> None:
    for pid, start in tracked.items():
        identity = process_identity(pid)
        if identity is not None and identity[1] == start:
            with contextlib.suppress(ProcessLookupError):
                os.kill(pid, sig)


def stop_process(process: subprocess.Popen[bytes]) -> None:
    running = process.poll() is None
    tracked = descendants(process.pid) if running and Path("/proc").is_dir() else {}
    signal_descendants(tracked, signal.SIGTERM)
    if running:
        with contextlib.suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
    try:
        try:
            process.wait(timeout=5)
        except subprocess.TimeoutExpired:
            with contextlib.suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            process.wait(timeout=5)
    finally:
        # PID start times prevent signalling an unrelated process after PID reuse.
        signal_descendants(tracked, signal.SIGKILL)
        for pipe in (process.stdout, process.stderr):
            if pipe is not None:
                pipe.close()


def announced_port(process: subprocess.Popen[bytes], prefix: str, timeout: float = 30) -> int:
    assert process.stdout is not None
    deadline = time.monotonic() + timeout
    pending = b""
    total = 0
    with selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        while time.monotonic() < deadline:
            for key, _ in selector.select(timeout=min(0.2, max(0, deadline - time.monotonic()))):
                block = os.read(key.fd, 4096)
                if not block:
                    raise RuntimeError(f"Installed process exited before announcing {prefix}")
                pending += block
                total += len(block)
                if total > 65536:
                    raise RuntimeError("Installed process exceeded its startup output budget")
                while b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    text = line.decode("utf-8", errors="replace").strip()
                    if text.startswith(prefix):
                        value = text[len(prefix) :]
                        if value.isdigit() and 0 < int(value) < 65536:
                            return int(value)
                        raise RuntimeError("Installed process announced an invalid port")
    raise RuntimeError(f"Installed process startup timed out after {timeout:g}s")


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(
        self, req: Any, fp: Any, code: int, msg: str, headers: Any, newurl: str
    ) -> None:
        raise RuntimeError("Installed sidecar health requests must not redirect")


def get_json(port: int, path: str, token: str | None = None) -> Any:
    if (
        type(port) is not int
        or not 0 < port < 65536
        or not path.startswith("/")
        or path.startswith("//")
        or any(ord(char) < 32 for char in path)
    ):
        raise ValueError("Invalid installed sidecar health endpoint")
    request = urllib.request.Request(f"http://127.0.0.1:{port}{path}")
    if token:
        request.add_header("Authorization", f"Bearer {token}")
    # Do not inherit CI proxy settings or forward a token through a proxy.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}), NoRedirect())
    with opener.open(request, timeout=5) as response:
        if response.status != 200 or response.headers.get_content_type() != "application/json":
            raise RuntimeError("Installed sidecar returned an invalid health response")
        payload = response.read(262145)
        if len(payload) > 262144:
            raise RuntimeError("Installed sidecar health response exceeded its byte budget")
        return json.loads(payload)


def run_probe(command: list[str], env: dict[str, str], timeout: float = 15) -> None:
    """A CLI version/help probe must not accumulate unbounded captured output."""
    process = subprocess.Popen(
        command, env=env, stdout=subprocess.PIPE, stderr=subprocess.STDOUT, start_new_session=True
    )
    deadline = time.monotonic() + timeout
    total = 0
    try:
        assert process.stdout is not None
        with selectors.DefaultSelector() as selector:
            selector.register(process.stdout, selectors.EVENT_READ)
            while True:
                remaining = deadline - time.monotonic()
                if remaining <= 0 or not selector.select(remaining):
                    raise RuntimeError("Installed executable probe timed out")
                block = os.read(process.stdout.fileno(), 4096)
                if not block:
                    break
                total += len(block)
                if total > 65536:
                    raise RuntimeError("Installed executable probe exceeded its output budget")
        if process.wait(timeout=max(0.001, deadline - time.monotonic())):
            raise RuntimeError(f"Installed executable probe failed: {Path(command[0]).name}")
    finally:
        stop_process(process)


def cleanup_processes(processes: list[subprocess.Popen[bytes]]) -> None:
    errors = []
    for process in reversed(processes):
        try:
            stop_process(process)
        except (OSError, subprocess.TimeoutExpired) as error:
            errors.append(error)
    if errors:
        raise RuntimeError(
            f"Installed smoke cleanup failed for {len(errors)} process(es)"
        ) from errors[0]


def verify_installed_binaries(bin_dir: Path, provenance: Path, fmt: str = "deb") -> None:
    names = (
        "zoc-studio",
        "zoc-studio-agent",
        "zoc-studio-agent-runtime",
        "zoc-studio-hotpath",
        "llama-server",
    )
    manifest = checked_json(provenance)
    records = installed_executables(manifest, fmt) if isinstance(manifest, dict) else []
    if len(records) != len(names):
        raise ValueError("Installed smoke requires exact release executable provenance")
    remaining = set(names)
    for record in records:
        if (
            not isinstance(record, dict)
            or not isinstance(record.get("name"), str)
            or record["name"] not in remaining
        ):
            raise ValueError("Installed executable provenance contains unknown or duplicate names")
        name = record["name"]
        remaining.remove(name)
        path = bin_dir / name
        regular_file(path)
        if (
            not os.access(path, os.X_OK)
            or path.stat().st_size != record.get("bytes")
            or digest(path) != record.get("sha256")
        ):
            raise RuntimeError(f"Installed executable differs from the verified release: {name}")


def display_number(xvfb: subprocess.Popen[bytes]) -> str:
    assert xvfb.stdout is not None
    with selectors.DefaultSelector() as selector:
        selector.register(xvfb.stdout, selectors.EVENT_READ)
        if not selector.select(10):
            raise RuntimeError("Private Xvfb display did not start")
        raw = os.read(xvfb.stdout.fileno(), 64).strip()
    if not raw.isdigit() or int(raw) > 65535:
        raise RuntimeError("Xvfb announced an invalid private display")
    return ":" + raw.decode()


def smoke(
    bin_dir: Path, desktop: bool, provenance: Path, *, fmt: str = "deb", isolated_display: bool = False
) -> dict[str, Any]:
    verify_installed_binaries(bin_dir, provenance, fmt)
    with tempfile.TemporaryDirectory(prefix="zoc-installed-smoke-") as temporary:
        root = Path(temporary)
        env = isolated_environment(root / "home", root / "fixture")
        (root / "fixture/example.ts").write_text("export const answer = 42;\n")
        run_probe([str(bin_dir / "llama-server"), "--version"], env)
        run_probe([str(bin_dir / "zoc-studio-agent"), "--help"], env)
        processes: list[subprocess.Popen[bytes]] = []
        try:
            gateway_token = secrets.token_hex(32)
            runtime_token = secrets.token_hex(32)
            gateway = subprocess.Popen(
                [str(bin_dir / "zoc-studio-agent"), "--lazy-index"],
                env={**env, "ZOC_STUDIO_GATEWAY_TOKEN": gateway_token},
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            processes.append(gateway)
            gateway_port = announced_port(gateway, "ZOC_STUDIO_AGENT_PORT=")
            gateway_health = get_json(gateway_port, "/health")
            if gateway_health["status"] != "ok":
                raise RuntimeError("Installed workspace service did not pass health")
            runtime = subprocess.Popen(
                [str(bin_dir / "zoc-studio-agent-runtime")],
                env={
                    **env,
                    "ZOC_RUNTIME_TOKEN": runtime_token,
                    "ZOC_WORKSPACE_SERVICES_URL": f"http://127.0.0.1:{gateway_port}",
                    "ZOC_STUDIO_GATEWAY_TOKEN": gateway_token,
                },
                stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL,
                start_new_session=True,
            )
            processes.append(runtime)
            runtime_port = announced_port(runtime, "ZOC_RUNTIME_PORT=")
            runtime_health = get_json(runtime_port, "/health")
            if runtime_health != {"status": "ok", "service": "agent-runtime"}:
                raise RuntimeError("Installed canonical runtime did not pass health")
            capabilities = get_json(runtime_port, "/v1/capabilities", runtime_token)
            if (
                not isinstance(capabilities, dict)
                or capabilities.get("status") != "ready"
                or not isinstance(capabilities.get("supportedActions"), list)
                or "chat.submit" not in capabilities["supportedActions"]
            ):
                raise RuntimeError("Installed canonical runtime did not report chat submission")
            observations = {
                "workspaceService": gateway_health["status"],
                "runtime": runtime_health,
                "supportedActions": capabilities["supportedActions"],
                "desktopUptimeMs": None,
            }
            print("Installed workspace service and canonical runtime passed protocol health.")
            if desktop:
                # Xvfb is a CI dependency, never a runtime dependency of the package.
                command = ["/usr/bin/xvfb-run", "-a", str(bin_dir / "zoc-studio")]
                xvfb = None
                if isolated_display:
                    # The clean container owns its network namespace and private /tmp.
                    # A standalone host keeps xvfb-run's Xauthority cookie handling.
                    xvfb = subprocess.Popen(
                        [
                            "/usr/bin/Xvfb",
                            "-displayfd",
                            "1",
                            "-screen",
                            "0",
                            "1440x1000x24",
                            "-nolisten",
                            "tcp",
                        ],
                        env=env,
                        stdout=subprocess.PIPE,
                        stderr=subprocess.DEVNULL,
                        start_new_session=True,
                    )
                    processes.append(xvfb)
                    env["DISPLAY"] = display_number(xvfb)
                    command = [str(bin_dir / "zoc-studio")]
                started = time.monotonic_ns()
                application = subprocess.Popen(
                    command,
                    env=env,
                    stdout=subprocess.DEVNULL,
                    stderr=subprocess.DEVNULL,
                    start_new_session=True,
                )
                processes.append(application)
                try:
                    code = application.wait(timeout=10)
                except subprocess.TimeoutExpired:
                    if xvfb is not None and xvfb.poll() is not None:
                        raise RuntimeError(
                            "Private display exited during desktop startup"
                        ) from None
                    observations["desktopUptimeMs"] = (time.monotonic_ns() - started) // 1_000_000
                    print(
                        "Installed desktop stayed running under Xvfb; UI workflows remain unqualified."
                    )
                else:
                    raise RuntimeError(f"Installed desktop exited during startup ({code})")
            return observations
        finally:
            if sys.exception() is None:
                cleanup_processes(processes)
            else:
                # Preserve the original failure, but still attempt every teardown.
                with contextlib.suppress(RuntimeError):
                    cleanup_processes(processes)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--bin-dir", type=Path, default=Path("/usr/bin"))
    parser.add_argument("--desktop", action="store_true")
    parser.add_argument("--format", choices=("deb", "rpm", "portable"), default="deb")
    parser.add_argument("--manifest", type=Path, default=ROOT / "dist/installers/PROVENANCE.json")
    args = parser.parse_args()
    smoke(args.bin_dir, args.desktop, args.manifest, fmt=args.format)
