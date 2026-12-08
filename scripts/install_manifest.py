#!/usr/bin/env python3
"""The prebuilt manifest — P3 item 20.

## What this replaces

Three installs, three ways of meaning "whatever is current today":

* ``https://github.com/rust-lang/rust-analyzer/releases/latest/download/…`` — an unpinned URL *and* an
  unverified download.
* ``npm install -g typescript-language-server typescript`` — two floating versions.
* ``uv pip install pyright`` — one more.

So two machines that ran ``make setup`` a week apart got different language servers, a CI run and a
developer's laptop disagreed, and a protocol change between two rust-analyzer nightlies was a bug nobody
could reproduce. ``scripts/prebuilts.json`` is now the only place a version is decided, and this module
is the only thing that reads it.

## Why a manifest rather than constants in the shell script

Because the shell script is not the only consumer: `make doctor` reports what should be installed,
`verify_language_servers.py` checks the two agree, and a release build wants the same numbers. A version
in one script is a version the others have to guess.

## The digest field, and why it is allowed to be absent

``sha256`` is checked when present and *reported* when absent — an unverified download says so on
stdout rather than pretending. Refusing to install without one would be the stricter rule, and it is
the wrong one for a dev-setup script: the alternative a developer reaches for is `curl | sh` with no
manifest at all. A release pipeline that wants the strict rule passes ``--require-digest``.

Run directly:

    python3 scripts/install_manifest.py --version pyright
    python3 scripts/install_manifest.py --url rust-analyzer
    python3 scripts/install_manifest.py --npm-spec typescript-language-server
    python3 scripts/install_manifest.py --verify rust-analyzer ./rust-analyzer.gz
    python3 scripts/install_manifest.py --print-digest ./rust-analyzer.gz
    python3 scripts/install_manifest.py --check
"""

from __future__ import annotations

import argparse
import hashlib
import json
import platform
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
MANIFEST = ROOT / "scripts" / "prebuilts.json"

#: Kinds a row may declare. A kind decides which fields are required, which is why an unknown one is a
#: hard error rather than a default: a typo would otherwise install nothing and report success.
KINDS = {"release-artifact", "npm", "pypi"}


class ManifestError(Exception):
    """A malformed manifest, or a question about a tool it does not describe."""


def load(path: Path = MANIFEST) -> dict:
    """Read and validate the manifest. Raises [ManifestError] rather than returning a broken dict."""
    try:
        raw = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError as exc:
        raise ManifestError(f"no prebuilt manifest at {path}") from exc
    except json.JSONDecodeError as exc:
        raise ManifestError(f"{path} is not valid JSON: {exc}") from exc
    validate(raw)
    return raw


def validate(manifest: dict) -> None:
    """Every rule the file has to obey, in one place so ``--check`` and ``load`` cannot disagree."""
    tools = manifest.get("tools")
    if not isinstance(tools, dict) or not tools:
        raise ManifestError("manifest has no 'tools' table")
    for name, row in tools.items():
        if not isinstance(row, dict):
            raise ManifestError(f"{name}: row is not an object")
        kind = row.get("kind")
        if kind not in KINDS:
            raise ManifestError(f"{name}: unknown kind {kind!r} (expected one of {sorted(KINDS)})")
        version = row.get("version")
        if not isinstance(version, str) or not version.strip():
            raise ManifestError(f"{name}: missing a pinned version")
        # The whole point of the file: a range is not a pin.
        if any(marker in version for marker in ("latest", "*", "^", "~", ">", "<")):
            raise ManifestError(f"{name}: {version!r} is a range, not a pinned version")
        if kind != "release-artifact":
            continue
        if not isinstance(row.get("url"), str) or "{version}" not in row["url"]:
            raise ManifestError(f"{name}: url must be a template containing {{version}}")
        targets = row.get("targets")
        if not isinstance(targets, dict) or not targets:
            raise ManifestError(f"{name}: release-artifact needs a 'targets' table")
        for key, target in targets.items():
            if not isinstance(target, dict) or not isinstance(target.get("target"), str):
                raise ManifestError(f"{name}: target {key} has no 'target' string")
            digest = target.get("sha256")
            if digest is not None and (not isinstance(digest, str) or len(digest) != 64):
                raise ManifestError(f"{name}: target {key} has a malformed sha256")


def row(name: str, manifest: dict | None = None) -> dict:
    tools = (manifest or load())["tools"]
    if name not in tools:
        raise ManifestError(f"{name} is not in the prebuilt manifest")
    return tools[name]


def host_key(system: str | None = None, machine: str | None = None) -> str:
    """This machine's key into a ``targets`` table, e.g. ``linux-x86_64``.

    Normalised because the same machine answers `AMD64`, `x86_64` and `amd64` depending on the OS, and a
    manifest keyed by whatever `platform.machine()` happened to say would need every spelling.
    """
    system = (system or platform.system()).lower()
    machine = (machine or platform.machine()).lower()
    arch = {
        "amd64": "x86_64",
        "x64": "x86_64",
        "aarch64": "aarch64",
        "arm64": "arm64",
    }.get(machine, machine)
    # macOS on Apple silicon reports `arm64`; Linux reports `aarch64` for the same ISA. Both spellings
    # are kept rather than merged, because the *artifacts* are named that way upstream.
    return f"{system}-{arch}"


def version_of(name: str, manifest: dict | None = None) -> str:
    return row(name, manifest)["version"]


def npm_spec(name: str, manifest: dict | None = None) -> str:
    """``typescript-language-server@4.4.0`` — what `npm install -g` should be handed."""
    entry = row(name, manifest)
    if entry["kind"] != "npm":
        raise ManifestError(f"{name} is not an npm package")
    return f"{name}@{entry['version']}"


def pypi_spec(name: str, manifest: dict | None = None) -> str:
    """``pyright==1.1.404`` — exact, so `uv pip install` cannot resolve past it."""
    entry = row(name, manifest)
    if entry["kind"] != "pypi":
        raise ManifestError(f"{name} is not a PyPI package")
    return f"{name}=={entry['version']}"


def artifact(name: str, key: str | None = None, manifest: dict | None = None) -> dict:
    """The URL and expected digest for one tool on one platform."""
    entry = row(name, manifest)
    if entry["kind"] != "release-artifact":
        raise ManifestError(f"{name} is not a downloaded artifact")
    key = key or host_key()
    targets = entry["targets"]
    if key not in targets:
        raise ManifestError(f"{name} has no prebuilt for {key}")
    target = targets[key]
    return {
        "version": entry["version"],
        "url": entry["url"].format(version=entry["version"], target=target["target"]),
        "sha256": target.get("sha256"),
    }


def digest_of(path: Path) -> str:
    """The sha256 of a file, read in chunks so a 200 MB artifact does not become 200 MB of memory."""
    digest = hashlib.sha256()
    with path.open("rb") as handle:
        for chunk in iter(lambda: handle.read(1024 * 1024), b""):
            digest.update(chunk)
    return digest.hexdigest()


def verify(name: str, path: Path, *, require: bool = False, key: str | None = None) -> str:
    """Check a downloaded artifact against the manifest. Answers a line for the installer to print.

    Raises on a mismatch — a wrong binary must not be installed — and on a missing digest only when
    ``require`` is set.
    """
    expected = artifact(name, key)["sha256"]
    if expected is None:
        if require:
            raise ManifestError(f"{name} has no sha256 in the manifest and --require-digest was given")
        return f"!! {name} was not verified: no sha256 pinned in scripts/prebuilts.json"
    actual = digest_of(path)
    if actual != expected:
        raise ManifestError(
            f"{name} digest mismatch: expected {expected}, got {actual}. Refusing to install it."
        )
    return f"✓ {name} matches the pinned sha256"


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    parser.add_argument("--version", metavar="TOOL", help="print the pinned version")
    parser.add_argument("--url", metavar="TOOL", help="print this platform's artifact URL")
    parser.add_argument("--npm-spec", metavar="TOOL", help="print name@version for npm")
    parser.add_argument("--pypi-spec", metavar="TOOL", help="print name==version for pip")
    parser.add_argument("--verify", nargs=2, metavar=("TOOL", "FILE"), help="check a download's digest")
    parser.add_argument("--print-digest", metavar="FILE", help="print a file's sha256, to paste into the manifest")
    parser.add_argument("--require-digest", action="store_true", help="fail when --verify finds no pinned digest")
    parser.add_argument("--host-key", action="store_true", help="print this machine's targets key")
    parser.add_argument("--check", action="store_true", help="validate the manifest and exit")
    args = parser.parse_args(argv)

    try:
        if args.check:
            load()
            print(f"✅ {MANIFEST.relative_to(ROOT)} is valid and fully pinned")
            return 0
        if args.host_key:
            print(host_key())
            return 0
        if args.print_digest:
            print(digest_of(Path(args.print_digest)))
            return 0
        if args.version:
            print(version_of(args.version))
            return 0
        if args.npm_spec:
            print(npm_spec(args.npm_spec))
            return 0
        if args.pypi_spec:
            print(pypi_spec(args.pypi_spec))
            return 0
        if args.url:
            print(artifact(args.url)["url"])
            return 0
        if args.verify:
            name, path = args.verify
            print(verify(name, Path(path), require=args.require_digest))
            return 0
    except ManifestError as error:
        print(f"!! {error}", file=sys.stderr)
        return 1

    parser.print_help()
    return 2


if __name__ == "__main__":
    raise SystemExit(main())
