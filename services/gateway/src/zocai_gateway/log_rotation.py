"""Bounding the append-only files this service writes — P3 item 21.

Desktop_Core's ``SidecarLog`` has capped the two sidecar logs at 8 MiB for a long time; the files this
service appends to itself had no ceiling at all. Two of them:

* ``~/.zoc-studio/security.log`` — one JSONL record per prompt-injection detection, blocked traversal or
  permission denial (§15.1).
* ``.zocai/session_diary.jsonl`` — **one entry per emitted SSE event** (R9.3), which is the one that
  actually grows: it lives inside the user's own repository, and a long session writes thousands of
  lines into it.

## One generation, and readers that read both

Rotation here is `os.replace` to ``<name>.1``, keeping exactly one generation — the same shape
``SidecarLog`` uses, for the same reason: the point is to bound disk, not to preserve history.

The diary needs more care than a log, because it is not only a log. It is the **only durable record of a
run**: ``memory.reconstruction`` resumes an interrupted run from its trailing entries, and
``GET /v1/agent/runs`` lists run history by grouping them. So rotating it while a run is in flight would
otherwise truncate that run's own beginning, and a resumed run would rebuild from half its events.

[`generations`] is what makes that safe: readers take the rotated file *and* the live one, oldest first,
so a rotation moves bytes without moving the boundary of what can be read back. Only the generation
before last is ever lost, and by then it is two files deep in a bounded store.

Nothing here raises. These are audit and mirror paths — the operation being logged must not fail because
the log could not be rolled.
"""

from __future__ import annotations

import logging
import os
from pathlib import Path

__all__ = [
    "MAX_LOG_BYTES",
    "generations",
    "rotate_if_full",
    "rotated_path",
]

logger = logging.getLogger(__name__)

#: Matches Desktop_Core's ``SidecarLog::MAX_LOG_BYTES``, so every capped file in the product has the
#: same ceiling and one number to change.
MAX_LOG_BYTES = 8 * 1024 * 1024


def rotated_path(path: Path) -> Path:
    """``session_diary.jsonl`` → ``session_diary.jsonl.1``.

    Suffix *appended* rather than replaced: ``Path.with_suffix`` would turn ``session_diary.jsonl`` into
    ``session_diary.1`` and leave the rotated file looking like a different kind of thing.
    """
    return path.with_name(path.name + ".1")


def rotate_if_full(path: Path, max_bytes: int = MAX_LOG_BYTES) -> bool:
    """Move ``path`` aside if it has reached ``max_bytes``. Answers whether it was moved.

    ``os.replace`` rather than ``Path.rename``: on Windows the latter raises when the destination
    exists, which would mean the *second* rotation of every file failing forever.
    """
    try:
        if path.stat().st_size < max_bytes:
            return False
        os.replace(path, rotated_path(path))
    except FileNotFoundError:
        # Nothing written yet, or another writer rotated it first. Both mean "not full".
        return False
    except OSError:
        # A read-only directory, or a Windows handle held open elsewhere. The append that follows will
        # either succeed into an oversized file or fail on its own terms; neither is this function's to
        # escalate.
        logger.debug("could not rotate %s", path, exc_info=True)
        return False
    return True


def generations(path: Path) -> list[Path]:
    """Every readable generation of ``path``, oldest first.

    The order is the contract: a caller concatenating these gets entries in the order they were
    written, which is what the diary's FIFO guarantee (R9.4) means once the file has been rolled.
    """
    return [candidate for candidate in (rotated_path(path), path) if candidate.exists()]
