from __future__ import annotations

import base64
import hashlib
import json
import os
import shutil
import subprocess
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import build_update_feed as feed
from release_manifest import (
    NATIVE_BUNDLE_MARKERS,
    TAURI_BUNDLE_MARKER,
    UPDATE_QUALIFICATION_ID,
    minisign_key_id,
)
from upgrade_qualification import EXECUTABLES, encoded

VERSION = "1.3.0"
FROM = "1.2.3"
URL = "https://packages.example.test/zoc-ai"


def manifest_for(package: Path, binaries: dict[str, bytes], backend: str) -> tuple[Path, str]:
    manifest = package.parent / "PROVENANCE.json"
    data = encoded(
        {
            "schemaVersion": 1,
            "source": {
                "version": VERSION,
                "tag": f"v{VERSION}",
                "commit": "a" * 40,
                "dirty": False,
            },
            "platform": {"os": "linux", "target": "x86_64-unknown-linux-gnu"},
            "engine": {"backend": backend},
            "qualification": {"updatesEnabled": False},
            "assets": [
                {
                    "name": package.name,
                    "sha256": hashlib.sha256(package.read_bytes()).hexdigest(),
                    "bytes": package.stat().st_size,
                }
            ],
            "executables": [
                {"name": name, "sha256": hashlib.sha256(body).hexdigest(), "bytes": len(body)}
                for name, body in binaries.items()
            ],
        }
    )
    manifest.write_bytes(data)
    return manifest, hashlib.sha256(data).hexdigest()


@pytest.fixture
def inputs(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, str, Path, Path]:
    package = tmp_path / "zoc-ai.rpm"
    package.write_bytes(b"fixture package")
    manifest, pinned = manifest_for(package, {name: b"fixture" for name in EXECUTABLES}, "off")
    monkeypatch.setattr(feed, "inspected_package", lambda *_: {"identity": {"name": "zoc-ai"}})
    monkeypatch.setattr(feed, "verify_package", lambda *_, **__: None)
    return manifest, pinned, package, tmp_path / "feed.json"


def test_metadata_binds_the_exact_bytes_used_by_both_signatures(
    inputs: tuple[Path, str, Path, Path], monkeypatch: pytest.MonkeyPatch
) -> None:
    manifest, pinned, package, output = inputs
    signed: list[bytes] = []

    def sign(path: Path) -> str:
        body = path.read_bytes()
        signed.append(body)
        return base64.b64encode(hashlib.sha256(body).digest()).decode()

    monkeypatch.setattr(feed, "sign", sign)
    result = feed.build(manifest, pinned, package, FROM, URL, output)
    raw = json.loads(output.read_bytes())
    envelope = raw.pop("zocSignedFeed")
    assert signed == [package.read_bytes(), feed.FEED_DOMAIN + envelope["payload"].encode()]
    assert json.loads(envelope["payload"]) == raw
    assert raw["zocRelease"] == {
        "schemaVersion": 2,
        "target": "linux",
        "arch": "x86_64",
        "bundle": "rpm",
        "backend": "off",
        "fromVersion": FROM,
        "artifactBytes": package.stat().st_size,
        "artifactSha256": hashlib.sha256(package.read_bytes()).hexdigest(),
        "provenanceSha256": pinned,
    }
    assert result == hashlib.sha256(output.read_bytes()).hexdigest()
    assert feed.build(manifest, pinned, package, FROM, URL, output) == result
    with pytest.raises(ValueError, match="Existing evidence differs"):
        feed.build(manifest, pinned, package, VERSION, URL, output)
    assert hashlib.sha256(output.read_bytes()).hexdigest() == result


@pytest.mark.parametrize(
    "url",
    ["http://host/package", "https:///package", "https://user@host/package", "https://host/a#"],
)
def test_requires_final_credential_free_https_address(url: str) -> None:
    with pytest.raises(ValueError, match="HTTPS"):
        feed.check_url(url)


@pytest.mark.parametrize(
    "fault", ["manifest", "archive", "version", "non-ascii", "build", "name", "sign"]
)
def test_failure_publishes_no_feed(
    inputs: tuple[Path, str, Path, Path], monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    manifest, pinned, package, output = inputs
    from_version = FROM
    if fault == "manifest":
        manifest.write_bytes(manifest.read_bytes() + b" ")
    elif fault == "archive":
        package.write_bytes(b"changed package")
    elif fault == "version":
        from_version = "2.0.0"
    elif fault == "non-ascii":
        from_version = "1.2.3\u0663"
    elif fault == "build":
        from_version = f"{VERSION}+foreign"
    elif fault == "name":
        monkeypatch.setattr(feed, "inspected_package", lambda *_: {"identity": {"name": "other"}})

    def sign(path: Path) -> str:
        if fault == "sign":
            if path.suffix == ".rpm":
                return "fixture-signature"
            raise ValueError("credential mismatch")
        pytest.fail("invalid inputs reached the signer")

    monkeypatch.setattr(feed, "sign", sign)
    with pytest.raises(
        ValueError,
        match=r"Pinned evidence|Archive bytes|SemVer|exact current|different application|credential mismatch",
    ):
        feed.build(manifest, pinned, package, from_version, URL, output)
    assert not output.exists()


def native_package(root: Path, binaries: dict[str, bytes], bundle: str, backend: str) -> Path:
    if bundle == "deb":
        package = root / "zoc-ai.deb"
        payload = root / "payload"
        control = payload / "DEBIAN"
        control.mkdir(parents=True)
        loader = "Depends: libvulkan1\n" if backend == "vulkan" else ""
        (control / "control").write_text(
            f"Package: zoc-ai\nVersion: {VERSION}\nArchitecture: amd64\n"
            f"Maintainer: Zoc AI fixture <fixture@example.test>\n"
            f"Description: Update contract fixture\n{loader}"
        )
        destination = payload / "usr/bin"
        destination.mkdir(parents=True)
        for name, body in binaries.items():
            path = destination / name
            path.write_bytes(body)
            path.chmod(0o755)
        subprocess.run(
            ["dpkg-deb", "--build", "--root-owner-group", str(payload), str(package)],
            capture_output=True,
            check=True,
            timeout=20,
        )
        return package

    top = root / "rpm"
    top.mkdir()
    spec = top / "zoc-ai.spec"
    loader = "Requires: vulkan-loader\n" if backend == "vulkan" else ""
    build_lines = [
        f"install -m 0755 {root / name} %{{buildroot}}/usr/bin/{name}" for name in binaries
    ]
    spec.write_text(
        f"%global __os_install_post %{{nil}}\n"
        f"Name: zoc-ai\nVersion: {VERSION}\nRelease: 1\nSummary: Update contract fixture\n"
        f"License: MIT\nBuildArch: x86_64\n{loader}"
        "%description\nUpdate contract fixture\n%install\nmkdir -p %{buildroot}/usr/bin\n"
        + "\n".join(build_lines)
        + "\n%files\n/usr/bin/*\n"
    )
    for name, body in binaries.items():
        (root / name).write_bytes(body)
    for local in ("scratch", "build-db"):
        (top / local).mkdir()
    subprocess.run(
        [
            "rpmbuild",
            "-bb",
            "--define",
            f"_topdir {top}",
            "--define",
            f"_tmppath {top / 'scratch'}",
            "--define",
            f"_dbpath {top / 'build-db'}",
            str(spec),
        ],
        capture_output=True,
        check=True,
        timeout=60,
    )
    [package] = (top / "RPMS").rglob("*.rpm")
    return package


@pytest.mark.integration
@pytest.mark.parametrize("bundle", ["deb", "rpm"])
@pytest.mark.parametrize("backend", ["off", "vulkan"])
def test_real_signer_output_passes_the_desktop_verifier(
    tmp_path: Path, bundle: str, backend: str
) -> None:
    tools = ("dpkg-deb",) if bundle == "deb" else ("rpmbuild", "rpm", "rpm2cpio")
    if not all(shutil.which(program) for program in ("cargo", "pnpm", *tools)):
        pytest.skip("Linux package tools, the Tauri signer and Cargo are required")

    linked = {name: (name + "\n").encode() for name in sorted(EXECUTABLES)}
    linked["zoc-studio"] += TAURI_BUNDLE_MARKER
    stamped = {
        fmt: linked["zoc-studio"].replace(TAURI_BUNDLE_MARKER, marker)
        for fmt, marker in NATIVE_BUNDLE_MARKERS.items()
    }
    package = native_package(tmp_path, {**linked, "zoc-studio": stamped[bundle]}, bundle, backend)
    manifest, _ = manifest_for(package, linked, backend)
    provenance = json.loads(manifest.read_bytes())
    provenance["nativeDesktopSha256"] = {
        fmt: hashlib.sha256(data).hexdigest() for fmt, data in stamped.items()
    }
    env = {key: value for key, value in os.environ.items() if not key.startswith("TAURI_SIGNING_")}
    key = tmp_path / "test-key"
    subprocess.run(
        [*feed.SIGNER, "generate", "--ci", "--password", "", "--write-keys", str(key)],
        cwd=feed.ROOT,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        check=True,
        timeout=30,
    )
    public_key = key.with_suffix(".pub").read_text().strip()
    provenance["qualification"]["updatesEnabled"] = True
    provenance["updateQualification"] = {
        "appIdentifier": UPDATE_QUALIFICATION_ID,
        "feedBase": "https://packages.example.test/updates/",
        "publicKeySha256": hashlib.sha256(public_key.encode()).hexdigest(),
        "publicKeyId": minisign_key_id(public_key),
    }
    manifest.write_bytes(encoded(provenance))
    pinned = hashlib.sha256(manifest.read_bytes()).hexdigest()
    result = subprocess.run(
        [
            sys.executable,
            feed.__file__,
            "--manifest",
            str(manifest),
            "--manifest-sha256",
            pinned,
            "--package",
            str(package),
            "--from-version",
            FROM,
            "--artifact-url",
            URL,
            "--output",
            str(tmp_path / "feed.json"),
            "--update-qualification",
        ],
        cwd=feed.ROOT,
        env={
            **env,
            "TAURI_SIGNING_PRIVATE_KEY_PATH": str(key),
            "TAURI_SIGNING_PRIVATE_KEY_PASSWORD": "",
        },
        capture_output=True,
        text=True,
        timeout=45,
    )
    assert result.returncode == 0, result.stderr
    key.unlink()
    exercise = subprocess.run(
        [
            "cargo",
            "test",
            "-p",
            "zoc-studio-desktop",
            "--lib",
            "--locked",
            "updater::feed::tests::generated_release_feed_contract",
            "--",
            "--exact",
            "--ignored",
        ],
        cwd=feed.ROOT,
        env={
            **env,
            "ZOC_TEST_UPDATE_DIR": str(tmp_path),
            "ZOC_TEST_UPDATE_PACKAGE": str(package),
            "ZOC_TEST_UPDATE_BUNDLE": bundle,
            "ZOC_TEST_UPDATE_BACKEND": backend,
        },
        capture_output=True,
        text=True,
        timeout=180,
    )
    assert exercise.returncode == 0, exercise.stdout + exercise.stderr
    assert "1 passed" in exercise.stdout
