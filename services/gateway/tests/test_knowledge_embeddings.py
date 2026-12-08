"""Socket-free contracts for optional local knowledge reranking."""

from __future__ import annotations

import threading
from collections.abc import Sequence
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Literal
from unittest.mock import Mock

import pytest
from shared_schema.knowledge_contracts import (
    KnowledgeImportRequest,
    KnowledgeQueryRequest,
    KnowledgeUpdateRequest,
)
from shared_schema.models import EmbedderInfo
from zocai_gateway import knowledge, knowledge_embeddings
from zocai_gateway.knowledge import KnowledgeStore


class LocalEmbedder:
    info = EmbedderInfo(kind="fastembed", model="stub", dim=2)

    def __init__(self) -> None:
        self.documents = []

    def embed_query(self, _query: str) -> Sequence[float]:
        return [1.0, 0.0]

    def embed_documents(self, documents: Sequence[str]) -> Sequence[Sequence[float]]:
        self.documents = list(documents)
        return [[50.0, 0.0] if "relevant" in document else [0.0, 1.0] for document in documents]


@pytest.fixture
def registry(tmp_path: Path) -> tuple[Path, str]:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    return tmp_path / "registry", str(workspace)


def seed(store: KnowledgeStore, workspace: str) -> None:
    store.import_source(
        workspace, KnowledgeImportRequest(expected_revision=0, text="retry retry retry retry")
    )
    store.import_source(
        workspace, KnowledgeImportRequest(expected_revision=1, text="retry relevant detail")
    )


def test_disabled_store_never_constructs_the_optional_model(
    registry: tuple[Path, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    path, workspace = registry
    monkeypatch.delenv("ZOC_STUDIO_KNOWLEDGE_EMBEDDINGS", raising=False)
    factory = Mock(side_effect=AssertionError)
    monkeypatch.setattr(knowledge, "FastEmbedEmbedder", factory)
    store = KnowledgeStore(path)
    seed(store, workspace)
    result = store.query(workspace, KnowledgeQueryRequest(query="retry"))
    assert result[0].excerpt == "retry retry retry retry"
    assert all(row.search_mode == "lexical" for row in result)
    assert store.snapshot(workspace).embeddings_state == "disabled"
    factory.assert_not_called()


def test_opt_in_probes_only_when_search_matches_and_reranks_real_citations(
    registry: tuple[Path, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    path, workspace = registry
    embedding = LocalEmbedder()
    factory = Mock(return_value=embedding)
    monkeypatch.setenv("ZOC_STUDIO_KNOWLEDGE_EMBEDDINGS", "1")
    monkeypatch.setattr(knowledge, "FastEmbedEmbedder", factory)
    store = KnowledgeStore(path)
    seed(store, workspace)
    snapshot = store.snapshot(workspace)
    assert snapshot.embeddings_state == "pending"
    assert snapshot.search_mode == "lexical" and not snapshot.embeddings_available
    assert store.query(workspace, KnowledgeQueryRequest(query="unmatched")) == []
    factory.assert_not_called()

    req = KnowledgeQueryRequest(query="retry")
    result = store.query(workspace, req)
    assert [row.excerpt for row in result] == ["retry relevant detail", "retry retry retry retry"]
    assert result[0].score > result[1].score
    source = next(row for row in snapshot.sources if row.id == result[0].source_id)
    assert result[0].content_hash == source.content_hash
    assert (result[0].line_start, result[0].line_end, result[0].trust) == (1, 1, "untrusted")
    assert all(row.search_mode == "hybrid" for row in result)
    snapshot = store.snapshot(workspace)
    assert snapshot.embeddings_state == "ready"
    assert snapshot.search_mode == "hybrid" and snapshot.embeddings_available
    assert store.query(workspace, req) == result
    factory.assert_called_once_with()


@pytest.mark.parametrize("failure", ["load", "dimension", "zero", "nonfinite", "batch", "query"])
def test_invalid_or_failed_inference_falls_back_without_starting_a_new_model_each_time(
    registry: tuple[Path, str],
    failure: Literal["load", "dimension", "zero", "nonfinite", "batch", "query"],
) -> None:
    path, workspace = registry

    class BrokenEmbedder(LocalEmbedder):
        def embed_query(self, _query: str) -> Sequence[float]:
            if failure == "query":
                raise RuntimeError("private engine detail")
            return {"dimension": [1.0], "zero": [0.0, 0.0], "nonfinite": [float("inf"), 0.0]}.get(
                failure, [1.0, 0.0]
            )

        def embed_documents(self, documents: Sequence[str]) -> Sequence[Sequence[float]]:
            return [] if failure == "batch" else super().embed_documents(documents)

    factory = Mock(
        return_value=BrokenEmbedder(), side_effect=ImportError if failure == "load" else None
    )
    store = KnowledgeStore(path, embedding_factory=factory)
    seed(store, workspace)
    req = KnowledgeQueryRequest(query="retry")
    expected = store.query(workspace, req)
    assert [row.excerpt for row in expected] == ["retry retry retry retry", "retry relevant detail"]
    assert all(row.search_mode == "lexical" for row in expected)
    status = store.snapshot(workspace)
    assert status.embeddings_state == "unavailable" and not status.embeddings_available
    assert "private engine detail" not in status.embeddings_reason
    assert store.query(workspace, req) == expected
    factory.assert_called_once_with()


def test_collection_approval_and_file_filters_also_bound_the_semantic_shortlist(
    registry: tuple[Path, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    path, workspace = registry
    embedding = LocalEmbedder()
    store = KnowledgeStore(path, embedding_factory=lambda: embedding)
    collection = store.collection(workspace, "Allowed", 0).collections[0].id
    stale_file = Path(workspace) / "stale.txt"
    stale_file.write_text("retry stale file")
    for revision, args in enumerate(
        [
            {"path": str(stale_file), "collection_id": collection},
            {"text": "retry unapproved memory", "collection_id": collection},
            {"text": "retry outside collection"},
            {"text": "retry allowed one", "collection_id": collection},
            {"text": "retry retry retry allowed two", "collection_id": collection},
            {"text": "retry retry allowed three", "collection_id": collection},
        ],
        1,
    ):
        store.import_source(
            workspace,
            KnowledgeImportRequest(expected_revision=revision, **args),
            note=revision == 2,
        )
    stale_file.write_text("retry changed")
    monkeypatch.setattr(knowledge, "MAX_CANDIDATES", 2)
    result = store.query(
        workspace, KnowledgeQueryRequest(query="retry", collection_id=collection, limit=1)
    )
    assert len(result) == 1
    assert embedding.documents == ["retry retry retry allowed two", "retry retry allowed three"]


@pytest.mark.parametrize("change", ["delete", "stale_file", "revoke"])
def test_concurrent_queries_fall_back_and_effects_during_inference_revalidate_sources(
    registry: tuple[Path, str], change: str
) -> None:
    path, workspace = registry
    entered, release = threading.Event(), threading.Event()

    class BlockingEmbedder(LocalEmbedder):
        def embed_documents(self, documents: Sequence[str]) -> Sequence[Sequence[float]]:
            entered.set()
            assert release.wait(3)
            return super().embed_documents(documents)

    store = KnowledgeStore(path, embedding_factory=BlockingEmbedder)
    managed = Path(workspace) / "managed.txt"
    managed.write_text("retry relevant tracked file")
    args = {"path": str(managed)} if change == "stale_file" else {"text": "retry relevant note"}
    original = store.import_source(
        workspace,
        KnowledgeImportRequest(expected_revision=0, **args),
        note=change == "revoke",
    ).sources[0]
    revision = 1
    if change == "revoke":
        revision = store.update_source(
            workspace,
            original.id,
            KnowledgeUpdateRequest(expected_revision=revision, approved_for_memory=True),
        ).revision
    revision = store.import_source(
        workspace, KnowledgeImportRequest(expected_revision=revision, text="retry still available")
    ).revision
    req = KnowledgeQueryRequest(query="retry")
    with ThreadPoolExecutor(max_workers=2) as pool:
        result = pool.submit(store.query, workspace, req)
        try:
            assert entered.wait(2)
            assert store.snapshot(workspace).embeddings_state == "running"
            fallback = pool.submit(store.query, workspace, req).result(timeout=2)
            assert {row.search_mode for row in fallback} == {"lexical"}
            assert any(row.source_id == original.id for row in fallback)
            independent = KnowledgeStore(path, embedding_factory=LocalEmbedder)
            if change == "delete":
                independent.delete_source(workspace, original.id, revision)
            elif change == "stale_file":
                managed.write_text("retry changed source")
            else:
                independent.update_source(
                    workspace,
                    original.id,
                    KnowledgeUpdateRequest(expected_revision=revision, approved_for_memory=False),
                )
        finally:
            release.set()
        after = result.result(timeout=2)
    assert [(row.excerpt, row.search_mode) for row in after] == [
        ("retry still available", "lexical")
    ]


def test_slow_inference_falls_back_without_admitting_another_worker(
    registry: tuple[Path, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    path, workspace = registry
    entered, release, finished = threading.Event(), threading.Event(), threading.Event()

    class SlowEmbedder(LocalEmbedder):
        def embed_documents(self, documents: Sequence[str]) -> Sequence[Sequence[float]]:
            entered.set()
            try:
                assert release.wait(3)
                return super().embed_documents(documents)
            finally:
                finished.set()

    monkeypatch.setattr(knowledge_embeddings, "RERANK_TIMEOUT_SECONDS", 0.05)
    factory = Mock(side_effect=SlowEmbedder)
    store = KnowledgeStore(path, embedding_factory=factory)
    seed(store, workspace)
    req = KnowledgeQueryRequest(query="retry")
    try:
        first = store.query(workspace, req)
        assert entered.wait(2) and store.snapshot(workspace).embeddings_state == "running"
        assert all(row.search_mode == "lexical" for row in first)
        assert store.query(workspace, req) == first
        factory.assert_called_once_with()
    finally:
        release.set()
        assert finished.wait(2)
