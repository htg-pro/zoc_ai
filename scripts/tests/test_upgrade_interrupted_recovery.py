"""Verify that an interruption receipt belongs to exactly one package transition."""

from __future__ import annotations

import sys
from pathlib import Path

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import upgrade_interrupted_recovery as recovery
import upgrade_qualification as files
from test_upgrade_qualification import package_fixture


@pytest.mark.parametrize("fault", [None, "wrong-stage", "different-archive", "different-after"])
def test_actual_portable_interruption_binds_both_captures(
    tmp_path: Path, fault: str | None
) -> None:
    path, pinned, _, prior_binaries, candidate_binaries = package_fixture(tmp_path, "portable")
    contract = (path, pinned)
    value = files.contract(*contract)
    before_path, after_path = tmp_path / "before.json", tmp_path / "after.json"
    before = (before_path, files.publish(before_path, files.capture_inventory(*contract, "before")))
    report_path = tmp_path / "interruption.json"
    result = recovery.run(contract, before, after_path, report_path)
    after = (after_path, result["afterSha256"])
    preserved = files.verify_preservation(*contract, *before, *after)
    observed = files.load_json(report_path, result["reportSha256"])
    assert preserved["status"] == "preserved"
    assert observed["recovery"]["priorBinaryPreserved"] is True
    for lane, expected in (("prior", prior_binaries), ("candidate", candidate_binaries)):
        binaries = Path(value["installedBinDirs"][lane])
        assert {path.name: path.read_bytes() for path in binaries.iterdir()} == expected
    if fault is None:
        recovery.check_report(
            (report_path, result["reportSha256"]), value, before, after, preserved
        )
        return
    if fault == "wrong-stage":
        observed["recovery"]["interruptedAt"] = "before-extraction"
    elif fault == "different-archive":
        observed["recovery"]["archiveSha256"] = "0" * 64
    else:
        observed["afterSha256"] = before[1]
    bad = tmp_path / "unmatched.json"
    pin = files.publish(bad, observed)
    with pytest.raises(files.PreservationError):
        recovery.check_report((bad, pin), value, before, after, preserved)


def test_changed_prior_state_refuses_to_start_upgrade(tmp_path: Path) -> None:
    path, pinned, _, _, _ = package_fixture(tmp_path, "portable")
    value = files.contract(path, pinned)
    before_path = tmp_path / "before.json"
    before_hash = files.publish(before_path, files.capture_inventory(path, pinned, "before"))
    (Path(value["stateRoots"]["home"]) / ".zoc-studio/config.json").write_text("different state")
    output, after = tmp_path / "recovery.json", tmp_path / "after.json"
    with pytest.raises(files.PreservationError, match="differs from capture"):
        recovery.run((path, pinned), (before_path, before_hash), after, output)
    assert not Path(value["installedBinDirs"]["candidate"]).parent.exists()
    assert not after.exists() and not output.exists()
