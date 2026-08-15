#!/usr/bin/env python3
"""Build llama.cpp from vendored source — Model_Catalog R10.

Invoked by `stage_dev_binaries.py` alongside hotpath + sidecar. Freshness-aware:
rebuilds only when the pinned submodule commit changes or the binary is missing.
The commit SHA is the staleness key because a version bump is a one-line gitlink
change — mtime would trigger on every `git checkout` even when the code didn't.

CMake options (R12.1):
- `-DLLAMA_BUILD_SERVER=ON` — llama-server target
- `-DLLAMA_BUILD_TESTS=OFF` — skip tests
- `-DLLAMA_BUILD_EXAMPLES=OFF` — skip examples
- `-DLLAMA_BUILD_UI=OFF` — no web UI (R8.2); skips npm + HF prebuilt download
- `-DBUILD_SHARED_LIBS=OFF` — static link (R11.2)
- `-DGGML_METAL_EMBED_LIBRARY=ON` when Darwin — embed Metal kernels (R12.1)
- `-DGGML_METAL=ON` when Darwin — enable Metal backend (R12.1)

LLAMA_OPENSSL defaults ON upstream; if system OpenSSL is missing cmake warns but
builds with HTTPS disabled — not a hard failure (ponytail: build robustness over
forcing deps). Metal on macOS, CPU-only elsewhere (R11.4, R12.1).

Named-tool errors (R10.3): missing cmake/compiler → clear message + exit 1, not a
CMake stack trace.
"""

from __future__ import annotations

import contextlib
import os
import platform
import shutil
import subprocess
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
VENDOR = ROOT / "vendor" / "llama.cpp"
BIN_OUT = ROOT / "apps" / "desktop" / "binaries"


def _exe_suffix() -> str:
    return ".exe" if platform.system().lower() == "windows" else ""


def _pinned_commit() -> str:
    """The submodule commit recorded in the gitlink (the staleness key)."""
    try:
        out = subprocess.check_output(
            ["git", "ls-files", "-s", "vendor/llama.cpp"],
            cwd=ROOT,
            text=True,
        ).strip()
        # "160000 <sha> 0\tvendor/llama.cpp"
        parts = out.split()
        return parts[1] if len(parts) >= 2 else ""
    except (OSError, subprocess.CalledProcessError):
        return ""


def _detect_triple() -> str:
    """Reuse bundle_sidecar's triple detection (same naming convention)."""
    try:
        out = subprocess.check_output(
            ["rustc", "--print", "host-tuple"], text=True, stderr=subprocess.DEVNULL
        ).strip()
        if out:
            return out.splitlines()[0].strip()
    except (OSError, subprocess.CalledProcessError):
        pass
    try:
        out = subprocess.check_output(["rustc", "-vV"], text=True)
        for line in out.splitlines():
            if line.startswith("host:"):
                return line.split(":", 1)[1].strip()
    except (OSError, subprocess.CalledProcessError):
        pass
    system = platform.system().lower()
    machine = platform.machine().lower()
    arch = {"x86_64": "x86_64", "amd64": "x86_64", "arm64": "aarch64", "aarch64": "aarch64"}.get(
        machine, machine
    )
    if system == "linux":
        return f"{arch}-unknown-linux-gnu"
    if system == "darwin":
        return f"{arch}-apple-darwin"
    if system == "windows":
        return f"{arch}-pc-windows-msvc"
    return f"{arch}-unknown-{system}"


def _is_stale(target: Path, commit: str) -> bool:
    """True if the binary is missing or the commit-stamp file mismatches."""
    if not target.exists():
        return True
    stamp = target.with_suffix(target.suffix + ".commit")
    if not stamp.exists():
        return True
    try:
        recorded = stamp.read_text(encoding="utf-8").strip()
    except OSError:
        return True
    return recorded != commit


def _vswhere() -> Path:
    """VS Installer's locator, at a fixed path whenever Visual Studio is present."""
    program_files = os.environ.get("PROGRAMFILES(X86)", r"C:\Program Files (x86)")
    return Path(program_files) / "Microsoft Visual Studio" / "Installer" / "vswhere.exe"


def _windows_cc_on_path() -> bool:
    return shutil.which("cl") is not None or shutil.which("clang-cl") is not None


def _produced_binary(build_dir: Path, suffix: str) -> Path | None:
    """Locate the built server across single- and multi-config generators.

    Ninja/Make write `bin/llama-server`; the Visual Studio generator is
    multi-config and writes `bin/Release/llama-server.exe`. Checking both means
    Windows CI works without a Developer Command Prompt.
    """
    for candidate in (
        build_dir / "bin" / f"llama-server{suffix}",
        build_dir / "bin" / "Release" / f"llama-server{suffix}",
    ):
        if candidate.is_file():
            return candidate
    return None


def _check_tools() -> int:
    """Named-tool errors (R10.3) for missing cmake or compiler."""
    if shutil.which("cmake") is None:
        print(
            "!! cmake not found — cannot build llama.cpp. Install CMake "
            "(https://cmake.org/download/) or your distro's cmake package.",
            file=sys.stderr,
        )
        return 1

    system = platform.system().lower()
    if system == "windows":
        # CMake's Visual Studio generator locates MSVC on its own, so a plain
        # shell with VS installed is enough — no Developer Command Prompt.
        if not _windows_cc_on_path() and not _vswhere().is_file():
            print(
                "!! No MSVC or clang-cl found — cannot build llama.cpp. Install "
                "Visual Studio with the C++ workload, run from a Developer "
                "Command Prompt, or install clang.",
                file=sys.stderr,
            )
            return 1
    else:
        if shutil.which("cc") is None and shutil.which("gcc") is None:
            print(
                "!! No C compiler found (cc/gcc/clang) — cannot build llama.cpp. "
                "Install your distro's build-essential/base-devel or Xcode Command Line Tools.",
                file=sys.stderr,
            )
            return 1

    return 0


def build(triple: str) -> int:
    """CMake configure + build llama-server, then copy to binaries/."""
    suffix = _exe_suffix()
    target = BIN_OUT / f"llama-server-{triple}{suffix}"
    commit = _pinned_commit()

    if not _is_stale(target, commit):
        print(f"==> llama-server up to date: {target.relative_to(ROOT)}")
        return 0

    if not VENDOR.is_dir():
        print(
            "!! vendor/llama.cpp is missing. Run `git submodule update --init`.",
            file=sys.stderr,
        )
        return 1

    rc = _check_tools()
    if rc != 0:
        return rc

    print(f"==> Building llama-server from {commit[:9]} (commit changed or missing)")

    build_dir = VENDOR / "build"
    build_dir.mkdir(exist_ok=True)

    system = platform.system().lower()
    cmake_args = [
        "cmake",
        "..",
        "-DLLAMA_BUILD_SERVER=ON",
        "-DLLAMA_BUILD_TESTS=OFF",
        "-DLLAMA_BUILD_EXAMPLES=OFF",
        "-DLLAMA_BUILD_UI=OFF",
        "-DBUILD_SHARED_LIBS=OFF",
    ]

    if system == "darwin":
        cmake_args += ["-DGGML_METAL=ON", "-DGGML_METAL_EMBED_LIBRARY=ON"]

    # `GGML_NATIVE=ON` (upstream's standalone default) compiles `-march=native`:
    # fastest on the build machine, SIGILL on any user CPU lacking those
    # instructions. This binary ships in an installer, so portability wins by
    # default; set ZOC_LLAMACPP_NATIVE=1 for a faster local-only build.
    native = os.environ.get("ZOC_LLAMACPP_NATIVE") == "1"
    cmake_args.append(f"-DGGML_NATIVE={'ON' if native else 'OFF'}")

    # ponytail: no explicit generator required; CMake's default (Make/MSBuild)
    # builds fine, so ninja is a speed-up, not a hard dependency. On Windows it
    # is only safe when a compiler is already on PATH — Ninja cannot locate MSVC
    # by itself the way the Visual Studio generator can.
    if shutil.which("ninja") and (system != "windows" or _windows_cc_on_path()):
        cmake_args.insert(1, "-GNinja")

    try:
        subprocess.check_call(cmake_args, cwd=build_dir)
    except subprocess.CalledProcessError as e:
        print(f"!! CMake configure failed (exit {e.returncode})", file=sys.stderr)
        return e.returncode

    try:
        subprocess.check_call(["cmake", "--build", ".", "--config", "Release"], cwd=build_dir)
    except subprocess.CalledProcessError as e:
        print(f"!! CMake build failed (exit {e.returncode})", file=sys.stderr)
        return e.returncode

    produced = _produced_binary(build_dir, suffix)
    if produced is None:
        print(
            f"!! CMake did not produce llama-server{suffix} under {build_dir / 'bin'}",
            file=sys.stderr,
        )
        return 2

    BIN_OUT.mkdir(parents=True, exist_ok=True)
    shutil.copy2(produced, target)
    with contextlib.suppress(OSError):
        target.chmod(0o755)

    stamp = target.with_suffix(target.suffix + ".commit")
    stamp.write_text(commit, encoding="utf-8")

    print(f"==> llama-server staged: {target.relative_to(ROOT)}")
    return 0


def main() -> int:
    triple = _detect_triple()
    return build(triple)


if __name__ == "__main__":
    raise SystemExit(main())
