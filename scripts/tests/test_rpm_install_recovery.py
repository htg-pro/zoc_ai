"""Exercise native RPM interruption in an unprivileged private installation root."""

from __future__ import annotations

import hashlib
import json
import shutil
import subprocess
from pathlib import Path

import pytest

SPECS = """Name: zoc-rpm-qualification-fixture
Version: 1.0.0
Release: 1
Summary: Disposable package transaction fixture
License: MIT
AutoReqProv: no
%description
Disposable package transaction fixture.
%install
mkdir -p %{buildroot}/usr/bin
printf 'zoc desktop fixture\\n' > %{buildroot}/usr/bin/zoc-studio
chmod 755 %{buildroot}/usr/bin/zoc-studio
dd if=/dev/zero of=%{buildroot}/usr/bin/zoc-studio-agent bs=65536 count=2 2>/dev/null
chmod 755 %{buildroot}/usr/bin/zoc-studio-agent
%files
/usr/bin/zoc-studio
/usr/bin/zoc-studio-agent
"""
RUNNER = """import json
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, sys.argv[1])
from rpm_install_recovery import recover

if __name__ == "__main__":
    package, root, manifest, *prior = map(Path, sys.argv[2:])
    command = ["rpm", "--root", str(root), "--noplugins"]
    subprocess.run([*command, "--initdb"], check=True)
    previous = None
    if prior:
        subprocess.run([*command, "--nosignature", "-i", str(prior[0])], check=True)
        previous = "zoc-rpm-qualification-fixture-0.9.0-1.x86_64"
    def retry():
        if prior:
            assert (root / "usr/bin/zoc-studio").read_bytes() == b"prior desktop fixture\\n"
        subprocess.run([*command, "--nosignature", "-U" if prior else "-i", str(package)], check=True)
    evidence = recover(
        package, root, json.loads(manifest.read_bytes()), retry, prior_nevra=previous
    )
    print(json.dumps(evidence))
"""


@pytest.mark.integration
@pytest.mark.parametrize("upgrading", [False, True])
def test_native_rpm_recovery_retries_without_orphaning_payload_files(
    tmp_path: Path, upgrading: bool
) -> None:
    tools = {name: shutil.which(name) for name in ("unshare", "rpmbuild", "rpm")}
    python = shutil.which("python3", path="/usr/bin:/bin")
    if not all(tools.values()) or python is None:
        pytest.skip("Linux RPM transaction tools and system Python are required")
    namespace = ["unshare", "--user", "--map-root-user", "--net"]
    probe = subprocess.run(
        [*namespace, python, "-c", "import rpm"], check=False, capture_output=True, timeout=10
    )
    if probe.returncode:
        pytest.skip("Private user namespaces and system Python RPM bindings are required")

    for folder in ("top/SPECS", "build-db", "scratch", "root"):
        (tmp_path / folder).mkdir(parents=True)
    spec = tmp_path / "top/SPECS/fixture.spec"
    spec.write_text(SPECS)

    def build() -> None:
        subprocess.run(
            [
                "rpmbuild",
                "-bb",
                "--define",
                f"_topdir {tmp_path / 'top'}",
                "--define",
                f"_dbpath {tmp_path / 'build-db'}",
                "--define",
                f"_tmppath {tmp_path / 'scratch'}",
                str(spec),
            ],
            capture_output=True,
            check=True,
            timeout=90,
        )

    build()
    [package] = (tmp_path / "top/RPMS").rglob("*.rpm")
    prior = []
    if upgrading:
        spec.write_text(SPECS.replace("1.0.0", "0.9.0").replace("zoc desktop", "prior desktop"))
        build()
        [previous] = (tmp_path / "top/RPMS").rglob("*-0.9.0-*.rpm")
        prior.append(str(previous))
    executables = {"zoc-studio": b"zoc desktop fixture\n", "zoc-studio-agent": bytes(131072)}
    archive_sha = hashlib.sha256(package.read_bytes()).hexdigest()
    manifest = tmp_path / "manifest.json"
    manifest.write_text(
        json.dumps(
            {
                "assets": [
                    {"name": package.name, "bytes": package.stat().st_size, "sha256": archive_sha}
                ],
                "executables": [
                    {"name": name, "bytes": len(body), "sha256": hashlib.sha256(body).hexdigest()}
                    for name, body in executables.items()
                ],
            }
        )
    )
    runner = tmp_path / "test-runner.py"
    runner.write_text(RUNNER)
    root = tmp_path / "root"
    witness = root / "kept-user-data"
    witness.write_text("private fixture state")
    report = subprocess.check_output(
        [
            *namespace,
            python,
            str(runner),
            str(Path(__file__).resolve().parents[1]),
            str(package),
            str(root),
            str(manifest),
            *prior,
        ],
        text=True,
        timeout=45,
    )
    expected = {
        "archiveSha256": archive_sha,
        "stagedDesktopSha256": hashlib.sha256(executables["zoc-studio"]).hexdigest(),
        "signal": "SIGKILL",
        "interruptedAt": "rpm-payload",
        "outcome": "installed-after-retry",
        "installedPackage": "zoc-rpm-qualification-fixture-1.0.0-1.x86_64",
    }
    if upgrading:
        expected["priorInstalledPackage"] = "zoc-rpm-qualification-fixture-0.9.0-1.x86_64"
    assert json.loads(report) == expected
    assert witness.read_text() == "private fixture state"
    installed = root / "usr/bin"
    assert {item.name: item.read_bytes() for item in installed.iterdir()} == executables
