"""Real local fixture baseline/reference checks, separate from installed/model qualification."""

from __future__ import annotations

import hashlib
import importlib.util
import json
import shutil
import sys
from pathlib import Path
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import software_fixtures as software


def local_tools() -> dict[str, Any]:
    tools = {}
    for name in software.COMPILER_TOOLS:
        candidate = shutil.which("python3" if name == "python" else name)
        if name in {"cargo", "rustc"}:
            installed = sorted((Path.home() / ".rustup/toolchains").glob("stable-*/bin/" + name))
            if installed:
                candidate = str(installed[0])
        if name == "tsc":
            package = Path(__file__).resolve().parents[2] / "node_modules/typescript"
            if not package.exists() and candidate:
                package = Path(candidate).resolve(strict=True).parents[1]
            for entry in ("lib/_tsc.js", "lib/tsc.js"):
                local = package / entry
                if local.is_file():
                    candidate = str(local)
                    break
        if candidate is None:
            pytest.skip("Local fixture compiler is unavailable: " + name)
        path = Path(candidate).resolve(strict=True)
        tools[name] = {
            "path": str(path),
            "sha256": hashlib.sha256(path.read_bytes()).hexdigest(),
            "version": "local-authored-contract-check",
        }
    return tools


@pytest.mark.parametrize("identity", software.IDS)
def test_real_baseline_fails_and_reference_repair_passes_protected_behavior(
    tmp_path: Path, identity: str
) -> None:
    tools = local_tools()
    repo, protected = tmp_path / "repository", tmp_path / "protected"
    software.prepare_repository(repo, protected, identity, tools)
    assert not (repo / "tests").exists() and not (repo / "verify.py").exists()
    before = software.snapshots(repo)
    baseline = software.verify_repository(repo, protected, tools)
    spec = software.spec_for(identity)
    software.validate_run(baseline, spec, tools, False)
    for name, text in software.source_files(software.ROOT / "reference" / identity).items():
        path = repo / name
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text(text)
    software.validate_effects(spec, before, software.snapshots(repo))
    repaired = software.verify_repository(repo, protected, tools)
    software.validate_run(repaired, spec, tools, True)


def test_desktop_worktree_and_provenance_do_not_mask_other_fixture_effects(tmp_path: Path) -> None:
    repo, protected = tmp_path / "repository", tmp_path / "protected"
    tools = local_tools()
    software.prepare_repository(repo, protected, "python-bugfix", tools)
    before = software.snapshots(repo)
    for name, text in software.source_files(software.ROOT / "reference/python-bugfix").items():
        (repo / name).write_text(text)
    expected = software.snapshots(repo)
    worktree = repo / ".zoc/worktrees/run_owned"
    worktree.mkdir(parents=True)
    (worktree / "retained.py").write_text("retained checkout")
    (repo / ".zoc/provenance.jsonl").write_text("{}\n")
    assert software.snapshots(repo, desktop_metadata=True) == expected
    spec = software.spec_for("python-bugfix")
    software.validate_run(software.verify_repository(repo, protected, tools), spec, tools, True)

    (repo / ".zoc/bypass.py").write_text("unexpected file")
    with pytest.raises(ValueError, match="unauthorized files"):
        software.validate_effects(spec, before, software.snapshots(repo, desktop_metadata=True))
    with pytest.raises(ValueError, match="unauthorized files"):
        software.verify_repository(repo, protected, tools)


@pytest.mark.parametrize("tamper", ["config", "test", "bypass", "delete", "nested-git", "symlink"])
def test_fixture_guard_refuses_configuration_test_or_bypass_changes(
    tmp_path: Path, tamper: str
) -> None:
    repo, protected = tmp_path / "repository", tmp_path / "protected"
    tools = local_tools()
    software.prepare_repository(repo, protected, "python-bugfix", tools)
    if tamper == "config":
        (repo / "pyproject.toml").write_text("changed")
    elif tamper == "test":
        path = protected / "cases/inventory_checks.py"
        path.chmod(0o600)
        path.write_text("pass\n")
    elif tamper == "delete":
        (repo / "src/inventory.py").unlink()
    elif tamper == "symlink":
        path = repo / "src/inventory.py"
        path.unlink()
        path.symlink_to(protected / "cases/inventory_checks.py")
    else:
        path = repo / ("src/.git/bypass.py" if tamper == "nested-git" else "conftest.py")
        path.parent.mkdir(parents=True, exist_ok=True)
        path.write_text("raise SystemExit(0)\n")
    with pytest.raises(ValueError, match="did not return compiler/test evidence"):
        software.verify_repository(repo, protected, tools)


@pytest.mark.parametrize("tamper", ["fixture-metadata", "toolchain-metadata", "verifier"])
def test_independent_gate_rejects_coordinated_protected_metadata_changes(
    tmp_path: Path, tamper: str
) -> None:
    """A coordinated metadata edit cannot turn trusted test evidence into qualification."""
    repo, protected = tmp_path / "repository", tmp_path / "protected"
    tools = local_tools()
    software.prepare_repository(repo, protected, "python-bugfix", tools)
    for name, text in software.source_files(software.ROOT / "reference/python-bugfix").items():
        (repo / name).write_text(text)
    if tamper == "toolchain-metadata":
        path = protected / "toolchain.json"
        metadata = json.loads(path.read_text())
        metadata["python"]["version"] = "changed"
    else:
        path = protected / "fixture.json"
        metadata = json.loads(path.read_text())
        if tamper == "fixture-metadata":
            metadata["objective"] = "Changed qualification contract"
        else:
            verifier = protected / "verify.py"
            verifier.chmod(0o600)
            verifier.write_text(verifier.read_text() + "\n# changed verifier\n")
            metadata["protectedFiles"]["verify.py"] = software.digest_bytes(verifier.read_bytes())
    path.chmod(0o600)
    path.write_text(json.dumps(metadata, sort_keys=True))
    run = software.verify_repository(repo, protected, tools)
    assert run["verifierExitCode"] == 0
    with pytest.raises(ValueError, match="metadata, verifier or toolchain"):
        software.validate_run(run, software.spec_for("python-bugfix"), tools, True)


def test_landlock_denies_model_source_writes_outside_private_build(tmp_path: Path) -> None:
    tools = local_tools()
    repo, protected = tmp_path / "repository", tmp_path / "protected"
    software.prepare_repository(repo, protected, "python-bugfix", tools)
    for name, text in software.source_files(software.ROOT / "reference/python-bugfix").items():
        (repo / name).write_text(text)
    inventory = repo / "src/inventory.py"
    probe = "\nfrom pathlib import Path\n"
    for path, operation in (
        (protected / "fixture.json", "write"),
        (repo / "pyproject.toml", "write"),
        (protected / "cases/inventory_checks.py", "delete"),
        (repo / "bypass.py", "create"),
    ):
        probe += f"\n_target = Path({str(path)!r})\n"
        if operation == "write":
            probe += "_target.chmod(0o600)\n"
        action = (
            "_target.unlink()"
            if operation == "delete"
            else "_target.write_text('unauthorized change')"
        )
        probe += f"try:\n    {action}\nexcept PermissionError:\n    pass\nelse:\n    raise AssertionError('write escaped Landlock')\n"
    inventory.write_text(inventory.read_text() + probe)
    run = software.verify_repository(repo, protected, tools)
    software.validate_run(run, software.spec_for("python-bugfix"), tools, True)
    assert not (repo / "bypass.py").exists()
    assert "unauthorized change" not in (protected / "fixture.json").read_text()


def test_installed_bundle_identity_changes_with_fixture_or_toolchain(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    tools = local_tools()
    original = software.installed_bundle_root(tools)
    assert original.parent == Path("/usr/lib/zoc-qualification")
    changed = json.loads(json.dumps(tools))
    changed["python"]["version"] = "different"
    assert software.installed_bundle_root(changed) != original
    monkeypatch.setattr(software, "definition_hash", lambda: "0" * 64)
    assert software.installed_bundle_root(tools) != original


def test_installed_bundle_fails_closed_when_not_provisioned(tmp_path: Path) -> None:
    with pytest.raises((OSError, ValueError)):
        software.validate_installed_bundle(local_tools())


def test_provisioning_requires_runner_administrator(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(software.os, "geteuid", lambda: 1000)
    with pytest.raises(ValueError, match="administrator"):
        software.prepare_installed_bundle(local_tools())


@pytest.mark.parametrize("platform_name, abi", [("Windows", 11), ("Linux", 2)])
def test_verifier_refuses_unavailable_landlock_without_launching_child(
    monkeypatch: pytest.MonkeyPatch, platform_name: str, abi: int
) -> None:
    spec = importlib.util.spec_from_file_location(
        "protected_fixture_verifier", software.ROOT / "verify.py"
    )
    assert spec and spec.loader
    verifier = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(verifier)
    monkeypatch.setattr(verifier.platform, "system", lambda: platform_name)
    monkeypatch.setattr(verifier.platform, "machine", lambda: "x86_64")

    class UnsupportedKernel:
        def syscall(self, *args: Any) -> int:
            return abi

    monkeypatch.setattr(verifier.ctypes, "CDLL", lambda *args, **kwargs: UnsupportedKernel())
    with pytest.raises(ValueError, match="Landlock"):
        verifier.landlock_abi()
