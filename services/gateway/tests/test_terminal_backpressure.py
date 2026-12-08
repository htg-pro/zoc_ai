"""Feature: zoc-agent-chat-rebuild. Terminal backlog bounds without spawning processes/sockets."""

from __future__ import annotations

import asyncio
import json
import threading
from collections.abc import Callable
from pathlib import Path

import pytest
from shared_schema.models import TerminalSessionStatus
from zocai_gateway.app import SpawnTerminalRequest, TerminalProcess


@pytest.fixture
def terminal(tmp_path: Path, monkeypatch: pytest.MonkeyPatch) -> TerminalProcess:
    def no_spawn(self: TerminalProcess, request: SpawnTerminalRequest) -> None:
        pass

    monkeypatch.setattr(TerminalProcess, "_spawn", no_spawn)
    return TerminalProcess(SpawnTerminalRequest(cmd="test-process"), cwd=str(tmp_path))


def test_disconnected_noisy_process_keeps_a_bounded_tail(terminal: TerminalProcess) -> None:
    for index in range(3000):
        terminal._publish_output(f"{index}:".encode() + b"x" * 4000)
    assert terminal._events.qsize() == terminal.OUTPUT_BACKLOG_EVENTS
    assert terminal._events.maxsize == terminal.OUTPUT_BACKLOG_EVENTS
    notice = terminal._take_event()
    assert notice is not None
    assert notice["truncated"] is True
    assert isinstance(notice["droppedBytes"], int) and notice["droppedBytes"] > 0
    assert "bytes dropped" in str(notice["chunk"])
    assert terminal._events.qsize() == terminal.OUTPUT_BACKLOG_EVENTS - 1
    retained: list[str] = [str(notice["chunk"])]
    while not terminal._events.empty():
        item = terminal._take_event()
        assert item is not None and "_bytes" not in item
        retained.append(str(item["chunk"]))
    assert "2999:" in "".join(retained)


def test_oversized_input_chunk_is_bounded_and_reports_exact_loss(terminal: TerminalProcess) -> None:
    raw = b"a" * (terminal.OUTPUT_CHUNK_BYTES * 4)
    terminal._publish_output(raw)
    item = terminal._take_event()
    assert item is not None
    assert item["droppedBytes"] == len(raw) - terminal.OUTPUT_CHUNK_BYTES
    assert len(str(item["chunk"])) < terminal.OUTPUT_CHUNK_BYTES + 128


def test_full_backlog_never_blocks_finish_and_exit_is_sticky(terminal: TerminalProcess) -> None:
    for _ in range(terminal.OUTPUT_BACKLOG_EVENTS):
        terminal._publish_output(b"output")
    finisher = threading.Thread(target=terminal._finish, args=(7,), daemon=True)
    finisher.start()
    finisher.join(timeout=1)
    assert not finisher.is_alive(), "terminal completion blocked on output readers"
    assert terminal.session.status == TerminalSessionStatus.exited
    assert terminal.session.exit_code == 7
    events: list[dict[str, object]] = []
    for _ in range(terminal.OUTPUT_BACKLOG_EVENTS + 2):
        item = terminal._take_event()
        assert item is not None
        events.append(item)
        if item["type"] == "exit":
            break
    assert events[0].get("truncated") is True
    assert events[-1] == {"type": "exit", "code": 7, "reason": "exited"}
    assert terminal._take_event() == events[-1]
    terminal._publish_output(b"late data")
    terminal._finish(0)
    assert terminal._take_event() == events[-1]


def test_idle_reader_wait_is_bounded(terminal: TerminalProcess) -> None:
    # No actual worker/executor is started; the queue method returns after its
    # bounded wait even while the process is alive and producing no output.
    terminal.OUTPUT_READER_WAIT_SECONDS = 0
    assert terminal._take_event() is None


@pytest.mark.asyncio
async def test_each_late_sse_reader_observes_exit_once(
    terminal: TerminalProcess, monkeypatch: pytest.MonkeyPatch
) -> None:
    async def inline(function: Callable[[], dict[str, object] | None]) -> dict[str, object] | None:
        return function()

    monkeypatch.setattr(asyncio, "to_thread", inline)
    terminal._stop_requested = True
    terminal._finish(0)
    for _ in range(2):
        frames = [frame async for frame in terminal.events()]
        assert len(frames) == 1
        assert json.loads(frames[0]["data"]) == {"type": "exit", "code": 0, "reason": "stopped"}
