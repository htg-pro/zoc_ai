"""Manage the local browser frontend and real gateway, without shell execution."""

from __future__ import annotations

import argparse
import json
import os
import shutil
import signal
import socket
import subprocess
import sys
import time
import urllib.error
import urllib.request
from contextlib import suppress
from pathlib import Path

REPO_ROOT = Path(__file__).resolve().parents[1]
GATEWAY_PORT = 3001
FRONTEND_PORT = 1420


def gateway_command(repo: Path = REPO_ROOT) -> list[str]:
    python = repo / ".venv" / "bin" / "python"
    if python.is_file():
        return [str(python), "-m", "zocai_gateway.scripts.launch_web"]
    uv = shutil.which("uv")
    if uv:
        return [
            uv,
            "run",
            "--package",
            "zocai-gateway",
            "python",
            "-m",
            "zocai_gateway.scripts.launch_web",
        ]
    raise RuntimeError("Gateway environment is missing. Install uv, then run uv sync --all-extras.")


def ensure_port_free(port: int) -> None:
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as sock:
        try:
            sock.bind(("127.0.0.1", port))
        except OSError as exc:
            raise RuntimeError(f"127.0.0.1:{port} is unavailable: {exc}") from exc


def wait_for_gateway(process: subprocess.Popen[bytes], root: Path, timeout: float = 30) -> None:
    deadline = time.monotonic() + timeout
    # Ignore global HTTP proxy settings for an explicitly loopback service.
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))
    while time.monotonic() < deadline:
        if process.poll() is not None:
            raise RuntimeError(
                f"Gateway exited before becoming ready (status {process.returncode})"
            )
        try:
            with opener.open(f"http://127.0.0.1:{GATEWAY_PORT}/health", timeout=0.5) as response:
                healthy = response.status == 200
            with opener.open(
                f"http://127.0.0.1:{GATEWAY_PORT}/api/workspace", timeout=0.5
            ) as response:
                workspace = json.load(response)
            if healthy and workspace.get("root") == str(root):
                return
        except (urllib.error.URLError, TimeoutError, OSError, ValueError):
            pass
        time.sleep(0.1)
    raise RuntimeError("Gateway did not become ready within 30 seconds")


def stop_processes(processes: list[subprocess.Popen[bytes]]) -> None:
    for process in reversed(processes):
        with suppress(ProcessLookupError):
            os.killpg(process.pid, signal.SIGTERM)
    deadline = time.monotonic() + 3
    for process in reversed(processes):
        try:
            process.wait(timeout=max(0.01, deadline - time.monotonic()))
        except subprocess.TimeoutExpired:
            with suppress(ProcessLookupError):
                os.killpg(process.pid, signal.SIGKILL)
            process.wait()


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Run browser development on 127.0.0.1:1420 with the real gateway on 3001. "
        "ZOC_STUDIO_WORKSPACE selects a fixed workspace (default: invocation directory)."
    )
    parser.parse_args()
    processes: list[subprocess.Popen[bytes]] = []

    def interrupted(_signum: int, _frame: object) -> None:
        raise KeyboardInterrupt

    signal.signal(signal.SIGTERM, interrupted)
    signal.signal(signal.SIGINT, interrupted)
    try:
        root = (
            Path(os.environ.get("ZOC_STUDIO_WORKSPACE") or Path.cwd())
            .expanduser()
            .resolve(strict=True)
        )
        if not root.is_dir():
            raise RuntimeError("ZOC_STUDIO_WORKSPACE must be an existing directory")
        pnpm = shutil.which("pnpm")
        if pnpm is None:
            raise RuntimeError("pnpm is missing. Install pnpm and run pnpm install.")
        command = gateway_command()
        for port in (GATEWAY_PORT, FRONTEND_PORT):
            ensure_port_free(port)
        env = dict(os.environ, ZOC_STUDIO_WORKSPACE=str(root))
        print(f"Browser development workspace: {root}", flush=True)
        gateway = subprocess.Popen(command, cwd=REPO_ROOT, env=env, start_new_session=True)
        processes.append(gateway)
        wait_for_gateway(gateway, root)
        frontend = subprocess.Popen(
            [
                pnpm,
                "--filter",
                "@zoc-studio/frontend",
                "dev",
                "--host",
                "127.0.0.1",
                "--port",
                str(FRONTEND_PORT),
                "--strictPort",
            ],
            cwd=REPO_ROOT,
            env=env,
            start_new_session=True,
        )
        processes.append(frontend)
        print(f"Open http://127.0.0.1:{FRONTEND_PORT}", flush=True)
        while True:
            for process in processes:
                status = process.poll()
                if status is not None:
                    return status if status >= 0 else 1
            time.sleep(0.1)
    except KeyboardInterrupt:
        return 0
    except (OSError, RuntimeError) as exc:
        print(f"Browser development failed: {exc}", file=sys.stderr)
        return 1
    finally:
        stop_processes(processes)


if __name__ == "__main__":
    sys.exit(main())
