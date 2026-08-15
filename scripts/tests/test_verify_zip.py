"""Guard for the release-zip engine assertion — Model_Catalog R13.3.

The assertion exists so a release built without the llama.cpp toolchain can
never ship. That only holds if the matcher is exact: too loose and the
`.commit` stamp alone satisfies it (a release with no engine passes), too
tight and the triple-suffixed staged sidecar is missed (every real release
fails). Both directions are pinned here, plus one end-to-end run over a
synthetic zip.
"""

from __future__ import annotations

import io
import sys
import tarfile
import zipfile
from pathlib import Path

SCRIPTS = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(SCRIPTS))

import verify_zip  # noqa: E402

TOP = "zoc-studio-v9.9.9"


def test_matcher_accepts_bare_and_triple_suffixed_names() -> None:
    # Bare: what Tauri installs (it strips the triple). Suffixed: what staging
    # writes into apps/desktop/binaries/.
    assert verify_zip._is_engine("usr/bin/llama-server")
    assert verify_zip._is_engine("llama-server")
    assert verify_zip._is_engine("apps/desktop/binaries/llama-server-x86_64-unknown-linux-gnu")
    assert verify_zip._is_engine("apps/desktop/binaries/llama-server-x86_64-pc-windows-msvc.exe")
    assert verify_zip._is_engine("Zoc AI.app/Contents/MacOS/llama-server")


def test_matcher_rejects_the_stamp_and_unrelated_names() -> None:
    # The `.commit` stamp sits right beside the binary and is what a
    # half-finished build leaves behind — if it counted, the check is vacuous.
    assert not verify_zip._is_engine(
        "apps/desktop/binaries/llama-server-x86_64-unknown-linux-gnu.commit"
    )
    assert not verify_zip._is_engine("scripts/build_llamacpp.py")
    assert not verify_zip._is_engine("apps/desktop/binaries/zoc-studio-agent-x86_64-linux")
    assert not verify_zip._is_engine("docs/llama-server.md")


def _write_zip(path: Path, entries: dict[str, bytes]) -> None:
    with zipfile.ZipFile(path, "w") as z:
        for name, data in entries.items():
            z.writestr(f"{TOP}/{name}", data)


def _tarball(members: list[str]) -> bytes:
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:gz") as tf:
        for name in members:
            info = tarfile.TarInfo(name)
            info.size = 1
            tf.addfile(info, io.BytesIO(b"x"))
    return buf.getvalue()


def _base_entries() -> dict[str, bytes]:
    return {req: b"x" for req in verify_zip.REQUIRED}


def test_full_zip_without_an_engine_fails(tmp_path, capsys) -> None:
    entries = _base_entries()
    entries["dist/installers/zoc-studio-9.9.9-linux-x86_64.tar.gz"] = _tarball(
        ["zoc-studio", "zoc-studio-agent"]
    )
    zip_path = tmp_path / "no-engine.zip"
    _write_zip(zip_path, entries)

    sys.argv = ["verify_zip.py", str(zip_path)]
    assert verify_zip.main() == 1
    assert "without an inference engine" in capsys.readouterr().err


def test_engine_inside_the_tarball_passes(tmp_path, capsys) -> None:
    entries = _base_entries()
    entries["dist/installers/zoc-studio-9.9.9-linux-x86_64.tar.gz"] = _tarball(
        ["zoc-studio", "llama-server"]
    )
    zip_path = tmp_path / "engine-in-tar.zip"
    _write_zip(zip_path, entries)

    sys.argv = ["verify_zip.py", str(zip_path)]
    assert verify_zip.main() == 0
    assert "llama-server" in capsys.readouterr().out


def test_staged_sidecar_alone_satisfies_the_check(tmp_path) -> None:
    entries = _base_entries()
    entries["apps/desktop/binaries/llama-server-x86_64-unknown-linux-gnu"] = b"x"
    entries["dist/installers/zoc-studio-9.9.9-linux-x86_64.tar.gz"] = _tarball(["zoc-studio"])
    zip_path = tmp_path / "engine-staged.zip"
    _write_zip(zip_path, entries)

    sys.argv = ["verify_zip.py", str(zip_path)]
    assert verify_zip.main() == 0


def test_source_only_does_not_require_the_engine(tmp_path) -> None:
    zip_path = tmp_path / "source-only.zip"
    _write_zip(zip_path, _base_entries())

    sys.argv = ["verify_zip.py", str(zip_path), "--source-only"]
    assert verify_zip.main() == 0
