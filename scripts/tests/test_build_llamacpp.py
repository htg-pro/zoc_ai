"""Guard for the llama.cpp staging target — Model_Catalog R9-R10, R13.3.

Covers the three facts the packaged build depends on and nothing else:

- the vendor submodule is present and its gitlink is the same commit the
  engine was built from (otherwise `stage_dev_binaries.py` would silently
  stage a stale binary),
- every ``externalBin`` entry the engine needs is declared in
  ``tauri.conf.json`` (the file Tauri's bundler reads), and
- the output triple matches what ``bundle_sidecar`` resolves (one triple
  string drives both the shell plugin and the bundler).

The build itself is not exercised here: it compiles a 200k-line C++ tree and
takes minutes, so it is verified by running `scripts/build_llamacpp.py`,
which is what `pnpm dev` / `make dev` do.
"""

from __future__ import annotations

import json
import re
import subprocess
import sys
from pathlib import Path

import pytest

SCRIPTS = Path(__file__).resolve().parents[1]
REPO_ROOT = SCRIPTS.parent
sys.path.insert(0, str(SCRIPTS))

import build_llamacpp  # noqa: E402
import bundle_sidecar  # noqa: E402


def test_submodule_is_present_and_pinned() -> None:
    # `git ls-files -s` on a gitlink prints `<mode> <sha> 0\t<path>`; mode 160000
    # is the submodule entry. If this ever regresses (submodule dropped), the
    # build would compile against an empty tree and only fail at link time.
    out = subprocess.check_output(["git", "ls-files", "-s", "vendor/llama.cpp"], text=True)
    assert out.startswith("160000 "), out
    sha = out.split()[1]
    assert len(sha) == 40 and set(sha) <= set("0123456789abcdef")
    assert (build_llamacpp.VENDOR / "CMakeLists.txt").is_file()
    assert build_llamacpp._pinned_commit() == sha


def test_llama_server_is_a_declared_external_bin() -> None:
    config = json.loads((REPO_ROOT / "apps" / "desktop" / "tauri.conf.json").read_text())
    assert "binaries/llama-server" in config["bundle"]["externalBin"]


def test_triple_matches_bundle_sidecar() -> None:
    # The staged filename carries the triple; if the two scripts ever disagree,
    # Tauri's bundler looks for one name while staging wrote another.
    assert build_llamacpp._detect_triple() == bundle_sidecar._detect_triple()


def test_linux_release_builds_engine_and_all_sidecars_from_tested_tag() -> None:
    """R13.1/13.2 — Linux qualifies first; packages must come from tested source."""
    yaml = pytest.importorskip("yaml", reason="PyYAML is not a declared dependency")
    doc = yaml.safe_load((REPO_ROOT / ".github" / "workflows" / "release.yml").read_text())

    linux = doc["jobs"]["linux"]
    assert linux["needs"] == "checks"
    assert linux["runs-on"] == "${{ matrix.runner }}"
    assert linux["strategy"]["matrix"]["include"] == [
        {"backend": "off", "runner": "ubuntu-22.04"},
        {"backend": "vulkan", "runner": "ubuntu-24.04"},
    ]
    assert linux["env"]["ZOC_STUDIO_TARGET_TRIPLE"] == "x86_64-unknown-linux-gnu"
    assert linux["env"]["ZOC_RELEASE_REQUIRE_TAGGED_SOURCE"] == "1"
    body = " ".join(str(step.get("run", "")) for step in linux["steps"])
    assert "scripts/release.sh" in body
    assert body.index("--check-source") < body.index("scripts/release.sh")
    for artifact_tests in ("test_build_llamacpp.py", "test_bundle_sidecar.py"):
        assert body.index("scripts/release.sh") < body.index(artifact_tests)
    assert "scripts/verify_linux_packages.py" in body
    clean = doc["jobs"]["clean-install"]
    assert clean["needs"] == "linux"
    assert clean["strategy"]["matrix"] == {
        "backend": ["off", "vulkan"],
        "format": ["deb", "rpm", "portable"],
    }
    assert any(
        "scripts/clean_linux_install.py run" in step.get("run", "") for step in clean["steps"]
    )
    release_script = (REPO_ROOT / "scripts/release.sh").read_text()
    assert "scripts/build_llamacpp.py" in release_script
    assert "--target runtime" in release_script and "--target python" in release_script
    assert "publish" not in doc["jobs"]

    # Repo convention: third-party actions are pinned by commit SHA.
    for step in linux["steps"]:
        uses = step.get("uses")
        if uses:
            assert re.fullmatch(r"[^@]+@[0-9a-f]{40}", uses), uses


@pytest.mark.integration
def test_output_stamped_with_the_pinned_commit() -> None:
    # Verify the staged engine and its backend after the release build.
    triple = build_llamacpp._detect_triple()
    engine = build_llamacpp.BIN_OUT / f"llama-server-{triple}{build_llamacpp._exe_suffix()}"
    key = build_llamacpp._staleness_key(
        build_llamacpp._pinned_commit(),
        build_llamacpp._gpu_flavour(),
        build_llamacpp._gpu_targets(),
    )
    assert not build_llamacpp._is_stale(engine, key), f"{engine} is missing or has a stale stamp"
