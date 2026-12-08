#!/usr/bin/env python3
"""Build an offline signed Linux update response from a pinned release."""

from __future__ import annotations

import argparse
import hashlib
import os
import re
import subprocess
import tempfile
from pathlib import Path

from release_manifest import ROOT, https_origin, minisign_key_id, update_profile
from upgrade_qualification import (
    CHUNK_BYTES,
    absolute,
    directory,
    encoded,
    inspected_package,
    load_json,
    package_archive,
    publish,
    read_file,
    release,
    version_key,
)
from verify_linux_packages import MAX_PACKAGE_BYTES, verify_package, verify_vulkan_loader

FEED_DOMAIN = b"ZOC-AI-UPDATE-FEED-V2\n"
SIGNER = ("pnpm", "--filter", "@zoc-studio/desktop", "exec", "tauri", "signer")
SIGNATURE_LIMIT = 4096
PACKAGE_ENV = {"LC_ALL": "C", "PATH": os.defpath, "HOME": "/nonexistent"}


def check_url(url: str) -> None:
    https_origin(url)


def sign(path: Path) -> str:
    try:
        subprocess.run(
            [*SIGNER, "sign", str(path)],
            cwd=ROOT,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
            check=True,
            timeout=120,
        )
        with directory(path.parent) as parent:
            _, contents, _ = read_file(parent, path.name + ".sig", SIGNATURE_LIMIT, contents=True)
        assert contents is not None
        signature = contents.decode("ascii").strip()
    except (OSError, UnicodeError, ValueError, subprocess.SubprocessError):
        raise ValueError("Tauri could not sign the update input with the configured key") from None
    if not re.fullmatch(r"[A-Za-z0-9+/]+={0,2}", signature):
        raise ValueError("Tauri returned a malformed update signature")
    return signature


def build(
    manifest_path: Path,
    manifest_sha256: str,
    package_path: Path,
    from_version: str,
    artifact_url: str,
    output: Path,
    *,
    qualification: bool = False,
) -> str:
    check_url(artifact_url)
    bundle = package_path.suffix[1:]
    if bundle not in {"deb", "rpm"}:
        raise ValueError("The signed updater supports Debian and RPM packages")
    manifest = load_json(manifest_path, manifest_sha256)
    profile = update_profile(manifest, qualification=qualification)
    if profile is not None and https_origin(profile["feedBase"]) != https_origin(artifact_url):
        raise ValueError("The qualification package must use the configured feed origin")
    engine = manifest.get("engine")
    backend = engine.get("backend") if isinstance(engine, dict) else None
    if backend not in ("off", "vulkan"):
        raise ValueError("The signed updater supports the CPU and Vulkan release backends")
    candidate = release(
        {
            "path": str(manifest_path),
            "sha256": manifest_sha256,
            "packagePath": str(package_path),
        },
        bundle,
        qualification=qualification,
    )
    upstream_version = str(candidate["version"])
    if not from_version.isascii() or not upstream_version.isascii():
        raise ValueError("Release versions must use the ASCII SemVer format")
    current_key, candidate_key = version_key(from_version), version_key(upstream_version)
    if max(*current_key[:3], *candidate_key[:3]) > 2**64 - 1:
        raise ValueError("Release version exceeds the desktop SemVer limits")
    if candidate_key < current_key or (
        candidate_key == current_key and upstream_version != from_version
    ):
        raise ValueError("Feed requires either the exact current version or a newer release")

    asset = candidate["asset"]
    if asset["bytes"] > MAX_PACKAGE_BYTES:
        raise ValueError("Release archive exceeds the Linux package size bound")
    with tempfile.TemporaryDirectory(prefix="zoc-update-signing-") as private:
        directory_path = Path(private)
        staged = directory_path / f"package.{bundle}"
        with package_archive(candidate) as descriptor, staged.open("xb") as copy:
            identity = inspected_package(bundle, candidate, descriptor)["identity"]
            if identity["name"] != "zoc-ai":
                raise ValueError("Selected archive belongs to a different application")
            sha256 = hashlib.sha256()
            size = 0
            while block := os.read(descriptor, CHUNK_BYTES):
                size += len(block)
                if size > asset["bytes"]:
                    raise ValueError("Release archive changed during staging")
                sha256.update(block)
                copy.write(block)
            if size != asset["bytes"] or sha256.hexdigest() != asset["sha256"]:
                raise ValueError("Staged archive differs from pinned release bytes")
        verify_package(
            staged,
            {name: row["sha256"] for name, row in candidate["executables"].items()},
            upstream_version,
            env=PACKAGE_ENV,
        )
        if backend == "vulkan":
            verify_vulkan_loader(staged, bundle, env=PACKAGE_ENV)
        artifact_signature = sign(staged)
        fields = {
            "version": upstream_version,
            "url": artifact_url,
            "signature": artifact_signature,
            "zocRelease": {
                "schemaVersion": 2,
                "target": "linux",
                "arch": "x86_64",
                "bundle": bundle,
                "backend": backend,
                "fromVersion": from_version,
                "artifactBytes": asset["bytes"],
                "artifactSha256": asset["sha256"],
                "provenanceSha256": manifest_sha256,
            },
        }
        payload = encoded(fields)
        message = directory_path / "feed.payload"
        message.write_bytes(FEED_DOMAIN + payload)
        feed_signature = sign(message)
        if profile is not None and any(
            minisign_key_id(signature, signature=True) != profile["publicKeyId"]
            for signature in (artifact_signature, feed_signature)
        ):
            raise ValueError("The signing key differs from the qualification package key")
        return publish(
            output,
            {
                **fields,
                "zocSignedFeed": {"payload": payload.decode("utf-8"), "signature": feed_signature},
            },
        )


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--manifest", required=True)
    parser.add_argument("--manifest-sha256", required=True)
    parser.add_argument("--package", required=True)
    parser.add_argument("--from-version", required=True)
    parser.add_argument("--artifact-url", required=True)
    parser.add_argument("--output", required=True)
    parser.add_argument("--update-qualification", action="store_true")
    args = parser.parse_args()
    try:
        sha256 = build(
            absolute(args.manifest),
            args.manifest_sha256,
            absolute(args.package),
            args.from_version,
            args.artifact_url,
            absolute(args.output),
            qualification=args.update_qualification,
        )
    except (OSError, ValueError, subprocess.SubprocessError) as error:
        parser.exit(1, f"Update feed build failed: {error}\n")
    print(f"Signed update feed SHA256: {sha256}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
