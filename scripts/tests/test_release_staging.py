"""Exercise release failure ordering without packaging or installing anything."""

from __future__ import annotations

import os
import shutil
import subprocess
import sys
import tarfile
from pathlib import Path

import pytest


@pytest.mark.skipif(os.name != "posix", reason="The release shell script needs a POSIX build host")
@pytest.mark.parametrize("failed_check", ["frontend-budget", "runtime-build"])
def test_failed_build_check_prevents_packaging_stale_binaries(
    tmp_path: Path, failed_check: str
) -> None:
    root = tmp_path / "release"
    scripts = root / "scripts"
    scripts.mkdir(parents=True)
    source = Path(__file__).resolve().parents[1] / "release.sh"
    shutil.copyfile(source, scripts / "release.sh")
    (root / "VERSION").write_text("0.0.1\n")
    (scripts / "stamp_version.py").write_text("pass\n")
    (scripts / "check_bundle.py").write_text(
        "from pathlib import Path\n"
        "with Path('calls').open('a') as log: log.write('budget\\n')\n"
        f"raise SystemExit({1 if failed_check == 'frontend-budget' else 0})\n"
    )
    (scripts / "install_manifest.py").write_text("print('6.16.0')\n")
    (scripts / "bundle_sidecar.py").write_text(
        "import sys\nfrom pathlib import Path\n"
        "runtime = '--target' in sys.argv and sys.argv[-1] == 'runtime'\n"
        "with Path('calls').open('a') as log: log.write('runtime\\n' if runtime else 'gateway\\n')\n"
        "sys.exit(7 if runtime else 0)\n"
    )
    target = root / "target" / "release"
    target.mkdir(parents=True)
    (target / "zoc-studio-hotpath").write_text("fixture binary")
    fake_bin = root / "bin"
    fake_bin.mkdir()
    for name, body in {
        "pnpm": '#!/bin/sh\nprintf "pnpm %s\\n" "$*" >> calls\n',
        "cargo": "#!/bin/sh\nexit 0\n",
        "uv": '#!/bin/sh\nshift\nshift\nshift\nshift\nshift\nexec "$@"\n',
    }.items():
        executable = fake_bin / name
        executable.write_text(body)
        executable.chmod(0o755)
    (fake_bin / "python3").symlink_to(sys.executable)
    env = dict(
        os.environ,
        PATH=str(fake_bin) + os.pathsep + os.environ["PATH"],
        ZOC_STUDIO_TARGET_TRIPLE="x86_64-unknown-linux-gnu",
    )
    result = subprocess.run(
        ["bash", str(scripts / "release.sh")],
        env=env,
        capture_output=True,
        text=True,
        timeout=10,
        check=False,
    )
    assert result.returncode != 0
    calls = (root / "calls").read_text().splitlines()
    if failed_check == "frontend-budget":
        assert calls[-1] == "budget"
    else:
        assert "Agent runtime bundling failed" in result.stderr
        assert calls[-3:] == ["budget", "gateway", "runtime"]
    assert "pnpm install --frozen-lockfile" in calls
    assert not any("desktop build" in call for call in calls)


@pytest.mark.skipif(sys.platform != "linux", reason="The qualification build is Linux-only")
def test_qualification_shell_keeps_production_artifacts_and_builds_in_its_own_target(
    tmp_path: Path,
) -> None:
    scripts = tmp_path / "scripts"
    scripts.mkdir()
    shutil.copyfile(Path(__file__).resolve().parents[1] / "release.sh", scripts / "release.sh")
    (tmp_path / "VERSION").write_text("1.0.0\n")
    (tmp_path / "apps/desktop").mkdir(parents=True)
    (tmp_path / "apps/desktop/tauri.conf.json").write_text('{"bundle":{"externalBin":[]}}')
    for path, body in {
        "target/release/bundle/retained.deb": b"previous desktop bundle",
        "target/release/zoc-studio-hotpath": b"native sidecar fixture",
        "apps/desktop/binaries/llama-server-test-triple": b"local engine fixture",
        "dist/installers/retained.deb": b"previous release installer",
    }.items():
        file = tmp_path / path
        file.parent.mkdir(parents=True, exist_ok=True)
        file.write_bytes(body)
    for name in ("stamp_version", "check_bundle", "bundle_sidecar", "build_llamacpp"):
        (scripts / f"{name}.py").write_text("pass\n")
    (scripts / "install_manifest.py").write_text("print('6.16.0')\n")
    for name in ("release_manifest", "verify_linux_packages"):
        (scripts / f"{name}.py").write_text(
            "import sys\nfrom pathlib import Path\n"
            "with Path('calls').open('a') as log: log.write(' '.join(sys.argv) + '\\n')\n"
            "if '--tauri-overlay' in sys.argv: print('{\"identifier\":\"qualification\"}')\n"
        )
    bin_dir = tmp_path / "bin"
    bin_dir.mkdir()
    for name, body in {
        "pnpm": """#!/bin/bash
set -eu
printf '%s\n' "$*" >> calls
if [[ "$*" == *"desktop build "* ]]; then
  [[ "$CARGO_TARGET_DIR" == "$PWD/target/update-qualification" ]]
  [[ "$ZOC_STUDIO_SKIP_PREPARE" == "1" ]]
  mkdir -p "$CARGO_TARGET_DIR/release/bundle"
  printf 'qualified desktop' > "$CARGO_TARGET_DIR/release/zoc-studio"
  touch "$CARGO_TARGET_DIR/release/bundle/trial.deb" "$CARGO_TARGET_DIR/release/bundle/trial.rpm"
fi
""",
        "cargo": "#!/bin/sh\nexit 0\n",
        "uv": '#!/bin/sh\nshift 5\nexec "$@"\n',
    }.items():
        executable = bin_dir / name
        executable.write_text(body)
        executable.chmod(0o755)
    (bin_dir / "python3").symlink_to(sys.executable)
    result = subprocess.run(
        ["bash", str(scripts / "release.sh"), "--update-qualification"],
        env={
            **os.environ,
            "PATH": str(bin_dir) + os.pathsep + os.environ["PATH"],
            "ZOC_STUDIO_TARGET_TRIPLE": "test-triple",
        },
        capture_output=True, text=True, timeout=10,
    )
    assert result.returncode == 0, result.stderr
    assert (tmp_path / "target/release/bundle/retained.deb").read_bytes() == b"previous desktop bundle"
    assert (tmp_path / "dist/installers/retained.deb").read_bytes() == b"previous release installer"
    assert (tmp_path / "dist/update-qualification/trial.deb").exists()
    with tarfile.open(tmp_path / "dist/update-qualification/zoc-studio-1.0.0-linux-x86_64.tar.gz") as archive:
        desktop = archive.extractfile("zoc-studio-1.0.0/bin/zoc-studio")
        assert desktop is not None and desktop.read() == b"qualified desktop"
    calls = (tmp_path / "calls").read_text().splitlines()
    assert calls[:3] == [
        "scripts/release_manifest.py --check-source",
        "scripts/release_manifest.py --check-source",
        "scripts/release_manifest.py --tauri-overlay --update-qualification",
    ]
    assert any(call.endswith("--features signed-update-qualification") for call in calls)
    assert calls[-1] == "scripts/verify_linux_packages.py --out dist/update-qualification --update-qualification"
