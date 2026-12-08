#!/usr/bin/env python3
"""Record source, shipped bytes and exact dependency locks without publishing."""

from __future__ import annotations

import argparse
import base64
import binascii
import hashlib
import json
import os
import platform
import re
import shutil
import subprocess
import tempfile
from pathlib import Path
from typing import IO, Any
from urllib.parse import urlsplit

ROOT = Path(__file__).resolve().parents[1]
UPDATE_QUALIFICATION_ID = "ai.zoc.studio.update-qualification"
UPDATE_QUALIFICATION_MARKER = "ZOC_AI_SIGNED_UPDATE_QUALIFICATION_V1"
UPDATE_QUALIFICATION_TARGET = Path("target/update-qualification")
UPDATE_QUALIFICATION_OUTPUT = Path("dist/update-qualification")
VULKAN_LOADERS = {"deb": "libvulkan1", "rpm": "vulkan-loader"}
TAURI_BUNDLE_MARKER = b"__TAURI_BUNDLE_TYPE_VAR_UNK"
NATIVE_BUNDLE_MARKERS = {
    "deb": b"__TAURI_BUNDLE_TYPE_VAR_DEB",
    "rpm": b"__TAURI_BUNDLE_TYPE_VAR_RPM",
}
DESKTOP_HASH_BLOCK = 1024 * 1024


def digest(path: Path) -> str:
    with path.open("rb") as handle:
        return hashlib.file_digest(handle, "sha256").hexdigest()


def regular_file(path: Path) -> None:
    """Evidence must never read through a file or directory symlink."""
    if any(part.is_symlink() for part in (path, *path.parents)) or not path.is_file():
        raise ValueError(f"Required regular file is missing or symlinked: {path}")


def linked_desktop_hashes(stream: IO[bytes]) -> tuple[str, int, dict[str, str]]:
    """Derive exact native hashes from a linked executable and Tauri's format stamp."""
    original = hashlib.sha256()
    native = {fmt: hashlib.sha256() for fmt in NATIVE_BUNDLE_MARKERS}
    pending = b""
    size = matches = 0
    marker_size = len(TAURI_BUNDLE_MARKER)

    while block := stream.read(DESKTOP_HASH_BLOCK):
        original.update(block)
        size += len(block)
        buffered = pending + block
        offset = buffered.find(TAURI_BUNDLE_MARKER)
        # Retain enough bytes to recognize a marker split between chunks.
        limit = max(0, len(buffered) - marker_size + 1)
        if offset >= 0:
            matches += buffered.count(TAURI_BUNDLE_MARKER)
            if matches != 1:
                raise ValueError("Linked desktop contains multiple Tauri bundle markers")
            limit = max(limit, offset + marker_size)
        segment, pending = buffered[:limit], buffered[limit:]
        for fmt, hasher in native.items():
            if offset < 0:
                hasher.update(segment)
            else:
                hasher.update(segment[:offset])
                hasher.update(NATIVE_BUNDLE_MARKERS[fmt])
                hasher.update(segment[offset + marker_size :])
    if matches != 1:
        raise ValueError("Linked desktop is missing its unpatched Tauri bundle marker")
    for hasher in native.values():
        hasher.update(pending)
    return original.hexdigest(), size, {fmt: hasher.hexdigest() for fmt, hasher in native.items()}


def desktop_hashes(path: Path) -> tuple[str, int, dict[str, str]]:
    def identity(stat: os.stat_result) -> tuple[int, int, int, int, int]:
        return stat.st_dev, stat.st_ino, stat.st_size, stat.st_mtime_ns, stat.st_ctime_ns

    with path.open("rb") as stream:
        before = os.fstat(stream.fileno())
        hashes = linked_desktop_hashes(stream)
        after = os.fstat(stream.fileno())
    if (
        identity(before) != identity(after)
        or identity(after) != identity(path.stat())
        or hashes[1] != after.st_size
    ):
        raise ValueError("Linked desktop changed while calculating package identities")
    return hashes


def installed_executables(manifest: dict[str, Any], fmt: str | None) -> list[dict[str, Any]]:
    """Project the exact executable inventory for a package while preserving older manifests."""
    records = manifest.get("executables")
    if not isinstance(records, list) or not all(isinstance(record, dict) for record in records):
        raise ValueError("Release provenance is missing executable records")
    if "nativeDesktopSha256" not in manifest:
        return records
    native = manifest["nativeDesktopSha256"]
    if (
        not isinstance(native, dict)
        or native.keys() != NATIVE_BUNDLE_MARKERS.keys()
        or any(
            not isinstance(value, str) or re.fullmatch(r"[0-9a-f]{64}", value) is None
            for value in native.values()
        )
    ):
        raise ValueError("Invalid native desktop package hashes in release provenance")
    if fmt in (None, "portable"):
        return records
    if fmt not in native:
        raise ValueError("Unsupported installed Linux package format")
    return [
        {**record, "sha256": native[fmt]} if record.get("name") == "zoc-studio" else record
        for record in records
    ]


def asset_format(name: str) -> str:
    for suffix in (".tar.gz", ".deb", ".rpm"):
        if name.endswith(suffix):
            return suffix
    raise ValueError(f"Unsupported Linux release artifact: {name}")


def engine_backend() -> str:
    backend = (os.environ.get("ZOC_LLAMACPP_GPU") or "off").strip().lower()
    if backend not in {"off", "vulkan", "cuda", "hip"}:
        raise ValueError("Unknown llama.cpp release backend")
    return backend


def https_origin(url: str, *, feed_base: bool = False) -> tuple[str, int]:
    if (
        not isinstance(url, str)
        or not url.startswith("https://")
        or len(url) > 8192
        or any(char in url for char in "\\#")
        or any(not 33 <= ord(char) <= 126 for char in url)
    ):
        raise ValueError("A credential-free HTTPS update URL is required")
    try:
        parsed = urlsplit(url)
        port = parsed.port
    except ValueError:
        raise ValueError("Invalid HTTPS update URL") from None
    host = parsed.hostname
    if not host or "@" in parsed.netloc or port == 0:
        raise ValueError("A credential-free HTTPS update URL is required")
    if feed_base and (
        host.rstrip(".") == "releases.zoc.studio" or parsed.path != "/updates/" or "?" in url
    ):
        raise ValueError("Qualification requires a separate HTTPS /updates/ feed")
    return host, port or 443


def minisign_key_id(encoded: str, *, signature: bool = False) -> str:
    try:
        if len(encoded) > 4096:
            raise ValueError()
        lines = base64.b64decode(encoded, validate=True).decode("ascii").splitlines()
        payload = base64.b64decode(lines[1], validate=True)
        if len(payload) != (74 if signature else 42) or payload[:2] not in (b"Ed", b"ED"):
            raise ValueError()
    except (binascii.Error, UnicodeError, ValueError, IndexError):
        raise ValueError("Invalid Tauri update signing material") from None
    return payload[2:10].hex()


def update_profile(
    manifest: dict[str, Any], *, qualification: bool = False
) -> dict[str, Any] | None:
    gate = manifest.get("qualification")
    if not isinstance(gate, dict) or gate.get("updatesEnabled") is not qualification:
        raise ValueError("Package update mode differs from the selected build profile")
    if not qualification:
        if "updateQualification" in manifest:
            raise ValueError(
                "Signed update qualification packages require their dedicated verifier"
            )
        return None
    profile = manifest.get("updateQualification")
    if (
        not isinstance(profile, dict)
        or set(profile) != {"appIdentifier", "feedBase", "publicKeySha256", "publicKeyId"}
        or profile["appIdentifier"] != UPDATE_QUALIFICATION_ID
        or not isinstance(profile["publicKeySha256"], str)
        or re.fullmatch(r"[0-9a-f]{64}", profile["publicKeySha256"]) is None
        or not isinstance(profile["publicKeyId"], str)
        or re.fullmatch(r"[0-9a-f]{16}", profile["publicKeyId"]) is None
    ):
        raise ValueError("Invalid signed update qualification provenance")
    https_origin(profile["feedBase"], feed_base=True)
    return profile


def qualification_overlay(config: dict[str, Any]) -> tuple[dict[str, Any], dict[str, Any]]:
    feed = os.environ.get("ZOC_UPDATE_QUALIFICATION_FEED", "")
    https_origin(feed, feed_base=True)
    public_key_path = Path(os.environ.get("ZOC_UPDATE_QUALIFICATION_PUBLIC_KEY", ""))
    regular_file(public_key_path)
    with public_key_path.open("rb") as stream:
        raw = stream.read(4097)
    if len(raw) > 4096:
        raise ValueError("Qualification public key exceeds its size bound")
    key = raw.decode("ascii").strip()
    profile = {
        "appIdentifier": UPDATE_QUALIFICATION_ID,
        "feedBase": feed,
        "publicKeySha256": hashlib.sha256(key.encode()).hexdigest(),
        "publicKeyId": minisign_key_id(key),
    }
    windows = [
        {**window, "title": "Zoc AI Signed Update Qualification"}
        for window in config["app"]["windows"]
    ]
    overlay = {
        "identifier": UPDATE_QUALIFICATION_ID,
        "app": {"windows": windows},
        "bundle": {"createUpdaterArtifacts": False},
        "plugins": {
            "updater": {
                "active": True,
                "pubkey": key,
                "qualificationProfile": UPDATE_QUALIFICATION_MARKER,
                "qualificationFeed": feed,
            }
        },
    }
    return overlay, profile


def check_desktop_profile(path: Path, overlay: dict[str, Any] | None) -> None:
    marker = UPDATE_QUALIFICATION_MARKER.encode()
    stamps = {marker}
    if overlay is not None:
        updater = overlay["plugins"]["updater"]
        stamps.update(
            text.encode()
            for text in (overlay["identifier"], updater["qualificationFeed"], updater["pubkey"])
        )
    overlap = max(map(len, stamps)) - 1
    tail = b""
    with path.open("rb") as stream:
        while stamps and (block := stream.read(DESKTOP_HASH_BLOCK)):
            data = tail + block
            stamps = {stamp for stamp in stamps if stamp not in data}
            tail = data[-overlap:]
    if overlay is None and marker not in stamps:
        raise ValueError(
            "Production artifacts cannot contain a signed update qualification executable"
        )
    if overlay is not None and stamps:
        raise ValueError(
            "Desktop executable does not embed the expected signed update qualification profile"
        )


def vulkan_package_config(config: dict[str, Any]) -> dict[str, Any]:
    linux = config["bundle"]["linux"]
    return {
        "bundle": {
            "linux": {
                kind: {
                    "depends": list(
                        dict.fromkeys([*(linux.get(kind, {}).get("depends") or []), loader])
                    )
                }
                for kind, loader in VULKAN_LOADERS.items()
            }
        }
    }


def git(root: Path, *args: str) -> str:
    return subprocess.check_output(
        ["git", "-c", "core.fsmonitor=false", *args], cwd=root, text=True, timeout=30
    ).strip()


def source_identity(root: Path, require_tag: bool = False) -> dict[str, Any]:
    regular_file(root / "VERSION")
    version = (root / "VERSION").read_text().strip()
    if not re.fullmatch(
        r"(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?",
        version,
    ):
        raise ValueError("VERSION must contain one semantic version.")
    commit = git(root, "rev-parse", "HEAD")
    tag = f"v{version}"
    dirty = bool(git(root, "status", "--porcelain", "--untracked-files=normal"))
    try:
        tagged = git(root, "rev-parse", f"refs/tags/{tag}^{{commit}}") == commit
    except subprocess.CalledProcessError:
        tagged = False
    if require_tag and (dirty or not tagged):
        raise ValueError("Release source must be a clean checkout of the VERSION-matching tag.")
    return {"version": version, "commit": commit, "tag": tag if tagged else None, "dirty": dirty}


def generate(
    root: Path, out: Path, require_tag: bool = False, *, qualification: bool = False
) -> dict[str, Any]:
    source = source_identity(root, require_tag or qualification)
    if not out.is_dir() or any(part.is_symlink() for part in (out, *out.parents)):
        raise ValueError("The artifact directory must be a real directory.")
    regular_file(root / "apps/desktop/tauri.conf.json")
    config = json.loads((root / "apps/desktop/tauri.conf.json").read_text())
    if config.get("version", source["version"]) != source["version"]:
        raise ValueError("The desktop version differs from VERSION.")
    if config.get("plugins", {}).get("updater", {}).get("active", False):
        raise ValueError(
            "Updates must remain disabled until signed-feed and data-preservation qualification passes."
        )
    overlay, profile = qualification_overlay(config) if qualification else (None, None)
    target = UPDATE_QUALIFICATION_TARGET if qualification else Path("target")
    triple = os.environ.get("ZOC_STUDIO_TARGET_TRIPLE", "x86_64-unknown-linux-gnu")
    if triple != "x86_64-unknown-linux-gnu":
        raise ValueError("This release manifest currently qualifies Linux x86_64 only.")
    # Validate every source input and artifact before publishing any evidence.
    locks = []
    lock_paths = []
    for name in ("pnpm-lock.yaml", "uv.lock", "Cargo.lock", "scripts/prebuilts.json"):
        path = root / name
        regular_file(path)
        lock_paths.append(path)
        locks.append({"path": f"dependency-locks/{path.name}", "sha256": digest(path)})
    binaries = []
    native_desktop: dict[str, str] = {}
    names = ["zoc-studio", *(Path(item).name for item in config["bundle"]["externalBin"])]
    if len(set(names)) != len(names) or any(
        not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_-]*", name) for name in names
    ):
        raise ValueError("Release executable names must be unique simple basenames.")
    for name in names:
        path = (
            root / target / "release" / name
            if name == "zoc-studio"
            else root / "apps/desktop/binaries" / f"{name}-{triple}"
        )
        regular_file(path)
        if path.stat().st_size == 0 or not path.stat().st_mode & 0o111:
            raise ValueError(f"Release executable is empty or not executable: {name}")
        if name == "zoc-studio":
            check_desktop_profile(path, overlay)
            sha, size, native_desktop = desktop_hashes(path)
        else:
            sha, size = digest(path), path.stat().st_size
        binaries.append({"name": name, "sha256": sha, "bytes": size})
    frontend = root / "apps/frontend/dist"
    files = sorted(path for path in frontend.rglob("*") if path.is_file())
    regular_file(frontend / "index.html")
    if any(path.is_symlink() for path in frontend.rglob("*")):
        raise ValueError("The tested frontend bundle contains a symlink.")
    frontend_hash = hashlib.sha256()
    for path in files:
        regular_file(path)
        frontend_hash.update(
            path.relative_to(frontend).as_posix().encode() + b"\0" + bytes.fromhex(digest(path))
        )
    assets = sorted(
        path
        for path in out.iterdir()
        if any(path.name.endswith(suffix) for suffix in (".deb", ".rpm", ".gz"))
    )
    if sorted(asset_format(path.name) for path in assets) != [".deb", ".rpm", ".tar.gz"]:
        raise ValueError(
            "A Linux release requires exactly one fresh deb, rpm and portable tar.gz artifact."
        )
    for path in assets:
        regular_file(path)
        if path.stat().st_size == 0:
            raise ValueError(f"Release artifact is empty: {path.name}")
    for path in out.rglob("*"):
        if path.is_symlink() or not (path.is_file() or path.is_dir()):
            raise ValueError(f"Release evidence contains a symlink or special file: {path}")
    engine_commit = git(root, "rev-parse", "HEAD:vendor/llama.cpp")
    backend = engine_backend()
    if qualification and backend not in {"off", "vulkan"}:
        raise ValueError("Signed update qualification requires the CPU or Vulkan backend")
    engine = {"commit": engine_commit, "backend": backend}
    if "llama-server" in names:
        if git(root / "vendor/llama.cpp", "rev-parse", "HEAD") != engine_commit:
            raise ValueError("The checked-out engine differs from the pinned source commit")
        stamp = root / "apps/desktop/binaries" / f"llama-server-{triple}.commit"
        regular_file(stamp)
        targets = (os.environ.get("ZOC_LLAMACPP_GPU_TARGETS") or "").strip()
        key = (
            engine_commit
            if backend == "off"
            else f"{engine_commit} gpu={backend}" + (f" targets={targets}" if targets else "")
        )
        if stamp.read_text().strip() != key:
            raise ValueError(
                "The staged engine does not match the pinned commit/backend build stamp"
            )
        engine["buildKey"] = key
    manifest: dict[str, Any] = {
        "schemaVersion": 1,
        "source": source,
        "platform": {"os": "linux", "target": triple, "buildHost": platform.platform()},
        "frontend": {"sha256": frontend_hash.hexdigest(), "files": len(files)},
        "engine": engine,
        "executables": binaries,
        "nativeDesktopSha256": native_desktop,
        "dependencies": locks,
        "systemDependencies": config["bundle"]["linux"]["deb"]["depends"],
        "rpmSystemDependencies": config["bundle"]["linux"].get("rpm", {}).get("depends", []),
        "assets": [
            {"name": path.name, "sha256": digest(path), "bytes": path.stat().st_size}
            for path in assets
        ],
        "qualification": {
            "status": "pending",
            "required": [
                "installed-app-workflows",
                "offline-inference",
                "AMD-Vulkan",
                "restart-data-preservation",
                "upgrade-file-preservation",
                "interrupted-install",
                "performance",
            ],
            "updatesEnabled": qualification,
        },
    }
    if profile is not None:
        manifest["updateQualification"] = profile
    if backend == "vulkan":
        linux = vulkan_package_config(config)["bundle"]["linux"]
        manifest["systemDependencies"] = linux["deb"]["depends"]
        manifest["rpmSystemDependencies"] = linux["rpm"]["depends"]
    # Prepare evidence privately; replace SHA256SUMS last as the commit marker.
    with tempfile.TemporaryDirectory(prefix=".release-evidence-", dir=out) as temporary:
        stage = Path(temporary)
        dependencies = stage / "dependency-locks"
        dependencies.mkdir()
        for path in lock_paths:
            shutil.copyfile(path, dependencies / path.name)
            if digest(dependencies / path.name) != next(
                entry["sha256"]
                for entry in locks
                if entry["path"] == f"dependency-locks/{path.name}"
            ):
                raise ValueError(f"Dependency lock changed while recording evidence: {path.name}")
        provenance = stage / "PROVENANCE.json"
        provenance.write_text(json.dumps(manifest, indent=2) + "\n")
        replaced = {"PROVENANCE.json", "SHA256SUMS", *(entry["path"] for entry in locks)}
        checksums = {
            path.relative_to(out).as_posix(): digest(path)
            for path in out.rglob("*")
            if path.is_file()
            and not path.is_relative_to(stage)
            and path.relative_to(out).as_posix() not in replaced
        }
        checksums.update(
            {
                "PROVENANCE.json": digest(provenance),
                **{entry["path"]: entry["sha256"] for entry in locks},
            }
        )
        sums = stage / "SHA256SUMS"
        sums.write_text("".join(f"{sha}  {name}\n" for name, sha in sorted(checksums.items())))
        (out / "dependency-locks").mkdir(exist_ok=True)
        for path in dependencies.iterdir():
            path.replace(out / "dependency-locks" / path.name)
        provenance.replace(out / "PROVENANCE.json")
        sums.replace(out / "SHA256SUMS")
    return manifest


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument("--check-source", action="store_true")
    mode.add_argument("--tauri-overlay", action="store_true")
    parser.add_argument("--update-qualification", action="store_true")
    args = parser.parse_args()
    if args.check_source:
        source_identity(ROOT, True)
    elif args.tauri_overlay:
        backend = engine_backend()
        if backend == "vulkan" or args.update_qualification:
            path = ROOT / "apps/desktop/tauri.conf.json"
            regular_file(path)
            config = json.loads(path.read_text())
            overlay = vulkan_package_config(config) if backend == "vulkan" else {}
            if args.update_qualification:
                if backend not in {"off", "vulkan"}:
                    raise ValueError(
                        "Signed update qualification requires the CPU or Vulkan backend"
                    )
                qualified, _ = qualification_overlay(config)
                qualified["bundle"].update(overlay.get("bundle", {}))
                overlay = qualified
            print(json.dumps(overlay))
    else:
        generate(
            ROOT,
            ROOT
            / (UPDATE_QUALIFICATION_OUTPUT if args.update_qualification else "dist/installers"),
            os.environ.get("ZOC_RELEASE_REQUIRE_TAGGED_SOURCE") == "1",
            qualification=args.update_qualification,
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
