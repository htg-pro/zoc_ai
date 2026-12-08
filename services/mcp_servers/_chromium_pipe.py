"""Private exec adapter for Chromium's FD 3/4 CDP pipe. No shell or public MCP tool."""

from __future__ import annotations

import ctypes
import os
import signal
import stat
import sys
from pathlib import Path

_CANDIDATES = ("/usr/bin/chromium", "/usr/bin/chromium-browser", "/usr/bin/google-chrome")


def trusted_chromium() -> str | None:
    """Inspect trusted system installs only, never workspace/PATH executables."""
    if sys.platform != "linux":
        return None
    for raw in _CANDIDATES:
        try:
            resolved = Path(raw).resolve(strict=True)
            info = resolved.stat()
            if (
                info.st_uid != 0
                or info.st_mode & (stat.S_IWGRP | stat.S_IWOTH)
                or not stat.S_ISREG(info.st_mode)
                or not os.access(resolved, os.X_OK)
            ):
                continue
            if any(
                parent.stat().st_uid != 0 or parent.stat().st_mode & (stat.S_IWGRP | stat.S_IWOTH)
                for parent in resolved.parents
            ):
                continue
            return raw
        except OSError:
            continue
    return None


def chromium_args(binary: str, profile: str) -> list[str]:
    return [
        binary,
        "--headless=new",
        "--remote-debugging-pipe",
        "--user-data-dir=" + profile,
        "--no-first-run",
        "--no-default-browser-check",
        "--disable-background-networking",
        "--disable-component-update",
        "--disable-sync",
        "--disable-extensions",
        "--disable-default-apps",
        "--disable-domain-reliability",
        "--disable-breakpad",
        "--metrics-recording-only",
        "--host-resolver-rules=MAP * ~NOTFOUND",
        "--proxy-server=http://127.0.0.1:9",
        "--proxy-bypass-list=<-loopback>",
        "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
        "--disable-quic",
        "about:blank",
    ]


def main(args: list[str] | None = None) -> int:
    args = sys.argv[1:] if args is None else args
    if len(args) != 4 or args[0] != trusted_chromium():
        return 2
    binary, read_raw, write_raw, profile = args
    try:
        incoming, outgoing = int(read_raw), int(write_raw)
        if incoming < 3 or outgoing < 3 or incoming == outgoing:
            return 2
        # Duplicates avoid clobbering an input when its number is 3 or 4.
        read_copy, write_copy = os.dup(incoming), os.dup(outgoing)
        os.dup2(read_copy, 3, inheritable=True)
        os.dup2(write_copy, 4, inheritable=True)
        for fd in {incoming, outgoing, read_copy, write_copy} - {3, 4}:
            os.close(fd)
        parent = os.getppid()
        # The dedicated launcher has no threads; it safely configures parent
        # death before exec. Never use Python preexec_fn in the threaded worker.
        libc = ctypes.CDLL(None, use_errno=True)
        if libc.prctl(1, signal.SIGTERM, 0, 0, 0) != 0 or os.getppid() != parent or parent == 1:
            return 3
        os.execv(binary, chromium_args(binary, profile))
    except (OSError, ValueError):
        return 3
    return 3


if __name__ == "__main__":  # pragma: no cover - exec-only subprocess adapter
    raise SystemExit(main())
