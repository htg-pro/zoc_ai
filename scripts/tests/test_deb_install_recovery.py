"""Exercise dpkg and APT in a disposable offline Debian container."""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
from pathlib import Path

import pytest

RUNNER = """import hashlib
import json
import shutil
import subprocess
import sys
from pathlib import Path

sys.path.insert(0, "/src")
from deb_install_recovery import package_status, recover, reinstall
from release_manifest import digest

fixture = Path("/tmp/zoc-deb-integration")
upgrading = sys.argv[1] == "upgrade"
prior_version = "1.0-1" if upgrading else None
version = "1.1-1" if upgrading else "1.0-1"
payload = fixture / "payload"
(payload / "DEBIAN").mkdir(parents=True)
(payload / "DEBIAN/control").write_text(
    "Package: zoc-deb-qualification-fixture\\n"
    f"Version: {version}\\n"
    "Architecture: amd64\\n"
    "Maintainer: Fixture <fixture@example.invalid>\\n"
    "Description: Disposable transaction fixture\\n"
)
executables = {
    "zoc-studio": b"synthetic desktop\\n",
    "zoc-studio-agent": b"synthetic sidecar\\n",
}
bin_dir = payload / "usr/bin"
bin_dir.mkdir(parents=True)
for name, body in executables.items():
    (bin_dir / name).write_bytes(body)
    (bin_dir / name).chmod(0o755)
package = fixture / "candidate.deb"
subprocess.run(
    ["dpkg-deb", "--build", "--root-owner-group", str(payload), str(package)],
    stdout=sys.stderr, check=True,
)
archive_hash = digest(package)
manifest = {
    "assets": [{"name": package.name, "bytes": package.stat().st_size, "sha256": archive_hash}],
    "executables": [
        {"name": name, "bytes": len(body), "sha256": hashlib.sha256(body).hexdigest()}
        for name, body in executables.items()
    ],
}
state = fixture / "kept-user-data"
state.write_text("private Debian fixture state")
if upgrading:
    prior = fixture / "prior-payload"
    shutil.copytree(payload, prior)
    control = prior / "DEBIAN/control"
    control.write_text(control.read_text().replace(f"Version: {version}", f"Version: {prior_version}"))
    (prior / "usr/bin/zoc-studio").write_bytes(b"prior desktop\\n")
    prior_package = fixture / "prior.deb"
    subprocess.run(
        ["dpkg-deb", "--build", "--root-owner-group", str(prior), str(prior_package)], check=True
    )
    subprocess.run(["dpkg", "-i", str(prior_package)], check=True)

def retry():
    interrupted_version = prior_version if upgrading else version
    assert package_status(Path("/"), "zoc-deb-qualification-fixture") == (
        f"zoc-deb-qualification-fixture\\t{interrupted_version}\\tamd64\\thalf-installed\\n"
    )
    assert Path("/usr/bin/zoc-studio.dpkg-new").read_bytes() == executables["zoc-studio"]
    if upgrading:
        assert Path("/usr/bin/zoc-studio").read_bytes() == b"prior desktop\\n"
    else:
        assert not Path("/usr/bin/zoc-studio").exists()
    reinstall(package)

evidence = recover(package, Path("/"), manifest, retry, prior_version=prior_version)
for name, body in executables.items():
    assert (Path("/usr/bin") / name).read_bytes() == body
assert state.read_text() == "private Debian fixture state"
assert not list(Path("/usr/bin").glob("zoc-studio*.dpkg-new"))
assert evidence["archiveSha256"] == archive_hash
assert evidence["stagedDesktopSha256"] == hashlib.sha256(executables["zoc-studio"]).hexdigest()
print(json.dumps(evidence))
"""


@pytest.mark.integration
@pytest.mark.parametrize("upgrading", [False, True])
def test_native_debian_interruption_reinstalls_through_apt(upgrading: bool) -> None:
    image = os.environ.get("ZOC_TEST_DEB_IMAGE", "")
    if not image:
        pytest.skip("Set ZOC_TEST_DEB_IMAGE to a cached Debian image ID with Python")
    if re.fullmatch(r"(?:sha256:)?[0-9a-f]{12,64}", image) is None:
        raise ValueError("Use a local Docker image ID for the offline Debian fixture")
    docker = shutil.which("docker")
    if docker is None:
        pytest.skip("Docker is required for this Debian fixture")
    scripts = Path(__file__).resolve().parents[1]
    run = subprocess.run(
        [
            docker,
            "run",
            "--pull=never",
            "--rm",
            "--network=none",
            "--mount",
            f"type=bind,source={scripts},target=/src,readonly",
            "--entrypoint",
            "python3",
            "-i",
            image,
            "-B",
            "-",
            "upgrade" if upgrading else "install",
        ],
        input=RUNNER,
        text=True,
        capture_output=True,
        timeout=90,
        check=False,
    )
    assert run.returncode == 0, run.stderr + run.stdout
    record = json.loads(run.stdout.splitlines()[-1])
    assert record["interruptedStatus"] == "half-installed"
    assert record["signal"] == "SIGKILL"
    assert record["outcome"] == "installed-after-retry"
    assert record["installedPackage"] == "zoc-deb-qualification-fixture"
    assert record["packageVersion"] == ("1.1-1" if upgrading else "1.0-1")
    assert record.get("priorPackageVersion") == ("1.0-1" if upgrading else None)
