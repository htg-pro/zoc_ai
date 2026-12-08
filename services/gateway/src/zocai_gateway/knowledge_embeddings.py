"""Optional CPU reranking of bounded local knowledge passages."""

from __future__ import annotations

import math
import threading
from collections.abc import Callable, Sequence
from typing import Literal

from shared_schema.knowledge_contracts import KnowledgeCitation

from zocai_gateway.context.rag_matcher import cosine_sim
from zocai_gateway.workspace_index import WorkspaceEmbedder

MAX_CANDIDATES = 32
RERANK_TIMEOUT_SECONDS = 10.0

_State = Literal["pending", "running", "ready", "unavailable"]

_REASONS: dict[_State, str] = {
    "pending": "Local semantic ranking will check its cached model on the first matching search.",
    "running": "Local semantic ranking is busy. Concurrent searches use keyword ranking.",
    "ready": "Verified local embeddings can rerank matching passages on this device.",
    "unavailable": (
        "Local semantic ranking failed. Keyword search is available. "
        "Check the optional FastEmbed runtime and cached weights, then restart the gateway."
    ),
}


def _unit_vector(vector: Sequence[float], dimension: int) -> tuple[float, ...]:
    if len(vector) != dimension:
        raise ValueError("The local embedding dimension changed.")
    values = tuple(float(value) for value in vector)
    norm = math.hypot(*values)
    if not math.isfinite(norm) or norm == 0.0:
        raise ValueError("The local embedding has an invalid norm.")
    return tuple(value / norm for value in values)


class KnowledgeReranker:
    """Allow one bounded batch and return lexical results when the CPU worker is busy."""

    def __init__(self, factory: Callable[[], WorkspaceEmbedder]) -> None:
        self._factory = factory
        self._embedder: WorkspaceEmbedder | None = None
        self._worker = threading.Lock()
        self._state: _State = "pending"

    @property
    def status(self) -> tuple[_State, str]:
        state = self._state
        return state, _REASONS[state]

    def rank(self, query: str, candidates: Sequence[KnowledgeCitation]) -> list[float] | None:
        if not candidates or len(candidates) > MAX_CANDIDATES or not self._worker.acquire(False):
            return None
        if self._state == "unavailable":
            self._worker.release()
            return None
        self._state = "running"
        settled = threading.Event()
        scores: list[float] | None = None

        def run() -> None:
            nonlocal scores
            try:
                embedder = self._embedder or self._factory()
                info = embedder.info
                if info.is_fallback or not 1 <= info.dim <= 4096:
                    raise ValueError("A real local embedding model is required.")
                query_vector = _unit_vector(embedder.embed_query(query), info.dim)
                raw = embedder.embed_documents([row.excerpt for row in candidates])
                if len(raw) != len(candidates):
                    raise ValueError("The local embedder returned the wrong batch size.")
                vectors = [_unit_vector(vector, info.dim) for vector in raw]
                similarities = cosine_sim(query_vector, vectors)
                lexical_max = max(citation.score for citation in candidates)
                scores = [
                    0.4 * citation.score / lexical_max + 0.6 * max(0.0, similarity)
                    for citation, similarity in zip(candidates, similarities, strict=True)
                ]
                self._embedder = embedder
                self._state = "ready"
            except Exception:
                self._embedder = None
                self._state = "unavailable"
            finally:
                self._worker.release()
                settled.set()

        try:
            threading.Thread(target=run, daemon=True, name="knowledge-rerank").start()
        except RuntimeError:
            self._state = "unavailable"
            self._worker.release()
            return None
        return scores if settled.wait(RERANK_TIMEOUT_SECONDS) else None
