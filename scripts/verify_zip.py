#!/usr/bin/env python3
"""Validate a Zoc AI release zip.

Asserts:
  * top-level directory is ``zoc-studio-v<version>/``
  * cleaned source tree (no node_modules/target/legacy/etc.)
  * required files present (Cargo.toml, package.json, VERSION, README,
    CHANGELOG, scripts/release.sh, tauri.conf.json)
  * RELEASE_MANIFEST.txt present
  * at least one installer under dist/installers/ — unless ``--source-only``
  * a ``llama-server``(.exe) binary is actually in the bundle (Model_Catalog
    R13.3) — a release that silently forgot the engine ships an app that
    cannot run a single model

Exit non-zero on any violation.
"""

from __future__ import annotations

import argparse
import io
import re
import sys
import tarfile
import zipfile
from pathlib import Path

FORBIDDEN = (
    "/node_modules/",
    "/.git/",
    "/legacy/",
    "/target/",
    "/.venv/",
    "/.pythonlibs/",
    "/__pycache__/",
    "/.pytest_cache/",
    "/.mypy_cache/",
    "/.ruff_cache/",
    "/.cache/",
    "/.local/",
)
REQUIRED = (
    "Cargo.toml",
    "package.json",
    "VERSION",
    "README.md",
    "CHANGELOG.md",
    "scripts/release.sh",
    "scripts/make_zip.sh",
    "scripts/stamp_version.py",
    "scripts/bundle_sidecar.py",
    "apps/desktop/tauri.conf.json",
    "RELEASE_MANIFEST.txt",
)
INSTALLER_EXTS = (".tar.gz", ".deb", ".rpm", ".msi", ".exe", ".dmg")

# R13.3 — the bundled inference engine. Tauri strips the target triple when it
# installs an `externalBin`, so both the staged `llama-server-<triple>` under
# apps/desktop/binaries/ and the bare `llama-server` inside an installer count.
ENGINE_STEMS = ("llama-server", "llama-server.exe")


def _is_engine(name: str) -> bool:
    """True if `name`'s basename is the engine, with or without a triple suffix."""
    base = name.rsplit("/", 1)[-1]
    if base in ENGINE_STEMS:
        return True
    # `llama-server-x86_64-unknown-linux-gnu[.exe]`, but not the `.commit` stamp.
    for stem in ENGINE_STEMS:
        if base.startswith(stem + "-") and not base.endswith(".commit"):
            return True
    return False


def _engine_in_tarballs(z: zipfile.ZipFile, names: list[str]) -> str | None:
    """Look inside .tar.gz installers, the one container stdlib can open.

    ponytail: .deb/.rpm/.msi/.dmg need external tools (dpkg/rpm/msiextract), so
    they are not opened here — the portable tarball and the staged sidecar are
    built from the same `externalBin` list, so either one proves the engine was
    staged. Add per-format extraction only if a release ever ships *without* a
    tarball.
    """
    for n in names:
        if "/dist/installers/" not in n or not n.endswith(".tar.gz"):
            continue
        try:
            with z.open(n) as fh, tarfile.open(fileobj=io.BytesIO(fh.read()), mode="r:gz") as tf:
                for member in tf.getmembers():
                    if member.isfile() and _is_engine(member.name):
                        return f"{n.split('/dist/installers/', 1)[1]}!{member.name}"
        except (tarfile.TarError, OSError, EOFError):
            continue
    return None


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("zip", type=Path)
    ap.add_argument(
        "--source-only",
        action="store_true",
        help="Don't require installer artifacts in dist/installers/.",
    )
    args = ap.parse_args()

    if not args.zip.exists():
        print(f"!! Zip not found: {args.zip}", file=sys.stderr)
        return 2

    z = zipfile.ZipFile(args.zip)
    names = z.namelist()
    if not names:
        print("!! Zip is empty.", file=sys.stderr)
        return 2

    tops = {n.split("/", 1)[0] for n in names}
    if len(tops) != 1:
        print(f"!! Expected a single top-level dir, got: {sorted(tops)}", file=sys.stderr)
        return 2
    top = next(iter(tops))
    if not re.fullmatch(r"zoc-studio-v\d+\.\d+\.\d+", top):
        print(f"!! Top-level dir must match zoc-studio-v<semver>, got: {top!r}", file=sys.stderr)
        return 2

    errors: list[str] = []

    for n in names:
        for bad in FORBIDDEN:
            if bad in "/" + n:
                errors.append(f"forbidden path in zip: {n}")
                break

    have = set(names)
    for req in REQUIRED:
        if f"{top}/{req}" not in have:
            errors.append(f"missing required entry: {req}")

    installers = [
        n
        for n in names
        if n.startswith(f"{top}/dist/installers/")
        and (
            n.endswith(INSTALLER_EXTS)
            or ("/dist/installers/" in n and n.rstrip("/").endswith(".app"))
        )
    ]
    # also accept anything *inside* a .app bundle
    app_bundles = {
        n.split("/dist/installers/", 1)[1].split("/", 1)[0]
        for n in names
        if "/dist/installers/" in n and ".app/" in n
    }
    has_installer = bool(installers) or any(b.endswith(".app") for b in app_bundles)

    if not args.source_only and not has_installer:
        errors.append(
            "no installer artifacts under dist/installers/ — a full release "
            "must include at least one .tar.gz/.deb/.rpm/.msi/.exe/.dmg/.app"
        )

    # R13.3: prove the engine shipped. Checked in the loose tree first (the
    # staged sidecar Tauri bundles from) and then inside the portable tarball,
    # so this fails on a release built without the llama.cpp toolchain present.
    engine = next((n for n in names if _is_engine(n)), None)
    if engine is None:
        engine = _engine_in_tarballs(z, names)
    if not args.source_only and engine is None:
        errors.append(
            "no llama-server binary in the bundle — the release would ship "
            "without an inference engine (R13.3). Check that `make dev`/"
            "`make release` ran scripts/build_llamacpp.py and that "
            "apps/desktop/binaries/llama-server-<triple> exists."
        )

    if errors:
        print("!! Zip verification FAILED:", file=sys.stderr)
        for e in errors:
            print(f"   - {e}", file=sys.stderr)
        return 1

    mode = "source-only" if not has_installer else "full"
    print(f"OK: {args.zip.name} ({len(names)} entries, mode={mode})")
    print(f"   engine:    {engine if engine else 'absent (source-only)'}")
    if has_installer:
        for i in installers:
            print(f"   installer: {i.split('/dist/installers/', 1)[1]}")
        for b in sorted(app_bundles):
            print(f"   bundle:    {b}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
