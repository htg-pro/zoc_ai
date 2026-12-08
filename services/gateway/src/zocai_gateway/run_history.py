"""Run history, folded out of the Tier 1 Session_Diary.

``run_state.RunLifecycle`` is an in-memory FSM: when the Gateway process exits,
every run it knew about is gone. The only durable record of a run in this system
is ``.zocai/session_diary.jsonl``, which mirrors every emitted SSE event tagged
with its ``runId`` and ``ts`` (R9.3/R9.4). ``memory.reconstruction`` already reads
that log to rebuild *one* run for a reconnecting renderer; this module answers the
other question — "what runs have happened here?" — by grouping the same entries by
``runId``.

It is deliberately pure: it takes the parsed entries and returns summaries, so it
is testable without a disk or an app (see ``__main__`` at the bottom). The route
``GET /v1/agent/runs`` is the only caller.

## What the diary can and cannot say

The event contract (``shared_schema.agent_events``) fixes what is recoverable:

- **title** — ``IntentEvent.text``, the user's own words. A run with no intent
  event falls back to its ``SummaryEvent.text``, then to its id.
- **state** — see :func:`_state_of`. Two different frames are terminal, which is
  the subtlety this module got wrong for as long as it existed: a clean run ends
  in ``done``, while a failed *or* cancelled one ends in the R3.10 synthetic
  ``command`` marker ``<stage:error_closed>``. Nothing in this system has ever
  emitted ``done`` with ``ok=False``, so reading merged/failed off ``DoneEvent.ok``
  alone left every failed and every cancelled run in the history reading
  *running* — for ever, since a closed run never writes again.
- **filesChanged** — ``DoneEvent.filesChanged`` when the run reported one, else
  the number of distinct ``edit-file`` paths seen. The FSM builds its terminal
  ``DoneEvent`` from data it owns, which does not include the count, so the field
  arrives at its ``0`` default and a positive value is the only trustworthy one.
- **tokensUsed** — the highest ``BudgetEvent.tokensUsed`` in the group. The field
  is cumulative for the run, so the last frame is the total and the max is that
  same number robust to a torn line. A run that never reached the ReAct loop has
  no budget frame and no token count, which is *unknown*, not zero.
- **modelTier** — ``IntentEvent.modelTier``, which is ``local-slm | edge | cloud``.
  The diary records the *tier*, never the model's name: no event in the contract
  carries one. So a run row cannot say "qwen3-coder-30b" however much the design
  would like it to, and inferring it from whatever model happens to be resident
  now would attribute today's model to a run from last week.

There is still no producer for a run's **branch** or its **cost**, and none for
per-run GPU time: the diary carries no such event.
"""

from __future__ import annotations

from dataclasses import dataclass
from datetime import datetime
from pathlib import Path
from typing import Literal

# `DiaryEntry` from its own module rather than through `reconstruction`, which
# only re-exports it: mypy runs with implicit re-export off, so importing it from
# there is an `attr-defined` error even though it resolves at runtime.
from zocai_gateway.memory.diary_worker import DiaryEntry
from zocai_gateway.memory.reconstruction import read_diary_entries
from zocai_gateway.stages import Stage

__all__ = ["CANCELLED_TAG", "RunState", "RunSummary", "read_run_history", "summarize_runs"]

#: The five states a finished-or-running run can be drawn in. Matches the
#: renderer's `RunState` in `screens/Overview.tsx` exactly — a sixth value here
#: would render as an uncoloured row rather than fail.
RunState = Literal["merged", "review", "running", "failed", "cancelled"]

#: Event types that mean the run is parked waiting for a person.
_AWAITING = frozenset({"review", "approval"})

#: The R3.10 error terminal, which reaches the diary as a ``command`` event rather
#: than a ``done`` (see ``fsm._stage_event``). Built from :class:`Stage` rather
#: than spelled out so a rename of the stage fails here instead of silently
#: turning every failed run back into "running".
_ERROR_TERMINAL = f"<stage:{Stage.ERROR_CLOSED.value}>"

#: ``error_tag`` on that marker when the user pressed Stop, as opposed to when the
#: run fell over. Public because the writer and the reader must not drift:
#: ``run_pipeline.AgentRunPipeline._mark_cancelled_in_diary`` is the only writer.
CANCELLED_TAG = "cancelled"


@dataclass(frozen=True, slots=True)
class RunSummary:
    """One row of run history. ``as_payload`` is the wire form."""

    run_id: str
    title: str
    state: RunState
    files_changed: int
    started_at: str
    ended_at: str
    duration_ms: int | None
    model_tier: str | None
    tokens_used: int | None

    def as_payload(self) -> dict[str, object]:
        """camelCase, matching the agent-event surface this is read alongside."""
        return {
            "runId": self.run_id,
            "title": self.title,
            "state": self.state,
            "filesChanged": self.files_changed,
            "startedAt": self.started_at,
            "endedAt": self.ended_at,
            "durationMs": self.duration_ms,
            "modelTier": self.model_tier,
            "tokensUsed": self.tokens_used,
        }


def _elapsed_ms(first_ts: str, last_ts: str) -> int | None:
    """Wall time between two ISO-8601 stamps, or ``None`` when either is unusable.

    A torn or hand-edited diary line can carry anything in ``ts``; a run list must
    not fail to render because one stamp is junk, so an unparseable pair yields no
    duration rather than an exception. Negative results are dropped for the same
    reason — a clock that went backwards mid-run is not a negative duration.
    """
    try:
        start = datetime.fromisoformat(first_ts)
        end = datetime.fromisoformat(last_ts)
    except (TypeError, ValueError):
        return None
    delta = (end - start).total_seconds() * 1000.0
    return int(delta) if delta >= 0 else None


def _state_of(entries: list[DiaryEntry]) -> RunState:
    """Fold a run's events into one of the five drawn states.

    A terminal frame is authoritative wherever it sits: an event mirrored after it
    (a late ``summary``, say) must not reopen a closed run. There are two of them,
    and missing the second one is what used to leave failed and cancelled runs
    reading *running* for ever — see the module header.
    """
    for entry in entries:
        if entry.type == "done":
            return "merged" if bool(entry.payload.get("ok")) else "failed"
        if entry.type == "command" and entry.payload.get("command") == _ERROR_TERMINAL:
            tag = entry.payload.get("errorTag") or entry.payload.get("error_tag")
            return "cancelled" if tag == CANCELLED_TAG else "failed"

    for entry in reversed(entries):
        if entry.type not in _AWAITING:
            continue
        # An approval that has already been decided is not still waiting.
        if entry.type == "approval" and entry.payload.get("decision") is not None:
            break
        return "review"

    return "running"


def _title_of(entries: list[DiaryEntry], run_id: str) -> str:
    """The user's intent, else the agent's summary, else the bare id."""
    for entry in entries:
        if entry.type == "intent":
            text = entry.payload.get("text")
            if isinstance(text, str) and text.strip():
                return text.strip()
    for entry in entries:
        if entry.type == "summary":
            text = entry.payload.get("text")
            if isinstance(text, str) and text.strip():
                return text.strip()
    return run_id


def _files_changed(entries: list[DiaryEntry]) -> int:
    """``done.filesChanged`` when the run reported one, else the distinct edit paths.

    The two disagree while a run is open, which is the point: a row that reads
    "3 files" mid-run should keep counting, and one that reads it after ``done``
    should report what the runtime committed to rather than re-derive it.

    Only a *positive* count is taken from ``done``. The FSM builds its terminal
    ``DoneEvent`` from the four fields it owns (stage, seq, runId, ts), so
    ``filesChanged`` arrives at its schema default of ``0`` on every clean run —
    trusting that zero reported "changed nothing" for runs that had edited files.
    """
    for entry in entries:
        if entry.type == "done":
            count = entry.payload.get("filesChanged")
            if isinstance(count, int) and count > 0:
                return count
    paths = {
        entry.payload["path"]
        for entry in entries
        if entry.type == "edit-file" and isinstance(entry.payload.get("path"), str)
    }
    return len(paths)


def _tokens_used(entries: list[DiaryEntry]) -> int | None:
    """The run's total prompt+completion tokens, or ``None`` when none were counted.

    ``BudgetEvent.tokensUsed`` is cumulative for the run, so the highest value in
    the group is the total — the max rather than the last frame only because a
    torn or reordered line should cost nothing here.

    ``None`` is load-bearing. A run that failed during allocation never entered the
    ReAct loop and so emitted no budget frame at all; reporting that as ``0`` would
    claim the model was asked for nothing, which is a different fact from not
    knowing. The renderer draws the two differently.
    """
    counts: list[int] = []
    for entry in entries:
        count = entry.payload.get("tokensUsed")
        if entry.type == "budget" and isinstance(count, int) and not isinstance(count, bool):
            counts.append(count)
    return max(counts) if counts else None


def _model_tier(entries: list[DiaryEntry]) -> str | None:
    for entry in entries:
        if entry.type == "intent":
            tier = entry.payload.get("modelTier")
            if isinstance(tier, str) and tier:
                return tier
    return None


def summarize_runs(entries: list[DiaryEntry], *, limit: int | None = None) -> list[RunSummary]:
    """Group ``entries`` by ``runId`` and fold each group into a summary.

    Runs come back newest-activity-first — ordered by the highest ``seq`` in the
    group, not by ``ts``, because ``seq`` is assigned atomically at emission and is
    the diary's own definition of order (R6.5). Two events written in the same
    millisecond order correctly under ``seq`` and arbitrarily under ``ts``.

    Args:
        entries: Parsed diary entries, in any order.
        limit: Keep at most this many runs, newest first. ``None`` keeps all.
    """
    grouped: dict[str, list[DiaryEntry]] = {}
    for entry in entries:
        grouped.setdefault(entry.run_id, []).append(entry)

    summaries: list[tuple[int, RunSummary]] = []
    for run_id, group in grouped.items():
        group.sort(key=lambda entry: entry.seq)
        summaries.append(
            (
                group[-1].seq,
                RunSummary(
                    run_id=run_id,
                    title=_title_of(group, run_id),
                    state=_state_of(group),
                    files_changed=_files_changed(group),
                    started_at=group[0].ts,
                    ended_at=group[-1].ts,
                    duration_ms=_elapsed_ms(group[0].ts, group[-1].ts),
                    model_tier=_model_tier(group),
                    tokens_used=_tokens_used(group),
                ),
            )
        )

    summaries.sort(key=lambda pair: pair[0], reverse=True)
    ordered = [summary for _, summary in summaries]
    return ordered if limit is None else ordered[:limit]


def read_run_history(diary_path: Path | str, *, limit: int | None = None) -> list[RunSummary]:
    """Read the diary at ``diary_path`` and summarize every run in it."""
    return summarize_runs(read_diary_entries(diary_path), limit=limit)


if __name__ == "__main__":  # pragma: no cover - the module's runnable check
    import tempfile

    def _entry(seq: int, run: str, kind: str, ts: str, **payload: object) -> DiaryEntry:
        return DiaryEntry(seq=seq, run_id=run, type=kind, ts=ts, payload=payload)

    # Two runs interleaved in one log, which is what a real diary looks like.
    log = [
        _entry(
            1,
            "r-a",
            "intent",
            "2026-08-19T10:00:00+00:00",
            text="Fix the stream tail",
            modelTier="local-slm",
        ),
        _entry(2, "r-b", "intent", "2026-08-19T10:00:05+00:00", text="Bump tauri"),
        _entry(3, "r-a", "edit-file", "2026-08-19T10:01:00+00:00", path="a.ts"),
        _entry(4, "r-a", "edit-file", "2026-08-19T10:01:01+00:00", path="a.ts"),
        _entry(5, "r-b", "review", "2026-08-19T10:02:00+00:00"),
        _entry(6, "r-a", "done", "2026-08-19T10:04:12+00:00", ok=True, filesChanged=3),
    ]
    runs = summarize_runs(log)

    # Newest activity first — r-b's last event (seq 5) is older than r-a's (seq 6).
    assert [run.run_id for run in runs] == ["r-a", "r-b"], runs
    done, waiting = runs
    assert done.state == "merged", done
    assert done.title == "Fix the stream tail", done
    assert done.files_changed == 3, done  # done.filesChanged wins over the 1 distinct path
    assert done.duration_ms == 252_000, done  # 4m 12s
    assert done.model_tier == "local-slm", done
    assert done.tokens_used is None, done  # no budget frame in this log
    assert waiting.state == "review", waiting
    assert waiting.model_tier is None, waiting
    assert waiting.files_changed == 0, waiting

    # A run still open reads "running" and counts its distinct edit paths.
    open_run = summarize_runs(log[:4])[0]
    assert open_run.state == "running", open_run
    assert open_run.files_changed == 1, open_run

    # done wins wherever it sits: a late summary must not reopen a closed run.
    reopened = summarize_runs(
        [*log, _entry(7, "r-a", "summary", "2026-08-19T10:05:00+00:00", text="late")]
    )
    assert reopened[0].state == "merged", reopened[0]

    # The FSM's own `done` carries no count, so the distinct edit paths must win over
    # its `0` default — the regression that made every clean run report "0 files".
    fsm_done = summarize_runs(
        [
            _entry(1, "r-e", "edit-file", "2026-08-19T12:00:00+00:00", path="x.ts"),
            _entry(2, "r-e", "edit-file", "2026-08-19T12:00:01+00:00", path="y.ts"),
            _entry(3, "r-e", "done", "2026-08-19T12:00:02+00:00", ok=True, filesChanged=0),
        ]
    )[0]
    assert fsm_done.files_changed == 2, fsm_done

    # The R3.10 error terminal is a `command`, not a `done`. Both outcomes it carries
    # must be terminal, or a failed run sits in the history as "Running…" for ever.
    def _terminal(seq: int, run: str, tag: str) -> DiaryEntry:
        return _entry(
            seq, run, "command", "2026-08-19T13:00:00+00:00", command=_ERROR_TERMINAL, errorTag=tag
        )

    failed_log = [_entry(1, "r-f", "intent", "2026-08-19T13:00:00+00:00", text="x")]
    assert summarize_runs(failed_log)[0].state == "running", failed_log
    assert summarize_runs([*failed_log, _terminal(2, "r-f", "tool_error")])[0].state == "failed"
    assert summarize_runs([_terminal(2, "r-g", CANCELLED_TAG)])[0].state == "cancelled"
    # A cancel that arrives while the run was parked on review is still a cancel.
    assert (
        summarize_runs(
            [
                _entry(1, "r-h", "review", "2026-08-19T13:00:00+00:00"),
                _terminal(2, "r-h", CANCELLED_TAG),
            ]
        )[0].state
        == "cancelled"
    )

    # Tokens: cumulative, so the highest frame is the run's total.
    counted = summarize_runs(
        [
            _entry(
                1, "r-i", "budget", "2026-08-19T14:00:00+00:00", tokensUsed=900, tokenLimit=8192
            ),
            _entry(
                2, "r-i", "budget", "2026-08-19T14:00:09+00:00", tokensUsed=48_213, tokenLimit=8192
            ),
        ]
    )[0]
    assert counted.tokens_used == 48_213, counted

    # A decided approval is not still waiting.
    decided = summarize_runs(
        [
            _entry(
                1, "r-c", "approval", "2026-08-19T11:00:00+00:00", prompt="?", decision="approve"
            ),
        ]
    )
    assert decided[0].state == "running", decided[0]

    # A junk stamp costs the duration, never the row.
    junk = summarize_runs([_entry(1, "r-d", "intent", "not-a-date", text="x")])
    assert junk[0].duration_ms is None, junk[0]

    # The wire form is what the renderer reads, so assert its keys too.
    assert set(done.as_payload()) == {
        "runId",
        "title",
        "state",
        "filesChanged",
        "startedAt",
        "endedAt",
        "durationMs",
        "modelTier",
        "tokensUsed",
    }

    # End to end through the real writer and the real reader: what DiaryWorker
    # renders is what read_diary_entries parses, so a rename on either side fails
    # here rather than silently producing an empty run list in the UI.
    with tempfile.TemporaryDirectory() as tmp:
        diary = Path(tmp) / "session_diary.jsonl"
        diary.write_text(
            log[0].to_json_line() + log[5].to_json_line(),
            encoding="utf-8",
        )
        from_disk = read_run_history(diary)
    assert [run.run_id for run in from_disk] == ["r-a"], from_disk
    assert from_disk[0].state == "merged", from_disk[0]
    assert from_disk[0].title == "Fix the stream tail", from_disk[0]

    print("run_history: ok")
