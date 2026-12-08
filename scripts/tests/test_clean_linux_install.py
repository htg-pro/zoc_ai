"""Clean install contract tests use synthetic package bytes and no container runtime."""

from __future__ import annotations

import errno
import hashlib
import io
import json
import subprocess
import sys
import tarfile
from pathlib import Path
from types import SimpleNamespace
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import clean_linux_install as clean
import release_manifest
from test_release_manifest import fixture as build_fixture


def portable_fixture(
    tmp_path: Path, *, extra_root: bool = False
) -> tuple[Path, Path, dict[str, Any]]:
    version = "1.2.3"
    package = tmp_path / "candidate.tar.gz"
    executables = {"zoc-studio": b"new desktop", "zoc-studio-agent": b"new sidecar"}
    with tarfile.open(package, "w:gz") as archive:
        members = {f"zoc-studio-{version}/bin/{name}": data for name, data in executables.items()}
        if extra_root:
            members["unexpected/file"] = b"unexpected"
        for name, body in members.items():
            member = tarfile.TarInfo(name)
            member.mode = 0o755
            member.size = len(body)
            archive.addfile(member, io.BytesIO(body))
    manifest = {
        "source": {"version": version},
        "executables": [
            {"name": name, "sha256": hashlib.sha256(body).hexdigest()}
            for name, body in executables.items()
        ],
        "assets": [
            {"name": package.name, "bytes": package.stat().st_size, "sha256": clean.digest(package)}
        ],
    }
    destination = tmp_path / "installed"
    prior = destination / "zoc-studio-1.2.2/bin/zoc-studio"
    prior.parent.mkdir(parents=True)
    prior.write_bytes(b"prior desktop")
    return package, destination, manifest


def test_retries_portable_install_after_killed_extraction(tmp_path: Path) -> None:
    package, destination, manifest = portable_fixture(tmp_path)
    staging = destination / ".zoc-studio-1.2.3.installing"
    candidate = destination / "zoc-studio-1.2.3"
    prior = destination / "zoc-studio-1.2.2/bin/zoc-studio"
    assert clean.recover_portable_install(package, destination, manifest) == {
        "archiveSha256": clean.digest(package),
        "stagedDesktopSha256": hashlib.sha256(b"new desktop").hexdigest(),
        "signal": "SIGKILL",
        "interruptedAt": "desktop-staged",
        "outcome": "published-after-retry",
    }
    assert (candidate / "bin/zoc-studio-agent").read_bytes() == b"new sidecar"
    assert (candidate / "bin/zoc-studio").stat().st_mode & 0o111
    assert not staging.exists() and prior.read_bytes() == b"prior desktop"
    with pytest.raises(FileExistsError):
        clean.install_portable_payload(package, destination, manifest)


def test_portable_image_entrypoint_records_verified_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    package, destination, manifest = portable_fixture(tmp_path)
    manifest["systemDependencies"] = ["libgtk-3-0"]
    (tmp_path / "PROVENANCE.json").write_text(json.dumps(manifest))
    monkeypatch.setattr(clean, "SMOKE_ROOT", tmp_path)
    monkeypatch.setattr(clean, "PORTABLE_PACKAGE", package)
    monkeypatch.setattr(clean, "PORTABLE_ROOT", destination)
    installs = []

    def install_libraries(argv: list[str], *, check: bool) -> None:
        assert check
        installs.append(argv)

    monkeypatch.setattr(clean.subprocess, "run", install_libraries)
    monkeypatch.setattr(sys, "argv", ["clean_linux_install.py", "install-portable"])
    assert clean.main() == 0
    assert installs == [["apt-get", "-y", "--no-install-recommends", "satisfy", "--", "libgtk-3-0"]]
    evidence = tmp_path / clean.PORTABLE_RECOVERY
    assert evidence.stat().st_mode & 0o777 == 0o444
    assert json.loads(evidence.read_bytes()) == clean.portable_recovery_record(manifest)
    assert (destination / "zoc-studio-1.2.3/bin/zoc-studio").read_bytes() == b"new desktop"


@pytest.mark.parametrize("read_only", [True, False])
def test_rpm_image_entrypoint_resolves_dependencies_and_publishes_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, read_only: bool
) -> None:
    package = tmp_path / "candidate.rpm"
    package.touch()
    manifest = {
        "rpmSystemDependencies": ["webkit2gtk4.1", "libxdo.so.3()(64bit)"],
        "assets": [{"name": package.name, "sha256": "a" * 64}],
        "executables": [{"name": "zoc-studio", "sha256": "b" * 64}],
    }
    (tmp_path / "PROVENANCE.json").write_text(json.dumps(manifest))
    monkeypatch.setattr(clean, "SMOKE_ROOT", tmp_path)
    monkeypatch.setattr(clean, "RPM_PACKAGE", package)
    monkeypatch.setattr(
        clean.os,
        "statvfs",
        lambda _path: SimpleNamespace(f_flag=clean.os.ST_RDONLY if read_only else 0),
    )
    installs = []

    def install(argv: list[str], *, check: bool, timeout: int) -> None:
        assert check and timeout == 600
        installs.append(argv)

    monkeypatch.setattr(clean.subprocess, "run", install)
    evidence = {
        **clean.rpm_recovery.recovery_record(manifest),
        "installedPackage": "zoc-studio-1.2.3-1.x86_64",
    }

    def recover(path: Path, root: Path, provenance: dict[str, Any], retry: Any) -> dict[str, str]:
        assert path == package and root == Path("/") and provenance == manifest
        retry()
        return evidence

    monkeypatch.setattr(clean.rpm_recovery, "recover", recover)
    output = tmp_path / clean.RPM_RECOVERY
    if not read_only:
        with pytest.raises(ValueError, match="read-only"):
            clean.install_rpm()
        assert not output.exists() and not installs
        return
    monkeypatch.setattr(sys, "argv", ["clean_linux_install.py", "install-rpm"])
    assert clean.main() == 0
    dnf = ["dnf", "-y", "--setopt=install_weak_deps=False", "install"]
    assert installs == [[*dnf, *manifest["rpmSystemDependencies"]], [*dnf, str(package)]]
    assert output.stat().st_mode & 0o777 == 0o444
    assert json.loads(output.read_bytes()) == evidence


@pytest.mark.parametrize("read_only", [True, False])
def test_debian_image_entrypoint_resolves_dependencies_and_publishes_recovery(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, read_only: bool
) -> None:
    package = tmp_path / "candidate.deb"
    package.touch()
    manifest = {
        "systemDependencies": ["libgtk-3-0", "libxdo3"],
        "assets": [{"name": package.name, "sha256": "a" * 64}],
        "executables": [{"name": "zoc-studio", "sha256": "b" * 64}],
    }
    (tmp_path / "PROVENANCE.json").write_text(json.dumps(manifest))
    monkeypatch.setattr(clean, "SMOKE_ROOT", tmp_path)
    monkeypatch.setattr(clean, "DEB_PACKAGE", package)
    monkeypatch.setattr(
        clean.os,
        "statvfs",
        lambda _path: SimpleNamespace(f_flag=clean.os.ST_RDONLY if read_only else 0),
    )
    activity = []
    evidence = {
        **clean.deb_recovery.recovery_record(manifest),
        "installedPackage": "zoc-studio",
        "packageVersion": "1.2.3-1",
    }

    def recover(path: Path, root: Path, provenance: dict[str, Any], retry: Any) -> dict[str, str]:
        assert path == package and root == Path("/") and provenance == manifest
        retry()
        return evidence

    monkeypatch.setattr(clean.deb_recovery, "recover", recover)
    monkeypatch.setattr(clean.deb_recovery, "reinstall", lambda path: activity.append(path))
    monkeypatch.setattr(clean.subprocess, "run", lambda argv, *, check: activity.append(argv))
    output = tmp_path / clean.DEB_RECOVERY
    if not read_only:
        with pytest.raises(ValueError, match="read-only"):
            clean.install_deb()
        assert not output.exists() and not activity
        return
    monkeypatch.setattr(sys, "argv", ["clean_linux_install.py", "install-deb"])
    assert clean.main() == 0
    assert activity == [
        ["apt-get", "-y", "--no-install-recommends", "satisfy", "--", "libgtk-3-0", "libxdo3"],
        package,
    ]
    assert output.stat().st_mode & 0o777 == 0o444
    assert json.loads(output.read_bytes()) == evidence


@pytest.mark.parametrize("fault", ["archive-digest", "extra-root", "disk-full", "foreign-staging"])
def test_failed_portable_install_keeps_prior_version(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    package, destination, manifest = portable_fixture(tmp_path, extra_root=fault == "extra-root")
    staging = destination / ".zoc-studio-1.2.3.installing"
    if fault == "archive-digest":
        manifest["assets"][0]["sha256"] = "0" * 64
    elif fault == "foreign-staging":
        staging.symlink_to(destination / "zoc-studio-1.2.2", target_is_directory=True)
    elif fault == "disk-full":

        def no_space(*_: Any, **__: Any) -> None:
            raise OSError(errno.ENOSPC, "fixture full disk")

        monkeypatch.setattr(clean.tarfile.TarFile, "extractall", no_space)
    with pytest.raises((ValueError, OSError)):
        clean.install_portable_payload(package, destination, manifest)
    assert (destination / "zoc-studio-1.2.2/bin/zoc-studio").read_bytes() == b"prior desktop"
    assert not (destination / "zoc-studio-1.2.3").exists()
    if fault == "foreign-staging":
        assert staging.is_symlink()
    else:
        assert not staging.exists()


@pytest.mark.parametrize(
    "fault", [None, "wrong-backend", "wrong-source", "changed-package", "changed-sum", "bad-tar"]
)
def test_selection_binds_installation_to_tag_checksums_and_one_format(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fault: str | None
) -> None:
    root, out = build_fixture(tmp_path, monkeypatch)
    manifest = release_manifest.generate(root, out, require_tag=True)
    if fault == "wrong-source":
        monkeypatch.setattr(
            clean, "source_identity", lambda *a, **k: {**manifest["source"], "commit": "b" * 40}
        )
    if fault == "changed-package":
        (out / "zoc.deb").write_bytes(b"other candidate")
    if fault == "changed-sum":
        sums = out / "SHA256SUMS"
        sums.write_text(sums.read_text() + sums.read_text().splitlines()[0] + "\n")
    if fault is not None:
        with pytest.raises((ValueError, OSError, clean.tarfile.TarError)):
            clean.candidate(
                out,
                "portable" if fault == "bad-tar" else "deb",
                "vulkan" if fault == "wrong-backend" else "off",
                root,
            )
    else:
        package, observed = clean.candidate(out, "deb", "off", root)
        assert package == out / "zoc.deb" and observed == manifest


@pytest.mark.parametrize(
    "fault",
    [None, "compiler", "deb-headers", "rpm-headers", "root", "network", "empty", "duplicate"],
)
def test_runtime_requires_nonroot_loopback_and_a_clean_os_inventory(
    tmp_path: Path, fault: str | None
) -> None:
    rows = ["webkit\t1.2.3"]
    if fault == "compiler":
        compiler = tmp_path / "cargo"
        compiler.write_text("synthetic")
        compiler.chmod(0o755)
    if fault == "deb-headers":
        rows.append("libssl-dev:amd64\t3")
    if fault == "rpm-headers":
        rows.append("openssl-devel.x86_64\t3")
    if fault == "empty":
        rows.clear()
    if fault == "duplicate":
        rows.extend(rows)
    args = (
        "rpm" if fault == "rpm-headers" else "deb",
        rows,
        ["eth0", "lo"] if fault == "network" else ["lo"],
        0 if fault == "root" else 65534,
        str(tmp_path),
    )
    if fault is not None:
        with pytest.raises(ValueError):
            clean.clean_environment(*args)
    else:
        observed = clean.clean_environment(*args)
        assert observed["packages"] == {"webkit": "1.2.3"} and observed[
            "toolPaths"
        ] == dict.fromkeys(clean.TOOLS)


def receipt(fmt: str, sha: str, manifest: dict[str, Any]) -> dict[str, Any]:
    observation = {
        "manifestSha256": sha,
        "format": fmt,
        "uid": 65534,
        "interfaces": ["lo"],
        "binDir": "/opt/zoc-portable/zoc-studio-1.2.3/bin" if fmt == "portable" else "/usr/bin",
        "packageOwner": None if fmt == "portable" else "zoc-studio",
        "toolPaths": dict.fromkeys(clean.TOOLS),
        "packages": {"gtk3": "4"},
        "distribution": {
            "ID": clean.IMAGES[fmt].split(":")[0],
            "VERSION_ID": clean.IMAGES[fmt].split(":")[1].removesuffix("-slim"),
        },
        "checks": {
            "workspaceService": "ok",
            "runtime": {"status": "ok", "service": "agent-runtime"},
            "supportedActions": ["chat.submit"],
            "desktopUptimeMs": 10001,
        },
    }
    if fmt == "portable":
        observation["portableRecovery"] = clean.portable_recovery_record(manifest)
    if fmt == "rpm":
        observation["packageOwner"] = "zoc-studio-1.2.3-1.x86_64"
        observation["rpmRecovery"] = {
            **clean.rpm_recovery.recovery_record(manifest),
            "installedPackage": observation["packageOwner"],
        }
    if fmt == "deb":
        observation["debRecovery"] = {
            **clean.deb_recovery.recovery_record(manifest),
            "installedPackage": observation["packageOwner"],
            "packageVersion": "1.2.3-1",
        }
    return observation


def test_native_and_portable_manifests_declare_the_linked_runtime_libraries() -> None:
    config = json.loads((clean.ROOT / "apps/desktop/tauri.conf.json").read_bytes())
    linux = config["bundle"]["linux"]
    deb = set(linux["deb"]["depends"])
    rpm = set(linux["rpm"]["depends"])
    assert {"libssl3", "libgomp1", "libstdc++6", "libwebkit2gtk-4.1-0"} <= deb
    assert all("libssl1.1" not in item for item in deb)
    assert {"openssl-libs", "libgomp", "libstdc++", "webkit2gtk4.1"} <= rpm
    vulkan = release_manifest.vulkan_package_config(config)["bundle"]["linux"]
    assert set(vulkan["deb"]["depends"]) == deb | {"libvulkan1"}
    assert set(vulkan["rpm"]["depends"]) == rpm | {"vulkan-loader"}


@pytest.mark.parametrize("fmt", ["deb", "rpm", "portable"])
@pytest.mark.parametrize(
    "fault",
    [None, "install", "health", "timeout", "portable-recovery", "rpm-recovery", "deb-recovery"],
)
def test_host_stages_only_selected_candidate_and_publishes_observed_outcome(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fmt: str, fault: str | None
) -> None:
    package = tmp_path / ("trusted" + clean.SUFFIX[fmt])
    package.write_bytes(b"selected candidate fixture")
    source = {"version": "1.2.3", "tag": "v1.2.3", "commit": "b" * 40, "dirty": False}
    manifest = {
        "source": source,
        "engine": {"backend": "off"},
        "executables": [{"name": "zoc-studio", "sha256": "e" * 64}],
        "assets": [
            {"name": package.name, "sha256": clean.digest(package), "bytes": package.stat().st_size}
        ],
    }
    provenance = tmp_path / "PROVENANCE.json"
    provenance.write_text(json.dumps(manifest))
    receipt_path = tmp_path / "results/smoke.json"
    receipt_path.parent.mkdir()
    receipt_path.write_text('{"status": "passed", "stale": true}')
    monkeypatch.setattr(clean, "candidate", lambda *args: (package, manifest))
    base = clean.IMAGES[fmt].split(":")[0] + "@sha256:" + "a" * 64
    monkeypatch.setattr(clean, "image_digest", lambda image: base)
    image = "sha256:" + "c" * 64
    cleaned = []

    def run(argv: list[str], **kwargs: Any) -> None:
        if argv[1] == "rm":
            cleaned.append(argv)
            return
        assert (
            argv[:2] == ["docker", "build"] and "BASE=" + base in argv and "FORMAT=" + fmt in argv
        )
        context = Path(argv[-1])
        assert sorted(p.name for p in context.iterdir()) == ["candidate", "harness"]
        assert sorted(p.name for p in (context / "harness").iterdir()) == sorted(
            (*clean.HARNESS, "PROVENANCE.json")
        )
        [staged] = (context / "candidate").iterdir()
        assert (
            staged.name == "package" + clean.SUFFIX[fmt]
            and staged.read_bytes() == package.read_bytes()
        )
        assert json.loads(receipt_path.read_bytes())["status"] == "blocked"
        if fault == "install":
            raise subprocess.CalledProcessError(5, argv)
        Path(argv[argv.index("--iidfile") + 1]).write_text(image)

    def check(argv: list[str], **kwargs: Any) -> str:
        assert argv[:3] == ["docker", "run", "--rm"] and argv[-2:] == ["observe", fmt]
        assert (
            argv[argv.index("--network") + 1] == "none"
            and argv[argv.index("--user") + 1] == "65534:65534"
        )
        assert (
            argv[argv.index("--cap-drop") + 1] == "ALL" and "--read-only" in argv and image in argv
        )
        assert not {"--privileged", "--volume", "--mount"} & set(argv)
        observed = receipt(fmt, clean.digest(provenance), manifest)
        if fault == "health":
            observed["checks"]["desktopUptimeMs"] = 0
        if fault == "portable-recovery":
            # A fabricated portable record is invalid in a native report too.
            observed["portableRecovery"] = {}
        if fault == "rpm-recovery":
            observed["rpmRecovery"] = {}
        if fault == "deb-recovery":
            observed["debRecovery"] = {}
        if fault == "timeout":
            raise subprocess.TimeoutExpired(argv, 180)
        return json.dumps(observed)

    monkeypatch.setattr(clean.subprocess, "run", run)
    monkeypatch.setattr(clean.subprocess, "check_output", check)
    passed = clean.clean_smoke(tmp_path, fmt, "off", receipt_path)
    result = json.loads(receipt_path.read_bytes())
    assert result["source"] == source and result["asset"] == manifest["assets"][0]
    assert result["baseDigest"] == base and "stale" not in result
    assert passed == (fault is None) and (result["status"] == "passed") == passed
    if passed:
        assert result["installedImageId"] == image and result["observation"] == receipt(
            fmt, clean.digest(provenance), manifest
        )
    else:
        assert result["error"] and "observation" not in result
        assert result["stage"] == ("install" if fault == "install" else "offline-smoke")
    assert bool(cleaned) == (fault == "timeout")


@pytest.mark.parametrize(
    "field",
    [
        "format",
        "manifestSha256",
        "uid",
        "interfaces",
        "distribution",
        "toolPaths",
        "binDir",
        "packageOwner",
        "packages",
        "checks",
    ],
)
def test_partial_or_different_worker_receipt_is_ineligible(field: str) -> None:
    manifest = {
        "assets": [{"name": "candidate.deb", "sha256": "b" * 64}],
        "executables": [{"name": "zoc-studio", "sha256": "c" * 64}],
    }
    value = receipt("deb", "a" * 64, manifest)
    value[field] = None
    with pytest.raises(ValueError):
        clean.validate_observation(
            value,
            {"format": "deb", "source": {"version": "1.2.3"}, "manifestSha256": "a" * 64},
            manifest,
        )
