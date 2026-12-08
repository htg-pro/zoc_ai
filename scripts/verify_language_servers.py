#!/usr/bin/env python3
"""Verify the Monaco LSP `make doctor` section against the install-table (task 12.4).

Design "Setup / doctor verification" (R8.2, R8.3, R8.6):

1. `make doctor` names all three language-server binaries.
2. Every doctor "MISSING (...)" fallback carries a non-empty install command
   (so a *simulated-missing* line always shows how to install the binary).
3. The set of binaries the doctor checks equals the install-table keys, and the
   commands match — so a binary is only ever reported missing when its install
   command is known (R8.6, single source of truth).

Run directly:  python3 scripts/verify_language_servers.py
Exits non-zero (via AssertionError) on any violation.
"""

from __future__ import annotations

import json
import os
import re
import shutil
import subprocess
import sys
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent
MAKEFILE = REPO / "Makefile"
INSTALL_SCRIPT = REPO / "scripts" / "install-language-servers.sh"
EXPECTED_BINARIES = {"pyright-langserver", "typescript-language-server", "rust-analyzer"}

# Matches a doctor line's fallback, e.g.
#   ; pyright-langserver --version 2>/dev/null || echo "MISSING (uv pip install pyright)"
_DOCTOR_LINE = re.compile(r';\s*([A-Za-z0-9_-]+)\s+--version[^|]*\|\|\s*echo\s+"MISSING \((.*?)\)"')


def doctor_section() -> str:
    """The Makefile 'Language servers (Monaco LSP)' doctor section text."""
    text = MAKEFILE.read_text(encoding="utf-8")
    start = text.index("Language servers (Monaco LSP)")
    end = text.index("Linux runtime deps", start)
    return text[start:end]


def doctor_missing_pairs() -> dict[str, str]:
    """(binary -> install command) parsed from the doctor MISSING fallbacks, *rendered*.

    Rendered rather than compared as source text (P3 item 20): both sides now read their pinned versions
    from ``scripts/prebuilts.json``, and they spell that read differently — ``$$(…)`` in a Makefile,
    a shell variable in the install table. Comparing the spellings would fail on two commands that
    produce identical output, and comparing nothing would let them drift. So each side is expanded and
    the *commands a user would run* are compared.
    """
    pairs: dict[str, str] = {}
    for binary, cmd in _DOCTOR_LINE.findall(doctor_section()):
        # `$$` is make's escape for a literal `$`; the shell that finally runs this sees one.
        pairs[binary] = expand(cmd.strip().replace("$$", "$"))
    return pairs


def expand(command: str) -> str:
    """Run a command through the shell's expansion only, so ``$(…)`` becomes its output."""
    result = subprocess.run(
        ["sh", "-c", f'printf "%s" "{command}"'],
        cwd=REPO,
        capture_output=True,
        text=True,
        check=False,
    )
    assert result.returncode == 0, f"could not expand {command!r}: {result.stderr.strip()}"
    return result.stdout.strip()


def install_table_pairs() -> dict[str, str]:
    """(binary -> install command) from install-language-servers.sh, as the script itself renders it.

    Sourced rather than pattern-matched, because the table interpolates the manifest's pinned versions
    and a regex over the source would capture the variable names instead of the commands.
    ``LSP_SOURCED`` is what makes this read free of side effects — without it, sourcing the script
    *installs* the language servers.
    """
    result = subprocess.run(
        # Quoted: this repository's own path contains a space, and an unquoted `.` argument split on it.
        ["sh", "-c", f'. "{INSTALL_SCRIPT.as_posix()}"; lsp_server_table'],
        cwd=REPO,
        capture_output=True,
        text=True,
        check=False,
        env={**os.environ, "LSP_SOURCED": "1"},
    )
    assert result.returncode == 0, f"could not render the install table: {result.stderr.strip()}"
    pairs: dict[str, str] = {}
    for line in result.stdout.splitlines():
        if "|" in line:
            binary, cmd = line.split("|", 1)
            pairs[binary.strip()] = cmd.strip()
    return pairs


def pinned_versions_reach_both_sides(table: dict[str, str]) -> None:
    """Every version in the manifest that a table row names must appear in that row (P3 item 20).

    The check that makes the manifest load-bearing rather than decorative: a row that stopped
    interpolating it — a stray quoted heredoc, a hand-edited spec — would still *look* right and would
    install whatever is current today.
    """
    manifest = json.loads((REPO / "scripts" / "prebuilts.json").read_text(encoding="utf-8"))
    versions = {name: row["version"] for name, row in manifest["tools"].items()}
    assert versions["pyright"] in table["pyright-langserver"], (
        f"the pyright row does not carry the pinned {versions['pyright']}: "
        f"{table['pyright-langserver']!r}"
    )
    for package in ("typescript-language-server", "typescript"):
        assert versions[package] in table["typescript-language-server"], (
            f"the typescript row does not carry the pinned {package} {versions[package]}: "
            f"{table['typescript-language-server']!r}"
        )


def main() -> int:
    doctor = doctor_missing_pairs()
    table = install_table_pairs()

    # (3) The checked-binary set equals the install-table keys (R8.6).
    assert set(doctor) == set(table), f"doctor set {set(doctor)} != table set {set(table)}"
    assert set(table) == EXPECTED_BINARIES, f"table {set(table)} != expected {EXPECTED_BINARIES}"

    # (2) Every reported-missing binary has a non-empty install command that
    #     matches the single source of truth (the install table).
    for binary, cmd in doctor.items():
        assert cmd, f"doctor MISSING line for {binary!r} has no install command"
        assert (
            cmd == table[binary]
        ), f"{binary}: doctor command {cmd!r} != install-table command {table[binary]!r}"

    # (4) And both sides really do carry the manifest's pinned versions (P3 item 20).
    pinned_versions_reach_both_sides(table)

    # (1) `make doctor` actually names all three binaries (best-effort: needs make).
    if shutil.which("make"):
        result = subprocess.run(
            ["make", "doctor"],
            cwd=REPO,
            capture_output=True,
            text=True,
            check=False,
        )
        combined = result.stdout + result.stderr
        for binary in EXPECTED_BINARIES:
            assert binary in combined, f"`make doctor` output does not name {binary!r}"

    print("OK: `make doctor` names all three language servers;")
    print("    the checked-binary set equals the install-table keys;")
    print("    every reported-missing binary carries its known install command;")
    print("    and both sides carry the versions pinned in scripts/prebuilts.json.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
