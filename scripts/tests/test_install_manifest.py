"""The prebuilt manifest — P3 item 20.

What is worth asserting here is the *judgement*, not the JSON: a range is not a pin, an unknown kind is
an error rather than a default, a digest mismatch refuses the install, and a missing digest is reported
instead of passing silently. The manifest's own contents get one test — that every row it ships is
pinned and resolvable — so a hand edit that breaks a URL template fails here rather than on a developer's
machine.
"""

from __future__ import annotations

import hashlib
import json
import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from install_manifest import (
    MANIFEST,
    ManifestError,
    artifact,
    digest_of,
    host_key,
    load,
    npm_spec,
    pypi_spec,
    validate,
    verify,
    version_of,
)


def test_the_shipped_manifest_is_valid_and_pinned() -> None:
    manifest = load()
    assert manifest["tools"], "the manifest ships no tools"
    for name in manifest["tools"]:
        assert version_of(name, manifest), f"{name} has no version"


def test_the_shipped_manifest_resolves_every_platform() -> None:
    manifest = load()
    for key in manifest["tools"]["rust-analyzer"]["targets"]:
        resolved = artifact("rust-analyzer", key, manifest)
        # The version reaches the URL: a template that stopped interpolating it would download
        # whatever `latest` points at while looking correct.
        assert resolved["version"] in resolved["url"]
        assert resolved["url"].startswith("https://")


def test_specs_are_exact() -> None:
    assert npm_spec("typescript") == f"typescript@{version_of('typescript')}"
    assert pypi_spec("pyright") == f"pyright=={version_of('pyright')}"


def test_a_range_is_not_a_pin() -> None:
    for bad in ("latest", "^4.4.0", "~1.2", ">=1.0"):
        with pytest.raises(ManifestError, match="range"):
            validate({"tools": {"x": {"kind": "npm", "version": bad}}})


def test_an_unknown_kind_is_refused() -> None:
    # Not defaulted: a typo would otherwise resolve to nothing and report success.
    with pytest.raises(ManifestError, match="unknown kind"):
        validate({"tools": {"x": {"kind": "tarball", "version": "1.0.0"}}})


def test_a_release_row_needs_a_template_and_targets() -> None:
    with pytest.raises(ManifestError, match="url must be a template"):
        validate(
            {"tools": {"x": {"kind": "release-artifact", "version": "1", "url": "https://x/y"}}}
        )
    with pytest.raises(ManifestError, match="targets"):
        validate(
            {
                "tools": {
                    "x": {
                        "kind": "release-artifact",
                        "version": "1",
                        "url": "https://x/{version}",
                    }
                }
            }
        )


def test_a_malformed_digest_is_refused() -> None:
    with pytest.raises(ManifestError, match="malformed sha256"):
        validate(
            {
                "tools": {
                    "x": {
                        "kind": "release-artifact",
                        "version": "1",
                        "url": "https://x/{version}",
                        "targets": {"linux-x86_64": {"target": "t", "sha256": "abc"}},
                    }
                }
            }
        )


def _manifest_with_digest(digest: str | None) -> dict:
    return {
        "tools": {
            "tool": {
                "kind": "release-artifact",
                "version": "1.0.0",
                "url": "https://example.invalid/{version}/{target}.gz",
                "targets": {host_key(): {"target": "t", "sha256": digest}},
            }
        }
    }


def test_a_matching_digest_passes_and_a_wrong_one_refuses(tmp_path: Path, monkeypatch) -> None:
    blob = tmp_path / "artifact.gz"
    blob.write_bytes(b"prebuilt bytes")
    good = hashlib.sha256(b"prebuilt bytes").hexdigest()

    monkeypatch.setattr("install_manifest.load", lambda path=MANIFEST: _manifest_with_digest(good))
    assert "matches" in verify("tool", blob)

    wrong = "0" * 64
    monkeypatch.setattr("install_manifest.load", lambda path=MANIFEST: _manifest_with_digest(wrong))
    # Refused, not warned: a wrong binary must not reach a PATH directory.
    with pytest.raises(ManifestError, match="digest mismatch"):
        verify("tool", blob)


def test_a_missing_digest_is_reported_and_can_be_made_fatal(tmp_path: Path, monkeypatch) -> None:
    blob = tmp_path / "artifact.gz"
    blob.write_bytes(b"unverified")
    monkeypatch.setattr("install_manifest.load", lambda path=MANIFEST: _manifest_with_digest(None))

    # Default: install, and say out loud that nothing was verified.
    assert "not verified" in verify("tool", blob)
    # A release pipeline asks for the strict rule and gets it.
    with pytest.raises(ManifestError, match="require-digest"):
        verify("tool", blob, require=True)


def test_an_unsupported_platform_says_so(monkeypatch) -> None:
    monkeypatch.setattr("install_manifest.load", lambda path=MANIFEST: _manifest_with_digest(None))
    with pytest.raises(ManifestError, match="no prebuilt for"):
        artifact("tool", "plan9-vax")


def test_host_keys_are_normalised() -> None:
    assert host_key("Linux", "AMD64") == "linux-x86_64"
    assert host_key("Darwin", "arm64") == "darwin-arm64"
    # Linux and macOS name the same ISA differently, and so do the artifacts, so both spellings survive.
    assert host_key("Linux", "aarch64") == "linux-aarch64"


def test_digest_of_reads_in_chunks(tmp_path: Path) -> None:
    blob = tmp_path / "big"
    payload = b"x" * (3 * 1024 * 1024 + 7)
    blob.write_bytes(payload)
    assert digest_of(blob) == hashlib.sha256(payload).hexdigest()


def test_a_corrupt_manifest_is_an_error_not_a_shrug(tmp_path: Path) -> None:
    broken = tmp_path / "prebuilts.json"
    broken.write_text("{not json", encoding="utf-8")
    with pytest.raises(ManifestError, match="not valid JSON"):
        load(broken)
    with pytest.raises(ManifestError, match="no prebuilt manifest"):
        load(tmp_path / "absent.json")
    assert json.loads(MANIFEST.read_text(encoding="utf-8"))["tools"]
