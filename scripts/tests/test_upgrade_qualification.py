"""Feature: zoc-agent-chat-rebuild — file evidence cannot imply installed upgrade success."""

from __future__ import annotations

import hashlib
import io
import json
import os
import shutil
import stat
import sys
import tarfile
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import upgrade_qualification as upgrade
from release_manifest import UPDATE_QUALIFICATION_ID


def sha(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def json_file(path: Path, value: dict[str, Any]) -> str:
    data = upgrade.encoded(value)
    path.write_bytes(data)
    return sha(data)


def fixture(tmp_path: Path) -> tuple[Path, str, dict[str, Any], dict[str, bytes], dict[str, bytes]]:
    roots = {name: tmp_path / name for name in upgrade.ROOTS}
    for path in roots.values():
        path.mkdir()
    binaries = tmp_path / "bin"
    binaries.mkdir()
    prior = {name: ("old " + name).encode() for name in upgrade.EXECUTABLES}
    candidate = {name: ("new " + name).encode() for name in upgrade.EXECUTABLES}
    for name, data in prior.items():
        (binaries / name).write_bytes(data)
        (binaries / name).chmod(0o755)
    references = {}
    for phase, version, commit, values in (
        ("prior", "1.0.0", "a", prior),
        ("candidate", "1.1.0", "b", candidate),
    ):
        path = tmp_path / (phase + ".json")
        manifest = {
            "schemaVersion": 1,
            "source": {
                "version": version,
                "commit": commit * 40,
                "tag": "v" + version,
                "dirty": False,
            },
            "platform": {"os": "linux", "target": "x86_64-unknown-linux-gnu"},
            "qualification": {"updatesEnabled": False},
            "executables": [
                {"name": name, "sha256": sha(data), "bytes": len(data)}
                for name, data in sorted(values.items())
            ],
        }
        references[phase] = {"path": str(path), "sha256": json_file(path, manifest)}
    paths = {
        "settings": ("home", ".zoc-studio/config.json", "file"),
        "models": ("models", "selected.gguf", "file"),
        "knowledge": ("home", ".zoc-studio/knowledge/project", "tree"),
        "sessions": ("home", ".zoc-studio/sessions/session/session.json", "file"),
        "drafts": ("home", ".zoc-studio/sessions/session/messages.json", "file"),
        "tasks": ("home", ".zoc-studio/tasks/task.json", "file"),
        "checkpoints": ("workspace", ".zocai/checkpoints/checkpoint", "tree"),
        "secrets": ("home", ".zoc-studio/secrets.vault", "file"),
    }
    entries = []
    for category, (root, relative, kind) in paths.items():
        path = roots[root] / relative
        if kind == "tree":
            path.mkdir(parents=True)
            (path / "manifest.json").write_bytes(("seeded " + category).encode())
            (path / "blob.bin").write_bytes(b"\x00\xffretained original blob")
        else:
            path.parent.mkdir(parents=True, exist_ok=True)
            path.write_bytes(
                b"secret value must never appear in evidence"
                if category == "secrets"
                else ("seeded " + category).encode()
            )
        entries.append(
            {"id": category, "category": category, "root": root, "path": relative, "kind": kind}
        )
    value = {
        "schemaVersion": 1,
        "suite": upgrade.SUITE,
        "fixtureId": "upgrade-fixture",
        "priorRelease": references["prior"],
        "candidateRelease": references["candidate"],
        "installedBinDir": str(binaries),
        "stateRoots": {name: str(path) for name, path in roots.items()},
        "entries": entries,
    }
    path = tmp_path / "contract.json"
    return path, json_file(path, value), value, prior, candidate


def install(value: dict[str, Any], binaries: dict[str, bytes]) -> None:
    for name, data in binaries.items():
        (Path(value["installedBinDir"]) / name).write_bytes(data)


def package_fixture(
    tmp_path: Path, fmt: str
) -> tuple[Path, str, dict[str, Any], dict[str, bytes], dict[str, bytes]]:
    path, _, value, prior, candidate = fixture(tmp_path)
    native_dir = Path(value.pop("installedBinDir"))
    value.update(schemaVersion=upgrade.PACKAGE_SCHEMA, suite=upgrade.PACKAGE_SUITE, packageFormat=fmt)
    value["installedBinDirs"] = {}
    for phase, version, binaries in (
        ("prior", "1.0.0", prior),
        ("candidate", "1.1.0", candidate),
    ):
        reference = value[phase + "Release"]
        manifest_path = Path(reference["path"])
        manifest = json.loads(manifest_path.read_bytes())
        package = tmp_path / f"zoc-ai-{version}{upgrade.SUFFIX[fmt]}"
        if fmt == "portable":
            layout = f"zoc-studio-{version}"
            with tarfile.open(package, "w:gz") as archive:
                for name, data in sorted(binaries.items()):
                    item = tarfile.TarInfo(f"{layout}/bin/{name}")
                    item.mode, item.size = 0o755, len(data)
                    archive.addfile(item, io.BytesIO(data))
            installed = tmp_path / "installations" / layout / "bin"
            if phase == "prior":
                installed.parent.mkdir(parents=True)
                native_dir.rename(installed)
        else:
            installed = native_dir
            package.write_text(
                f"zoc-ai\t{version}\tamd64" if fmt == "deb" else f"zoc-ai\t0\t{version}\t1\tx86_64"
            )
        value["installedBinDirs"][phase] = str(installed)
        reference["packagePath"] = str(package)
        payload = package.read_bytes()
        manifest["assets"] = [
            {
                "name": package.name if other == fmt else f"zoc-ai-{version}{suffix}",
                "sha256": sha(payload),
                "bytes": len(payload),
            }
            for other, suffix in upgrade.SUFFIX.items()
        ]
        reference["sha256"] = json_file(manifest_path, manifest)
    return path, json_file(path, value), value, prior, candidate


@pytest.mark.parametrize("state", ["valid", "different-backend", "different-feed", "implicit"])
def test_update_qualification_contract_requires_a_matching_explicit_profile(
    tmp_path: Path, state: str
) -> None:
    path, _, value, _, _ = package_fixture(tmp_path, "rpm")
    if state != "implicit":
        value["updateQualification"] = True
    for label in ("priorRelease", "candidateRelease"):
        reference = value[label]
        manifest_path = Path(reference["path"])
        manifest = json.loads(manifest_path.read_bytes())
        differs = label == "candidateRelease"
        manifest["qualification"]["updatesEnabled"] = True
        manifest["engine"] = {"backend": "vulkan" if differs and state == "different-backend" else "off"}
        host = "other" if differs and state == "different-feed" else "trial"
        manifest["updateQualification"] = {
            "appIdentifier": UPDATE_QUALIFICATION_ID,
            "feedBase": f"https://{host}.example.test/updates/",
            "publicKeySha256": "f" * 64,
            "publicKeyId": "1" * 16,
        }
        reference["sha256"] = json_file(manifest_path, manifest)
    pinned = json_file(path, value)
    if state == "valid":
        loaded = upgrade.contract(path, pinned)
        assert loaded["prior"]["updateQualification"] == loaded["candidate"]["updateQualification"]
        assert loaded["prior"]["engineBackend"] == "off"
    else:
        with pytest.raises(upgrade.PreservationError, match="profile"):
            upgrade.contract(path, pinned)


def install_candidate(value: dict[str, Any], binaries: dict[str, bytes]) -> None:
    root = Path(value["installedBinDirs"]["candidate"])
    root.mkdir(parents=True, exist_ok=True)
    for name, data in binaries.items():
        (root / name).write_bytes(data)
        (root / name).chmod(0o755)


def native_queries(
    monkeypatch: pytest.MonkeyPatch, fmt: str, state: dict[str, str]
) -> None:
    def query(command: list[str], *, descriptors: tuple[int, ...] = ()) -> str:
        if descriptors:
            [descriptor] = descriptors
            assert command[-1] == f"/proc/self/fd/{descriptor}"
            assert command[0] == ("/usr/bin/dpkg-deb" if fmt == "deb" else "/usr/bin/rpm")
            return os.pread(descriptor, 128, 0).decode()
        if fmt == "rpm":
            assert command[:3] == ["/usr/bin/rpm", "--noplugins", "-qf"]
            name = "wrong-owner" if Path(command[-1]).name == state.get("wrongOwner") else "zoc-ai"
            return f'{name}\t0\t{state["version"]}\t1\tx86_64'
        assert command[0] == "/usr/bin/dpkg-query"
        if command[1] == "--search":
            paths = command[2:]
            assert {Path(path).name for path in paths} == upgrade.EXECUTABLES
            return "\n".join(
                f'{"wrong-owner" if Path(path).name == state.get("wrongOwner") else "zoc-ai:amd64"}: {path}'
                for path in paths
            )
        assert command[-2:] == ["--show", "zoc-ai:amd64"]
        return f'zoc-ai\t{state["version"]}\tamd64\t{state.get("status", "installed")}'

    monkeypatch.setattr(upgrade, "package_query", query)


@pytest.mark.parametrize("fmt", ["deb", "rpm", "portable"])
def test_packaged_transition_binds_two_archives_and_preserves_seeded_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fmt: str
) -> None:
    path, pinned, value, _, candidate = package_fixture(tmp_path, fmt)
    originals = source_files(value)
    state = {"version": "1.0.0"}
    if fmt != "portable":
        native_queries(monkeypatch, fmt, state)
    before_path = tmp_path / "before.json"
    before = upgrade.capture_inventory(path, pinned, "before")
    before_hash = upgrade.publish(before_path, before)
    install_candidate(value, candidate)
    state["version"] = "1.1.0"
    after_path = tmp_path / "after.json"
    after = upgrade.capture_inventory(path, pinned, "after")
    after_hash = upgrade.publish(after_path, after)
    result = upgrade.verify_preservation(
        path, pinned, before_path, before_hash, after_path, after_hash
    )
    assert result["packages"] == {"prior": before["package"], "candidate": after["package"]}
    assert before["package"]["archive"] != after["package"]["archive"]
    assert before["package"]["format"] == after["package"]["format"] == fmt
    assert result["installedUpgradeQualified"] is False and result["updatesEnabled"] is False
    assert result["status"] == "preserved" and source_files(value) == originals
    assert result["requiredInstalledChecks"] == [
        "mounted-state-reopen",
        "secret-service-reopen",
        "interrupted-install",
    ]
    if fmt == "portable":
        assert after["package"]["identity"] == {"layout": "zoc-studio-1.1.0/bin"}


@pytest.mark.parametrize(
    ("fmt", "problem"),
    [("deb", "version"), ("deb", "status"), ("deb", "owner"), ("rpm", "version"), ("rpm", "owner")],
)
def test_native_database_must_confirm_exact_fully_installed_package_and_all_owners(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fmt: str, problem: str
) -> None:
    path, pinned, value, _, candidate = package_fixture(tmp_path, fmt)
    install_candidate(value, candidate)
    state = {"version": "1.0.0" if problem == "version" else "1.1.0"}
    if problem == "owner":
        state["wrongOwner"] = "llama-server"
    if problem == "status":
        state["status"] = "unpacked"
    native_queries(monkeypatch, fmt, state)
    with pytest.raises(upgrade.PreservationError, match=r"fully installed|ownership"):
        upgrade.capture_inventory(path, pinned, "after")


def test_portable_before_rejects_preexisting_candidate(tmp_path: Path) -> None:
    path, pinned, value, _, candidate = package_fixture(tmp_path, "portable")
    install_candidate(value, candidate)
    with pytest.raises(upgrade.PreservationError, match="already exists"):
        upgrade.capture_inventory(path, pinned, "before")


def test_new_application_bytes_do_not_qualify_same_native_package_version(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path, _, value, _, candidate = package_fixture(tmp_path, "deb")
    reference = value["candidateRelease"]
    archive = Path(reference["packagePath"])
    manifest_path = Path(reference["path"])
    data = archive.read_bytes().replace(b"1.1.0", b"1.0.0")
    archive.write_bytes(data)
    manifest = json.loads(manifest_path.read_bytes())
    [asset] = [entry for entry in manifest["assets"] if entry["name"] == archive.name]
    asset["sha256"] = sha(data)
    reference["sha256"] = json_file(manifest_path, manifest)
    pinned = json_file(path, value)
    native_queries(monkeypatch, "deb", {"version": "1.0.0"})
    before_path = tmp_path / "before.json"
    before_hash = upgrade.publish(before_path, upgrade.capture_inventory(path, pinned, "before"))
    install_candidate(value, candidate)
    after_path = tmp_path / "after.json"
    after_hash = upgrade.publish(after_path, upgrade.capture_inventory(path, pinned, "after"))
    with pytest.raises(upgrade.PreservationError, match="new version of the same package"):
        upgrade.verify_preservation(path, pinned, before_path, before_hash, after_path, after_hash)


def test_portable_archive_sha_and_payload_have_to_match(tmp_path: Path) -> None:
    path, pinned, value, _, _ = package_fixture(tmp_path, "portable")
    reference = value["priorRelease"]
    package = Path(reference["packagePath"])
    bad = b"x" * package.stat().st_size
    package.write_bytes(bad)
    with pytest.raises(upgrade.PreservationError, match="Archive bytes differ"):
        upgrade.capture_inventory(path, pinned, "before")
    manifest_path = Path(reference["path"])
    manifest = json.loads(manifest_path.read_bytes())
    [asset] = [item for item in manifest["assets"] if item["name"] == package.name]
    asset["sha256"] = sha(bad)
    reference["sha256"] = json_file(manifest_path, manifest)
    with pytest.raises(upgrade.PreservationError, match="Portable archive payload"):
        upgrade.capture_inventory(path, json_file(path, value), "before")


def test_cli_keeps_output_outside_both_portable_installations(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: Any
) -> None:
    path, pinned, value, _, candidate = package_fixture(tmp_path, "portable")
    install_candidate(value, candidate)
    for binary_dir in value["installedBinDirs"].values():
        output = Path(binary_dir).parent / "upgrade-report.json"
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "upgrade",
                "capture-after",
                "--contract",
                str(path),
                "--contract-sha256",
                pinned,
                "--output",
                str(output),
            ],
        )
        assert upgrade.main() == 2 and not output.exists()
        assert "outside the observed" in capsys.readouterr().out


def test_portable_reapproved_capture_cannot_change_archive_or_installation_identity(
    tmp_path: Path,
) -> None:
    path, pinned, value, _, candidate = package_fixture(tmp_path, "portable")
    before_path = tmp_path / "before.json"
    before_hash = upgrade.publish(before_path, upgrade.capture_inventory(path, pinned, "before"))
    install_candidate(value, candidate)
    after_path = tmp_path / "after.json"
    changed = upgrade.capture_inventory(path, pinned, "after")
    changed["package"]["identity"]["layout"] = "zoc-studio-1.0.0/bin"
    after_hash = json_file(after_path, changed)
    with pytest.raises(upgrade.PreservationError, match="Captured package identity"):
        upgrade.verify_preservation(path, pinned, before_path, before_hash, after_path, after_hash)


def source_files(value: dict[str, Any]) -> dict[str, tuple[bytes, int, int]]:
    return {
        str(path): (path.read_bytes(), path.stat().st_mode, path.stat().st_ino)
        for root in value["stateRoots"].values()
        for path in Path(root).rglob("*")
        if path.is_file()
    }


def captures(
    tmp_path: Path, change: Any = None
) -> tuple[dict[str, Any], dict[str, Any], tuple[Path, str, Path, str, Path, str]]:
    path, pinned, value, _, candidate = fixture(tmp_path)
    before = upgrade.capture_inventory(path, pinned, "before")
    before_path = tmp_path / "before.json"
    before_hash = upgrade.publish(before_path, before)
    if change is not None:
        change(value)
    install(value, candidate)
    after = upgrade.capture_inventory(path, pinned, "after")
    after_path = tmp_path / "after.json"
    after_hash = upgrade.publish(after_path, after)
    return before, after, (path, pinned, before_path, before_hash, after_path, after_hash)


def seed(value: dict[str, Any], category: str) -> Path:
    entry = next(entry for entry in value["entries"] if entry["category"] == category)
    path = Path(value["stateRoots"][entry["root"]]) / entry["path"]
    return path / "manifest.json" if entry["kind"] == "tree" else path


def test_pinned_binary_transition_preserves_all_categories_without_exposing_values(
    tmp_path: Path,
) -> None:
    path, pinned, value, _, candidate = fixture(tmp_path)
    originals = source_files(value)
    before = upgrade.capture_inventory(path, pinned, "before")
    before_path = tmp_path / "before.json"
    before_hash = upgrade.publish(before_path, before)
    install(value, candidate)
    after = upgrade.capture_inventory(path, pinned, "after")
    after_path = tmp_path / "after.json"
    after_hash = upgrade.publish(after_path, after)
    result = upgrade.verify_preservation(
        path, pinned, before_path, before_hash, after_path, after_hash
    )
    assert result["status"] == "preserved" and result["changes"] == [] and result["additions"] == []
    assert set(result["categories"]) == set(upgrade.CATEGORIES)
    assert (
        result["binaryTransitionVerified"] is True
        and result["installedUpgradeQualified"] is False
        and result["updatesEnabled"] is False
    )
    assert result["requiredInstalledChecks"] == [
        "mounted-state-reopen",
        "secret-service-reopen",
        "interrupted-install",
        "package-install-identity",
    ]
    assert source_files(value) == originals
    for record in (before, after, result):
        encoded = upgrade.encoded(record)
        assert (
            b"secret value must never appear" not in encoded and b"seeded settings" not in encoded
        )
    secret = next(record for record in before["records"] if record["category"] == "secrets")
    assert secret["sha256"] == sha(originals[str(seed(value, "secrets"))][0])
    assert upgrade.publish(before_path, before) == before_hash
    assert before_path.read_bytes() == upgrade.encoded(before)


@pytest.mark.parametrize("category", upgrade.CATEGORIES)
def test_changed_category_is_reported_without_repair_or_secret_content(
    tmp_path: Path, category: str
) -> None:
    def change(value: dict[str, Any]) -> None:
        seed(value, category).write_bytes(b"changed private value")

    _, _, references = captures(tmp_path, change)
    report = upgrade.verify_preservation(*references)
    assert report["status"] == "changed" and report["installedUpgradeQualified"] is False
    assert any(
        record["category"] == category and record["reason"] == "content-or-permissions-changed"
        for record in report["changes"]
    )
    assert b"changed private value" not in upgrade.encoded(report)


@pytest.mark.parametrize("category", upgrade.CATEGORIES)
def test_whole_missing_category_is_observed_and_refuses_preservation(
    tmp_path: Path, category: str
) -> None:
    def remove(value: dict[str, Any]) -> None:
        entry = next(entry for entry in value["entries"] if entry["category"] == category)
        path = Path(value["stateRoots"][entry["root"]]) / entry["path"]
        if path.is_dir():
            shutil.rmtree(path)
        else:
            path.unlink()

    _, after, references = captures(tmp_path, remove)
    report = upgrade.verify_preservation(*references)
    assert category in after["missingEntries"] and report["status"] == "changed"
    assert any(
        record["category"] == category and record["reason"] == "missing"
        for record in report["changes"]
    )


def test_added_state_is_recorded_without_invalidating_original_preservation(tmp_path: Path) -> None:
    def add(value: dict[str, Any]) -> None:
        (seed(value, "knowledge").parent / "new-document.json").write_bytes(b"new seeded state")

    _, _, references = captures(tmp_path, add)
    report = upgrade.verify_preservation(*references)
    assert report["status"] == "preserved" and len(report["additions"]) == 1
    assert report["additions"][0]["category"] == "knowledge"


def test_secret_permission_change_is_detected_without_rewriting_it(tmp_path: Path) -> None:
    changed: Path | None = None

    def permissions(value: dict[str, Any]) -> None:
        nonlocal changed
        changed = seed(value, "secrets")
        changed.chmod(0o600)

    _, _, references = captures(tmp_path, permissions)
    report = upgrade.verify_preservation(*references)
    assert report["status"] == "changed" and report["changes"][0]["category"] == "secrets"
    assert changed is not None and changed.stat().st_mode & 0o777 == 0o600


@pytest.mark.parametrize("phase", ["before", "after"])
def test_capture_requires_the_corresponding_installed_bytes(tmp_path: Path, phase: str) -> None:
    path, pinned, value, prior, candidate = fixture(tmp_path)
    install(value, candidate if phase == "before" else prior)
    with pytest.raises(upgrade.PreservationError, match="Installed executable"):
        upgrade.capture_inventory(path, pinned, phase)


@pytest.mark.parametrize(
    "change",
    [
        lambda value: value.update({"schemaVersion": True}),
        lambda value: value.update({"fixtureId": "../fixture"}),
        lambda value: value.update({"suite": "unknown"}),
        lambda value: value.update({"launchCommand": "unapproved installer"}),
        lambda value: value["entries"].pop(),
        lambda value: value["entries"].append(value["entries"][0].copy()),
        lambda value: value["entries"][0].update({"root": []}),
        lambda value: value["entries"][0].update({"kind": []}),
        lambda value: value["entries"][0].update({"path": "../secrets"}),
        lambda value: value["entries"][0].update({"path": "a//b"}),
        lambda value: value["entries"][0].update({"path": "/absolute"}),
        lambda value: value["stateRoots"].update({"home": "relative"}),
    ],
)
def test_malformed_runner_contract_is_refused_before_capture(tmp_path: Path, change: Any) -> None:
    path, _, value, _, _ = fixture(tmp_path)
    change(value)
    pinned = json_file(path, value)
    with pytest.raises(upgrade.PreservationError):
        upgrade.capture_inventory(path, pinned, "before")


@pytest.mark.parametrize(
    "change",
    [
        lambda value: value.update({"schemaVersion": 2}),
        lambda value: value["source"].update({"dirty": True}),
        lambda value: value["source"].update({"commit": "unidentified"}),
        lambda value: value["source"].update({"tag": "wrong-tag"}),
        lambda value: value["source"].update({"version": "1.0.0", "tag": "v1.0.0"}),
        lambda value: value["source"].update({"version": "0.9.0", "tag": "v0.9.0"}),
        lambda value: value["source"].update({"version": "1.1.0-01", "tag": "v1.1.0-01"}),
        lambda value: value["platform"].update({"target": "aarch64-unknown-linux-gnu"}),
        lambda value: value["qualification"].update({"updatesEnabled": True}),
        lambda value: value["executables"].pop(),
        lambda value: value["executables"][0].update({"bytes": True}),
    ],
)
def test_invalid_or_non_upgrade_release_metadata_is_refused(tmp_path: Path, change: Any) -> None:
    path, _, value, _, _ = fixture(tmp_path)
    reference = value["candidateRelease"]
    manifest_path = Path(reference["path"])
    manifest = json.loads(manifest_path.read_bytes())
    change(manifest)
    reference["sha256"] = json_file(manifest_path, manifest)
    pinned = json_file(path, value)
    with pytest.raises(upgrade.PreservationError):
        upgrade.contract(path, pinned)


def test_semantic_version_precedence_and_same_binary_restart_are_checked(tmp_path: Path) -> None:
    assert (
        upgrade.version_key("1.2.3-alpha.2")
        < upgrade.version_key("1.2.3-alpha.10")
        < upgrade.version_key("1.2.3-beta")
        < upgrade.version_key("1.2.3")
    )
    assert upgrade.version_key("1.2.3+build.1") == upgrade.version_key("1.2.3+build.2")
    path, _, value, prior, _ = fixture(tmp_path)
    manifest_path = Path(value["candidateRelease"]["path"])
    manifest = json.loads(manifest_path.read_bytes())
    desktop = next(record for record in manifest["executables"] if record["name"] == "zoc-studio")
    desktop.update({"sha256": sha(prior["zoc-studio"]), "bytes": len(prior["zoc-studio"])})
    value["candidateRelease"]["sha256"] = json_file(manifest_path, manifest)
    with pytest.raises(upgrade.PreservationError, match="same-binary"):
        upgrade.contract(path, json_file(path, value))


@pytest.mark.parametrize(
    "artifact",
    ["contract", "prior-manifest", "candidate-manifest", "before-capture", "after-capture"],
)
def test_changed_pinned_evidence_is_refused(tmp_path: Path, artifact: str) -> None:
    _, _, references = captures(tmp_path)
    contract_path, _, before_path, _, after_path, _ = references
    value = json.loads(contract_path.read_bytes())
    selected = {
        "contract": contract_path,
        "prior-manifest": Path(value["priorRelease"]["path"]),
        "candidate-manifest": Path(value["candidateRelease"]["path"]),
        "before-capture": before_path,
        "after-capture": after_path,
    }[artifact]
    selected.chmod(0o600)
    selected.write_bytes(selected.read_bytes() + b" ")
    with pytest.raises(upgrade.PreservationError, match="Pinned evidence hash"):
        upgrade.verify_preservation(*references)


@pytest.mark.parametrize(
    "change",
    [
        lambda value: value.update({"schemaVersion": True}),
        lambda value: value.update({"phase": "before"}),
        lambda value: value.update({"contractSha256": "a" * 64}),
        lambda value: value["records"].append(value["records"][0].copy()),
        lambda value: value["records"][0].update({"bytes": True}),
        lambda value: value["records"][0].update({"mode": True}),
        lambda value: value["records"][0].update({"uid": -1}),
        lambda value: value["records"][0].update({"path": "../escaped"}),
        lambda value: value["records"].pop(),
        lambda value: value["missingEntries"].append("unknown"),
        lambda value: value["installedExecutables"].pop(),
    ],
)
def test_invalid_captured_observations_cannot_pass_even_when_their_hash_is_reapproved(
    tmp_path: Path, change: Any
) -> None:
    _, after, references = captures(tmp_path)
    path, pinned, before_path, before_hash, after_path, _ = references
    after_path.chmod(0o600)
    change(after)
    after_hash = json_file(after_path, after)
    with pytest.raises(upgrade.PreservationError):
        upgrade.verify_preservation(path, pinned, before_path, before_hash, after_path, after_hash)


@pytest.mark.parametrize(
    "target", ["root", "ancestor", "seed-file", "tree-leaf", "binary", "manifest"]
)
def test_symlinks_and_ancestor_redirection_cannot_supply_state_evidence(
    tmp_path: Path, target: str
) -> None:
    path, pinned, value, _, _ = fixture(tmp_path)
    outside = tmp_path / "outside"
    outside.mkdir()
    (outside / "sentinel").write_bytes(b"unchanged outside")
    if target == "root":
        home = Path(value["stateRoots"]["home"])
        home.rename(home.with_name("retained-home"))
        home.symlink_to(outside, target_is_directory=True)
    elif target == "ancestor":
        parent = seed(value, "settings").parent
        parent.rename(parent.with_name("retained-state"))
        parent.symlink_to(outside, target_is_directory=True)
    else:
        selected = (
            seed(value, "settings")
            if target == "seed-file"
            else seed(value, "knowledge")
            if target == "tree-leaf"
            else Path(value["installedBinDir"]) / "zoc-studio"
            if target == "binary"
            else Path(value["priorRelease"]["path"])
        )
        external = outside / "external"
        external.write_bytes(selected.read_bytes())
        selected.unlink()
        selected.symlink_to(external)
    originals = {file.name: file.read_bytes() for file in outside.iterdir()}
    with pytest.raises((upgrade.PreservationError, OSError)):
        upgrade.capture_inventory(path, pinned, "before")
    assert {file.name: file.read_bytes() for file in outside.iterdir()} == originals


@pytest.mark.parametrize("kind", ["missing", "empty-tree", "fifo", "wrong-kind"])
def test_baseline_requires_real_regular_seeded_state(tmp_path: Path, kind: str) -> None:
    path, pinned, value, _, _ = fixture(tmp_path)
    if kind == "empty-tree":
        tree = seed(value, "knowledge").parent
        shutil.rmtree(tree)
        tree.mkdir()
    else:
        selected = seed(value, "settings")
        selected.unlink()
        if kind == "fifo":
            os.mkfifo(selected)
        elif kind == "wrong-kind":
            selected.mkdir()
    with pytest.raises(upgrade.PreservationError):
        upgrade.capture_inventory(path, pinned, "before")


@pytest.mark.parametrize("bound", ["file", "total", "nodes", "depth", "json"])
def test_inventory_limits_refuse_before_unbounded_reads(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, bound: str
) -> None:
    path, pinned, value, _, _ = fixture(tmp_path)
    if bound == "file":
        seed(value, "models").write_bytes(b"x" * 101)
        monkeypatch.setattr(upgrade, "MAX_FILE_BYTES", 100)
    elif bound == "total":
        monkeypatch.setattr(upgrade, "MAX_TOTAL_BYTES", 1)
    elif bound == "nodes":
        monkeypatch.setattr(upgrade, "MAX_NODES", 2)
    elif bound == "depth":
        nested = seed(value, "knowledge").parent / "deep" / "nested"
        nested.mkdir(parents=True)
        (nested / "file").write_bytes(b"bounded")
        monkeypatch.setattr(upgrade, "MAX_DEPTH", 1)
    else:
        monkeypatch.setattr(upgrade, "MAX_JSON_BYTES", 4)
    with pytest.raises(upgrade.PreservationError):
        upgrade.capture_inventory(path, pinned, "before")


def test_source_mutation_with_restored_mtime_is_refused_before_capture_returns(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path, pinned, value, _, _ = fixture(tmp_path)
    selected = seed(value, "settings")
    reader = upgrade.read_file
    mutated = False

    def read_file(parent: int, name: str, limit: int, *, contents: bool = False) -> Any:
        nonlocal mutated
        result = reader(parent, name, limit, contents=contents)
        if name == selected.name and not mutated:
            original = selected.stat()
            selected.write_bytes(selected.read_bytes().replace(b"seeded", b"mutate"))
            os.utime(selected, ns=(original.st_atime_ns, original.st_mtime_ns))
            mutated = True
        return result

    monkeypatch.setattr(upgrade, "read_file", read_file)
    with pytest.raises(upgrade.PreservationError, match="changed before publication"):
        upgrade.capture_inventory(path, pinned, "before")
    assert mutated


def test_report_publication_never_overwrites_existing_or_follows_links(tmp_path: Path) -> None:
    path = tmp_path / "report.json"
    value = {"evidence": "safe value"}
    pinned = upgrade.publish(path, value)
    assert pinned == sha(path.read_bytes())
    with pytest.raises(upgrade.PreservationError, match="preserved"):
        upgrade.publish(path, {"different": "preserve first"})
    assert path.read_bytes() == upgrade.encoded(value)
    external = tmp_path / "outside.json"
    external.write_bytes(b"unchanged")
    linked = tmp_path / "linked.json"
    linked.symlink_to(external)
    with pytest.raises(upgrade.PreservationError):
        upgrade.publish(linked, value)
    assert external.read_bytes() == b"unchanged" and not list(tmp_path.glob(".upgrade-evidence-*"))


@pytest.mark.parametrize("mode", [0o600, 0o420, 0o402, 0o666])
def test_identical_writable_evidence_is_refused_without_changing_original(
    tmp_path: Path, mode: int
) -> None:
    output = tmp_path / "report.json"
    value = {"status": "preserved"}
    original = upgrade.encoded(value)
    output.write_bytes(original)
    output.chmod(mode)
    with pytest.raises(upgrade.PreservationError, match="writable and was preserved"):
        upgrade.publish(output, value)
    assert output.read_bytes() == original
    assert stat.S_IMODE(output.stat().st_mode) == mode
    assert not list(tmp_path.glob(".upgrade-evidence-*"))


def test_main_rejects_output_inside_observed_state_without_launching_or_writing(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: Any
) -> None:
    path, pinned, value, _, _ = fixture(tmp_path)
    output = Path(value["stateRoots"]["home"]) / "unsafe-output.json"
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "upgrade",
            "capture-before",
            "--contract",
            str(path),
            "--contract-sha256",
            pinned,
            "--output",
            str(output),
        ],
    )
    assert upgrade.main() == 2 and not output.exists()
    assert "outside the observed" in capsys.readouterr().out


def test_main_captures_and_verifies_without_claiming_installed_upgrade_pass(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, capsys: Any
) -> None:
    path, pinned, value, _, candidate = fixture(tmp_path)
    before_path, after_path, report_path = (
        tmp_path / name for name in ("before.json", "after.json", "result.json")
    )
    base = [
        "upgrade",
        "capture-before",
        "--contract",
        str(path),
        "--contract-sha256",
        pinned,
        "--output",
        str(before_path),
    ]
    monkeypatch.setattr(sys, "argv", base)
    assert upgrade.main() == 0
    before_hash = json.loads(capsys.readouterr().out)["reportSha256"]
    install(value, candidate)
    monkeypatch.setattr(sys, "argv", [*base[:1], "capture-after", *base[2:-1], str(after_path)])
    assert upgrade.main() == 0
    after_hash = json.loads(capsys.readouterr().out)["reportSha256"]
    monkeypatch.setattr(
        sys,
        "argv",
        [
            "upgrade",
            "verify",
            "--contract",
            str(path),
            "--contract-sha256",
            pinned,
            "--before",
            str(before_path),
            "--before-sha256",
            before_hash,
            "--after",
            str(after_path),
            "--after-sha256",
            after_hash,
            "--output",
            str(report_path),
        ],
    )
    assert upgrade.main() == 0
    report = json.loads(report_path.read_bytes())
    assert report["status"] == "preserved" and report["installedUpgradeQualified"] is False
    assert b"secret value must never appear" not in report_path.read_bytes()


@pytest.mark.parametrize("raw", [b'{"suite":"x","suite":"y"}', b'{"field":NaN}', b'{"torn":'])
def test_corrupt_duplicate_and_nonfinite_json_is_refused(tmp_path: Path, raw: bytes) -> None:
    path = tmp_path / "metadata.json"
    path.write_bytes(raw)
    with pytest.raises(upgrade.PreservationError, match="JSON"):
        upgrade.load_json(path, sha(raw))


def test_oversized_semantic_version_and_empty_category_file_are_refused(tmp_path: Path) -> None:
    with pytest.raises(upgrade.PreservationError, match="semantic version"):
        upgrade.version_key("1" * 1000 + ".0.0")
    path, pinned, value, _, _ = fixture(tmp_path)
    seed(value, "models").write_bytes(b"")
    with pytest.raises(upgrade.PreservationError, match="nonempty"):
        upgrade.capture_inventory(path, pinned, "before")


@pytest.mark.parametrize("phase", ["file-sync", "link", "directory-sync"])
def test_report_publication_failure_preserves_originals_and_retry_is_durable(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, phase: str
) -> None:
    output = tmp_path / "report.json"
    value = {"observed": "bounded metadata"}
    fsync, link = os.fsync, os.link
    injected = False

    def failed_sync(fd: int) -> None:
        nonlocal injected
        is_directory = Path(f"/proc/self/fd/{fd}").resolve().is_dir()
        if phase == ("directory-sync" if is_directory else "file-sync"):
            injected = True
            raise OSError("injected evidence synchronization failure")
        fsync(fd)

    def failed_link(*args: Any, **kwargs: Any) -> None:
        nonlocal injected
        if phase == "link":
            injected = True
            raise OSError("injected evidence publication failure")
        link(*args, **kwargs)

    monkeypatch.setattr(os, "fsync", failed_sync)
    monkeypatch.setattr(os, "link", failed_link)
    with pytest.raises(OSError):
        upgrade.publish(output, value)
    assert injected and not list(tmp_path.glob(".upgrade-evidence-*"))
    if output.exists():
        assert output.read_bytes() == upgrade.encoded(value)
    monkeypatch.undo()
    pinned = upgrade.publish(output, value)
    assert pinned == sha(output.read_bytes())


def test_replaced_report_staging_is_preserved_without_publication(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    output = tmp_path / "report.json"
    fsync = os.fsync
    replaced: Path | None = None

    def swap(fd: int) -> None:
        nonlocal replaced
        path = Path(os.readlink(f"/proc/self/fd/{fd}"))
        if replaced is None and path.name.startswith(".upgrade-evidence-"):
            path.rename(path.with_name("retained-owned-stage"))
            path.write_bytes(b"unowned replacement")
            replaced = path
        fsync(fd)

    monkeypatch.setattr(os, "fsync", swap)
    with pytest.raises(upgrade.PreservationError, match="staging changed"):
        upgrade.publish(output, {"private": "metadata"})
    assert replaced is not None and replaced.read_bytes() == b"unowned replacement"
    assert not output.exists()


def test_model_inventory_streams_fixed_size_chunks_without_retaining_contents(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    path = tmp_path / "large.gguf"
    data = b"bounded model bytes" * 100
    path.write_bytes(data)
    fdopen = os.fdopen
    reads: list[int] = []

    class Reader:
        def __init__(self, handle: Any) -> None:
            self.handle = handle

        def __enter__(self) -> Reader:
            return self

        def __exit__(self, *args: Any) -> None:
            self.handle.close()

        def fileno(self) -> int:
            return int(self.handle.fileno())

        def read(self, size: int) -> bytes:
            reads.append(size)
            return bytes(self.handle.read(size))

    def observed(fd: int, *args: Any, **kwargs: Any) -> Any:
        return Reader(fdopen(fd, *args, **kwargs))

    monkeypatch.setattr(upgrade, "CHUNK_BYTES", 7)
    monkeypatch.setattr(os, "fdopen", observed)
    with upgrade.directory(tmp_path) as parent:
        record, contents, _ = upgrade.read_file(parent, path.name, len(data))
    assert contents is None and record["sha256"] == sha(data)
    assert len(reads) > 100 and max(reads) == 7 and min(reads) > 0


def test_changed_owner_is_reported_and_empty_prior_seed_is_refused(tmp_path: Path) -> None:
    before, after, references = captures(tmp_path)
    path, pinned, before_path, before_hash, after_path, _ = references
    secret = next(record for record in after["records"] if record["category"] == "secrets")
    secret["uid"] += 1
    after_path.chmod(0o600)
    after_hash = json_file(after_path, after)
    report = upgrade.verify_preservation(
        path, pinned, before_path, before_hash, after_path, after_hash
    )
    assert report["status"] == "changed" and report["changes"][0]["category"] == "secrets"
    original_secret = next(
        record for record in before["records"] if record["category"] == "secrets"
    )
    original_secret["bytes"] = 0
    original_secret["sha256"] = sha(b"")
    before_path.chmod(0o600)
    before_hash = json_file(before_path, before)
    with pytest.raises(upgrade.PreservationError, match="empty declared category"):
        upgrade.verify_preservation(path, pinned, before_path, before_hash, after_path, after_hash)
