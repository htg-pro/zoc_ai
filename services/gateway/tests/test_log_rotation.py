"""Bounded append-only files — P3 item 21.

Three properties, and the third is the one that makes rotating the diary safe at all:

1. a file under the cap is left alone, and one at the cap is moved to ``<name>.1``;
2. rotating twice keeps one generation rather than failing on an existing destination;
3. ``read_diary_entries`` reads across generations in write order, so capping the Session_Diary does not
   shorten what a run can be reconstructed from — the diary is the only durable record of a run.

Feature: zoc-agent-chat-rebuild, P3 item 21 (R9.3, R9.4, R10.3, §15.1).
"""

from __future__ import annotations

import json
from pathlib import Path

from zocai_gateway.log_rotation import (
    MAX_LOG_BYTES,
    generations,
    rotate_if_full,
    rotated_path,
)
from zocai_gateway.memory.diary_worker import DiaryWorker
from zocai_gateway.memory.reconstruction import read_diary_entries
from zocai_gateway.security import log_security_event, security_log_path


def test_a_file_under_the_cap_is_left_alone(tmp_path: Path) -> None:
    path = tmp_path / "security.log"
    path.write_text("one\n", encoding="utf-8")
    assert rotate_if_full(path, max_bytes=1024) is False
    assert path.read_text(encoding="utf-8") == "one\n"
    assert not rotated_path(path).exists()


def test_a_full_file_moves_aside_and_the_name_keeps_its_kind(tmp_path: Path) -> None:
    path = tmp_path / "session_diary.jsonl"
    path.write_text("x" * 64, encoding="utf-8")
    assert rotate_if_full(path, max_bytes=64) is True
    # `.jsonl.1`, not `.1`: a rotated file that no longer looks like a JSONL file is a file nobody
    # thinks to open.
    assert (tmp_path / "session_diary.jsonl.1").exists()
    assert not path.exists()


def test_rotating_twice_keeps_one_generation(tmp_path: Path) -> None:
    path = tmp_path / "security.log"
    path.write_text("first", encoding="utf-8")
    rotate_if_full(path, max_bytes=1)
    path.write_text("second", encoding="utf-8")
    # The second rotation must not fail on the existing destination — that would leave the live file
    # growing forever after one roll, which is the bug this replaces.
    assert rotate_if_full(path, max_bytes=1) is True
    assert rotated_path(path).read_text(encoding="utf-8") == "second"


def test_a_missing_file_is_not_full(tmp_path: Path) -> None:
    assert rotate_if_full(tmp_path / "never-written.log") is False


def test_generations_are_ordered_oldest_first(tmp_path: Path) -> None:
    path = tmp_path / "session_diary.jsonl"
    rotated_path(path).write_text("old\n", encoding="utf-8")
    path.write_text("new\n", encoding="utf-8")
    assert [candidate.name for candidate in generations(path)] == [
        "session_diary.jsonl.1",
        "session_diary.jsonl",
    ]


def test_the_security_log_is_bounded(tmp_path: Path, monkeypatch) -> None:
    monkeypatch.setenv("ZOC_STUDIO_HOME", str(tmp_path))
    # Cap lowered rather than 8 MiB of events written: the threshold is `rotate_if_full`'s to enforce and
    # this asserts that the audit path calls it at all.
    monkeypatch.setattr("zocai_gateway.security.rotate_if_full", lambda path: rotate_if_full(path, 256))
    for index in range(40):
        log_security_event("prompt_injection", f"detection {index}", path="src/a.ts")

    path = security_log_path()
    assert path.stat().st_size < 4096, "the live audit log must not grow without bound"
    assert rotated_path(path).exists(), "the previous generation is kept, not discarded"


def _write_run(diary: Path, count: int) -> None:
    """Drive `count` events through a real worker, so the file is written the way production writes it."""
    worker = DiaryWorker(diary)
    worker.start()
    try:
        for seq in range(count):
            # The worker takes the *event mapping* and assigns the FIFO `seq` itself (R9.4), which is what
            # makes the ordering assertion below meaningful rather than a restatement of the input.
            worker.append(
                {
                    "runId": "r-1",
                    "type": "command",
                    "ts": f"2026-08-31T00:00:{seq:02d}+00:00",
                    "payload": {"text": f"step {seq}"},
                }
            )
        worker.wait_until_idle(timeout=5.0)
    finally:
        worker.stop()


def test_a_rolled_diary_still_reconstructs_the_whole_run(tmp_path: Path, monkeypatch) -> None:
    events = 20
    # The cap is *measured*, not guessed: write the run once with rotation off to learn what it costs, then
    # set the cap to 60% of that. Above half means the run rolls exactly once — which is the case that
    # matters, because a run that rolls twice loses its oldest events by design (one generation is one
    # generation) and asserting the whole sequence then would assert something this design never promised.
    # A hardcoded byte count would silently become a two-roll test the day an entry gains a field.
    unrolled = tmp_path / "measure.jsonl"
    monkeypatch.setattr("zocai_gateway.memory.diary_worker.rotate_if_full", lambda path: False)
    _write_run(unrolled, events)
    cap = int(unrolled.stat().st_size * 0.6)

    diary = tmp_path / "session_diary.jsonl"
    monkeypatch.setattr(
        "zocai_gateway.memory.diary_worker.rotate_if_full",
        lambda path: rotate_if_full(path, cap),
    )
    _write_run(diary, events)

    assert rotated_path(diary).exists(), "the cap must actually have fired"
    entries = read_diary_entries(diary)
    # Every event, in order, across both generations: a resumed run rebuilds from all of its events and
    # not just the ones written since the last roll (R10.3).
    assert [entry.seq for entry in entries] == list(range(events))
    # `payload` is the whole emitted event, which is what a reconstruction replays — so this asserts the
    # oldest event survived the roll intact, not merely that its `seq` did.
    assert entries[0].payload["payload"]["text"] == "step 0"
    assert entries[0].run_id == "r-1"


def test_the_cap_matches_desktop_cores(tmp_path: Path) -> None:
    # `SidecarLog::MAX_LOG_BYTES` in apps/desktop/src/sidecar.rs. One ceiling for the product, so there
    # is one number to change rather than a per-file guess.
    assert MAX_LOG_BYTES == 8 * 1024 * 1024
    assert json.dumps({"ok": True})  # keeps the import honest about what a record is
