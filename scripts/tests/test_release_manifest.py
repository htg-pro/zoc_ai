from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import release_manifest
from verify_linux_packages import verified_evidence


def fixture(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> tuple[Path, Path]:
    root = tmp_path / "source"
    root.mkdir()
    (root / "VERSION").write_text("1.0.0")
    for name in ("pnpm-lock.yaml", "uv.lock", "Cargo.lock", "scripts/prebuilts.json"):
        path = root / name
        path.parent.mkdir(exist_ok=True)
        path.write_text("locked dependency bytes")
    config = root / "apps/desktop/tauri.conf.json"
    config.parent.mkdir(parents=True)
    config.write_text(
        json.dumps(
            {
                "bundle": {
                    "externalBin": ["binaries/runtime", "binaries/engine"],
                    "linux": {"deb": {"depends": ["libgtk-3-0"]}},
                }
            }
        )
    )
    for relative in (
        "target/release/zoc-studio",
        "apps/desktop/binaries/runtime-x86_64-unknown-linux-gnu",
        "apps/desktop/binaries/engine-x86_64-unknown-linux-gnu",
        "apps/frontend/dist/index.html",
    ):
        path = root / relative
        path.parent.mkdir(parents=True, exist_ok=True)
        body = b"tested fresh bytes"
        if relative == "target/release/zoc-studio":
            body += release_manifest.TAURI_BUNDLE_MARKER
        path.write_bytes(body)
        if "dist/index.html" not in relative:
            path.chmod(0o755)
    out = root / "dist/installers"
    out.mkdir(parents=True)
    for name in ("zoc.deb", "zoc.rpm", "zoc.tar.gz"):
        (out / name).write_bytes(b"fresh package")
    monkeypatch.setattr(
        release_manifest, "git", lambda _root, *args: "" if args[0] == "status" else "a" * 40
    )
    return root, out


def test_manifest_binds_source_frontend_sidecars_dependencies_and_checksums(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, out = fixture(tmp_path, monkeypatch)
    manifest = release_manifest.generate(root, out, require_tag=True)
    assert manifest["source"] == {
        "version": "1.0.0",
        "commit": "a" * 40,
        "tag": "v1.0.0",
        "dirty": False,
    }
    assert {entry["name"] for entry in manifest["executables"]} == {
        "zoc-studio",
        "runtime",
        "engine",
    }
    assert manifest["qualification"]["status"] == "pending"
    assert manifest["qualification"]["updatesEnabled"] is False
    assert {"upgrade-file-preservation", "interrupted-install"}.issubset(
        manifest["qualification"]["required"]
    )
    for line in (out / "SHA256SUMS").read_text().splitlines():
        sha, name = line.split("  ")
        assert release_manifest.digest(out / name) == sha
    assert len(manifest["dependencies"]) == 4
    body = (root / "target/release/zoc-studio").read_bytes()
    assert manifest["nativeDesktopSha256"] == {
        fmt: hashlib.sha256(body.replace(release_manifest.TAURI_BUNDLE_MARKER, marker)).hexdigest()
        for fmt, marker in release_manifest.NATIVE_BUNDLE_MARKERS.items()
    }


@pytest.mark.parametrize("padding", [0, 20, 29, 31, 32, 33, 64])
def test_desktop_bundle_marker_can_cross_hash_blocks(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, padding: int
) -> None:
    monkeypatch.setattr(release_manifest, "DESKTOP_HASH_BLOCK", 32)
    desktop = tmp_path / "zoc-studio"
    linked = b"a" * padding + release_manifest.TAURI_BUNDLE_MARKER + b"\x00tail"
    desktop.write_bytes(linked)
    original, size, native = release_manifest.desktop_hashes(desktop)
    assert size == len(linked)
    assert original == hashlib.sha256(linked).hexdigest()
    for fmt, marker in release_manifest.NATIVE_BUNDLE_MARKERS.items():
        assert native[fmt] == hashlib.sha256(
            linked.replace(release_manifest.TAURI_BUNDLE_MARKER, marker)
        ).hexdigest()


@pytest.mark.parametrize("copies", [0, 2])
def test_desktop_manifest_rejects_unknown_stamping_input(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, copies: int
) -> None:
    monkeypatch.setattr(release_manifest, "DESKTOP_HASH_BLOCK", 32)
    desktop = tmp_path / "zoc-studio"
    desktop.write_bytes(b"a" + b"|".join([release_manifest.TAURI_BUNDLE_MARKER] * copies))
    with pytest.raises(ValueError, match="Tauri bundle marker"):
        release_manifest.desktop_hashes(desktop)


def test_update_qualification_packages_bind_embedded_config_and_use_a_separate_gate(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, out = fixture(tmp_path, monkeypatch)
    config_path = root / "apps/desktop/tauri.conf.json"
    config = json.loads(config_path.read_bytes())
    config["app"] = {"windows": [{"label": "main", "title": "Zoc AI", "width": 1200}]}
    config_path.write_text(json.dumps(config))
    public_key = release_manifest.ROOT / "apps/desktop/src/updater/fixtures/test-key.pub"
    monkeypatch.setenv("ZOC_UPDATE_QUALIFICATION_PUBLIC_KEY", str(public_key))
    monkeypatch.setenv("ZOC_UPDATE_QUALIFICATION_FEED", "https://updates.example.test:8443/updates/")
    monkeypatch.setenv("ZOC_LLAMACPP_GPU", "off")
    overlay, profile = release_manifest.qualification_overlay(config)
    assert overlay["identifier"] == release_manifest.UPDATE_QUALIFICATION_ID
    assert overlay["app"]["windows"] == [
        {"label": "main", "title": "Zoc AI Signed Update Qualification", "width": 1200}
    ]
    linked = root / "target/release/zoc-studio"
    qualified = root / release_manifest.UPDATE_QUALIFICATION_TARGET / "release/zoc-studio"
    qualified.parent.mkdir(parents=True)
    qualified.write_bytes(linked.read_bytes())
    qualified.chmod(0o755)
    with pytest.raises(ValueError, match="does not embed"):
        release_manifest.generate(root, out, qualification=True)

    qualified.write_bytes(qualified.read_bytes() + json.dumps(overlay).encode())
    manifest = release_manifest.generate(root, out, qualification=True)
    assert manifest["updateQualification"] == profile
    assert manifest["qualification"]["updatesEnabled"] is True
    assert verified_evidence(out, qualification=True)[0] == manifest
    with pytest.raises(ValueError, match="build profile"):
        verified_evidence(out)
    linked.write_bytes(qualified.read_bytes())
    with pytest.raises(ValueError, match="Production artifacts"):
        release_manifest.generate(root, out)


@pytest.mark.parametrize("url", [
    "http://updates.example.test/updates/",
    "https://releases.zoc.studio./updates/",
    "https://operator@updates.example.test/updates/",
    "https://updates.example.test/updates/?",
])
def test_update_qualification_requires_a_separate_https_feed(url: str) -> None:
    with pytest.raises(ValueError, match="HTTPS"):
        release_manifest.https_origin(url, feed_base=True)


def test_missing_sidecar_or_package_is_fatal(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, out = fixture(tmp_path, monkeypatch)
    (root / "apps/desktop/binaries/runtime-x86_64-unknown-linux-gnu").unlink()
    with pytest.raises(ValueError, match="runtime"):
        release_manifest.generate(root, out)
    (root / "apps/desktop/binaries/runtime-x86_64-unknown-linux-gnu").write_bytes(b"runtime")
    (root / "apps/desktop/binaries/runtime-x86_64-unknown-linux-gnu").chmod(0o755)
    (out / "zoc.rpm").unlink()
    with pytest.raises(ValueError, match="rpm"):
        release_manifest.generate(root, out)


def test_dirty_source_cannot_be_release_source(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, _ = fixture(tmp_path, monkeypatch)
    monkeypatch.setattr(
        release_manifest,
        "git",
        lambda _root, *args: " M code.ts" if args[0] == "status" else "a" * 40,
    )
    with pytest.raises(ValueError, match="clean checkout"):
        release_manifest.source_identity(root, require_tag=True)


def test_failed_generation_does_not_publish_partial_evidence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, out = fixture(tmp_path, monkeypatch)
    (out / "zoc.rpm").unlink()
    with pytest.raises(ValueError, match="rpm"):
        release_manifest.generate(root, out)
    assert not (out / "dependency-locks").exists()
    assert not (out / "PROVENANCE.json").exists()
    assert not (out / "SHA256SUMS").exists()


@pytest.mark.parametrize("kind", ["frontend-file", "frontend-directory", "lock", "output"])
def test_manifest_rejects_symlinked_inputs_or_evidence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    root, out = fixture(tmp_path, monkeypatch)
    if kind == "frontend-file":
        (root / "apps/frontend/dist/link.js").symlink_to(root / "VERSION")
    elif kind == "frontend-directory":
        frontend = root / "apps/frontend/dist"
        frontend.rename(frontend.with_name("real-dist"))
        frontend.symlink_to(frontend.with_name("real-dist"), target_is_directory=True)
    elif kind == "lock":
        (root / "uv.lock").unlink()
        (root / "uv.lock").symlink_to(root / "VERSION")
    else:
        (out / "dependency-locks").symlink_to(tmp_path, target_is_directory=True)
    with pytest.raises(ValueError, match="symlink"):
        release_manifest.generate(root, out)


@pytest.mark.parametrize(
    "kind", ["fake-gz", "duplicate", "empty", "not-executable", "invalid-version"]
)
def test_manifest_refuses_ambiguous_or_invalid_build_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    root, out = fixture(tmp_path, monkeypatch)
    if kind == "fake-gz":
        (out / "zoc.tar.gz").rename(out / "unrelated.gz")
    elif kind == "duplicate":
        (out / "old.deb").write_bytes(b"stale")
    elif kind == "empty":
        (root / "target/release/zoc-studio").write_bytes(b"")
    elif kind == "not-executable":
        (root / "target/release/zoc-studio").chmod(0o644)
    else:
        (root / "VERSION").write_text("1.0.0\n2.0.0")
    with pytest.raises(ValueError):
        release_manifest.generate(root, out)


def test_regeneration_leaves_only_current_complete_evidence(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    root, out = fixture(tmp_path, monkeypatch)
    release_manifest.generate(root, out)
    (root / "uv.lock").write_text("updated locked dependencies")
    release_manifest.generate(root, out)
    manifest = json.loads((out / "PROVENANCE.json").read_text())
    assert (out / "dependency-locks/uv.lock").read_text() == "updated locked dependencies"
    assert not list(out.glob(".release-evidence-*"))
    assert next(
        entry["sha256"] for entry in manifest["dependencies"] if entry["path"].endswith("uv.lock")
    ) == release_manifest.digest(out / "dependency-locks/uv.lock")


@pytest.mark.parametrize("kind", ["valid", "wrong-build", "wrong-backend", "wrong-checkout"])
def test_engine_provenance_requires_the_pinned_checkout_and_matching_build_stamp(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, kind: str
) -> None:
    root, out = fixture(tmp_path, monkeypatch)
    config = root / "apps/desktop/tauri.conf.json"
    document = json.loads(config.read_text())
    document["bundle"]["externalBin"].append("binaries/llama-server")
    config.write_text(json.dumps(document))
    path = root / "apps/desktop/binaries/llama-server-x86_64-unknown-linux-gnu"
    path.write_bytes(b"tested engine")
    path.chmod(0o755)
    stamp = path.with_suffix(".commit")
    stamp.write_text("b" * 40 if kind == "wrong-build" else "a" * 40)
    (root / "vendor/llama.cpp").mkdir(parents=True)
    if kind == "wrong-backend":
        monkeypatch.setenv("ZOC_LLAMACPP_GPU", "vulkan")
    if kind == "wrong-checkout":
        monkeypatch.setattr(
            release_manifest,
            "git",
            lambda location, *args: (
                ""
                if args[0] == "status"
                else "b" * 40
                if location.name == "llama.cpp"
                else "a" * 40
            ),
        )
    if kind == "valid":
        manifest = release_manifest.generate(root, out)
        assert manifest["engine"]["buildKey"] == "a" * 40
    else:
        with pytest.raises(ValueError, match="engine"):
            release_manifest.generate(root, out)
