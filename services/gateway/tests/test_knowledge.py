"""Feature: zoc-agent-chat-rebuild R9 — durable scoped knowledge, citations and reviewed memory."""

from __future__ import annotations

import base64
import json
import os
import shutil
import subprocess
import sys
import threading
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any

import pytest
from fastapi import HTTPException
from fastapi.routing import APIRoute
from shared_schema.knowledge_contracts import (
    KnowledgeImportRequest,
    KnowledgeQueryRequest,
    KnowledgeUpdateRequest,
)
from shared_schema.models import Session
from zocai_gateway.knowledge import KnowledgeConflict, KnowledgeCorruption, KnowledgeStore
from zocai_gateway.routes.knowledge import create_knowledge_router


@pytest.fixture
def knowledge(tmp_path: Path) -> tuple[KnowledgeStore, str]:
    workspace = tmp_path / "workspace"
    workspace.mkdir()
    return KnowledgeStore(tmp_path / "registry"), str(workspace)


def test_import_persists_hashed_cited_text_across_instances(
    knowledge: tuple[KnowledgeStore, str],
) -> None:
    store, root = knowledge
    snapshot = store.import_source(
        root,
        KnowledgeImportRequest(
            expected_revision=0,
            title="Parser guide",
            text="Parser behavior\nRetry failed runs",
            filename="guide.md",
        ),
    )
    assert snapshot.revision == 1
    source = snapshot.sources[0]
    assert source.kind == "markdown" and len(source.content_hash) == 64
    reopened = KnowledgeStore(store.root)
    result = reopened.query(root, KnowledgeQueryRequest(query="failed runs"))
    assert len(result) == 1
    assert result[0].source_id == source.id and result[0].source_revision == 1
    assert result[0].content_hash == source.content_hash
    assert result[0].line_start == 1 and result[0].line_end == 2
    assert result[0].trust == "untrusted"
    assert result[0].excerpt == "Parser behavior\nRetry failed runs"


def test_revision_conflict_is_atomic_and_duplicate_import_is_explicit(
    knowledge: tuple[KnowledgeStore, str],
) -> None:
    store, root = knowledge
    req = KnowledgeImportRequest(expected_revision=0, text="durable parser")
    store.import_source(root, req)
    with pytest.raises(KnowledgeConflict):
        store.import_source(root, KnowledgeImportRequest(expected_revision=0, text="different"))
    with pytest.raises(KnowledgeConflict, match="already imported"):
        store.import_source(
            root, KnowledgeImportRequest(expected_revision=1, text="durable parser")
        )
    assert store.snapshot(root).revision == 1 and len(store.snapshot(root).sources) == 1


def test_notes_need_review_and_edit_revokes_memory_approval(
    knowledge: tuple[KnowledgeStore, str],
) -> None:
    store, root = knowledge
    snapshot = store.import_source(
        root,
        KnowledgeImportRequest(
            expected_revision=0, title="Review note", text="prefer bounded retries"
        ),
        note=True,
    )
    source_id = snapshot.sources[0].id
    assert store.query(root, KnowledgeQueryRequest(query="retries")) == []
    store.update_source(
        root, source_id, KnowledgeUpdateRequest(expected_revision=1, approved_for_memory=True)
    )
    assert len(store.query(root, KnowledgeQueryRequest(query="retries"))) == 1
    snapshot = store.update_source(
        root, source_id, KnowledgeUpdateRequest(expected_revision=2, text="prefer retry deadlines")
    )
    assert not snapshot.sources[0].approved_for_memory
    assert snapshot.sources[0].revision == 2
    assert store.query(root, KnowledgeQueryRequest(query="retry")) == []
    with pytest.raises(ValueError, match="review"):
        store.update_source(
            root,
            source_id,
            KnowledgeUpdateRequest(expected_revision=3, text="edited", approved_for_memory=True),
        )
    assert store.snapshot(root).revision == 3


def test_file_changes_are_stale_until_reindexed_and_scope_is_confined(
    knowledge: tuple[KnowledgeStore, str], tmp_path: Path
) -> None:
    store, root = knowledge
    file = Path(root) / "rules.md"
    file.write_text("old durable source")
    snapshot = store.import_source(
        root, KnowledgeImportRequest(expected_revision=0, path=str(file))
    )
    source_id = snapshot.sources[0].id
    file.write_text("new bounded retry source")
    assert store.snapshot(root).sources[0].status == "stale"
    assert store.query(root, KnowledgeQueryRequest(query="source")) == []
    snapshot = store.reindex_source(root, source_id, 1)
    assert snapshot.sources[0].status == "indexed" and snapshot.sources[0].revision == 2
    assert "new bounded" in store.query(root, KnowledgeQueryRequest(query="retry"))[0].excerpt
    external = tmp_path / "outside.txt"
    external.write_text("private")
    with pytest.raises(ValueError, match="inside"):
        store.import_source(root, KnowledgeImportRequest(expected_revision=2, path=str(external)))
    link = Path(root) / "link.txt"
    link.symlink_to(external)
    with pytest.raises(ValueError, match="inside"):
        store.import_source(root, KnowledgeImportRequest(expected_revision=2, path=str(link)))
    file.unlink()
    assert store.snapshot(root).sources[0].status == "error"


def test_collections_filter_and_delete_preserves_sources(
    knowledge: tuple[KnowledgeStore, str],
) -> None:
    store, root = knowledge
    snapshot = store.collection(root, "Docs", 0)
    collection_id = snapshot.collections[0].id
    snapshot = store.import_source(
        root,
        KnowledgeImportRequest(
            expected_revision=1, text="workspace reference", collection_id=collection_id
        ),
    )
    assert (
        len(
            store.query(root, KnowledgeQueryRequest(query="reference", collection_id=collection_id))
        )
        == 1
    )
    snapshot = store.collection(root, "Updated docs", 2, collection_id)
    assert snapshot.collections[0].title == "Updated docs"
    snapshot = store.delete_collection(root, collection_id, 3)
    assert snapshot.collections == [] and snapshot.sources[0].collection_id is None
    snapshot = store.delete_source(root, snapshot.sources[0].id, 4)
    assert (
        snapshot.sources == [] and store.query(root, KnowledgeQueryRequest(query="reference")) == []
    )


def test_bad_imports_are_specific_and_do_not_create_records(
    knowledge: tuple[KnowledgeStore, str],
) -> None:
    store, root = knowledge
    for request, reason in [
        (KnowledgeImportRequest(expected_revision=0, text=""), "no text"),
        (
            KnowledgeImportRequest(expected_revision=0, text="html", filename="a.html"),
            "Supported sources",
        ),
        (KnowledgeImportRequest(expected_revision=0, text="bad\0binary"), "Binary"),
        (KnowledgeImportRequest(expected_revision=0, text="one", path="two"), "exactly one"),
        (
            KnowledgeImportRequest(
                expected_revision=0,
                filename="a.pdf",
                data_base64=base64.b64encode(b"invalid pdf").decode(),
            ),
            "valid PDF",
        ),
    ]:
        with pytest.raises(ValueError, match=reason):
            store.import_source(root, request)
    assert store.snapshot(root).sources == []


def test_corrupt_registry_is_preserved(knowledge: tuple[KnowledgeStore, str]) -> None:
    store, root = knowledge
    store.import_source(root, KnowledgeImportRequest(expected_revision=0, text="valid source"))
    path = next(store.root.glob("*/sources.json"))
    path.write_text('{"schemaVersion":999}')
    before = path.read_bytes()
    with pytest.raises(KnowledgeCorruption):
        store.import_source(root, KnowledgeImportRequest(expected_revision=1, text="new source"))
    assert path.read_bytes() == before


def test_workspace_registry_never_crosses_roots(
    knowledge: tuple[KnowledgeStore, str], tmp_path: Path
) -> None:
    store, root = knowledge
    other = tmp_path / "other"
    other.mkdir()
    store.import_source(root, KnowledgeImportRequest(expected_revision=0, text="secret source"))
    assert store.snapshot(str(other)).sources == []
    assert store.query(str(other), KnowledgeQueryRequest(query="secret")) == []


def test_parallel_instances_have_one_revision_owner(knowledge: tuple[KnowledgeStore, str]) -> None:
    store, root = knowledge
    barrier = threading.Barrier(2)

    def write(text: str) -> str:
        barrier.wait(timeout=5)
        try:
            KnowledgeStore(store.root).import_source(
                root, KnowledgeImportRequest(expected_revision=0, text=text)
            )
            return "saved"
        except KnowledgeConflict:
            return "conflict"

    with ThreadPoolExecutor(max_workers=2) as pool:
        assert sorted(pool.map(write, ["first source", "second source"])) == ["conflict", "saved"]
    assert len(store.snapshot(root).sources) == 1


def test_changed_file_read_never_commits_wrong_receipt(
    knowledge: tuple[KnowledgeStore, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    store, root = knowledge
    file = Path(root) / "rules.txt"
    file.write_text("initial text")
    real_fstat = os.fstat
    count = 0

    def changed(descriptor: int) -> os.stat_result:
        nonlocal count
        count += 1
        if count == 2:
            file.write_text("changed during read")
        return real_fstat(descriptor)

    monkeypatch.setattr(os, "fstat", changed)
    with pytest.raises(KnowledgeConflict, match="changed while reading"):
        store.import_source(root, KnowledgeImportRequest(expected_revision=0, path=str(file)))
    assert store.snapshot(root).revision == 0


def test_reindex_enforces_workspace_limit_without_modifying_source(
    knowledge: tuple[KnowledgeStore, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    store, root = knowledge
    file = Path(root) / "rules.txt"
    file.write_text("first source")
    snapshot = store.import_source(
        root, KnowledgeImportRequest(expected_revision=0, path=str(file))
    )
    store.import_source(root, KnowledgeImportRequest(expected_revision=1, text="second source"))
    file.write_text("larger replacement source")
    monkeypatch.setattr("zocai_gateway.knowledge.MAX_BYTES", 30)
    with pytest.raises(ValueError, match="workspace knowledge text limit"):
        store.reindex_source(root, snapshot.sources[0].id, 2)
    assert store.snapshot(root).revision == 2
    assert store.document(root, snapshot.sources[0].id).text == "first source"


def test_deleted_search_filters_are_explicit(knowledge: tuple[KnowledgeStore, str]) -> None:
    store, root = knowledge
    with pytest.raises(KeyError, match="source no longer exists"):
        store.query(root, KnowledgeQueryRequest(query="source", source_ids=["missing"]))
    with pytest.raises(KeyError, match="collection no longer exists"):
        store.query(root, KnowledgeQueryRequest(query="source", collection_id="missing"))


def text_pdf(text: str) -> bytes:
    content = f"BT /F1 12 Tf 50 700 Td ({text}) Tj ET".encode()
    objects = [
        b"<< /Type /Catalog /Pages 2 0 R >>",
        b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
        b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
        b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
        f"<< /Length {len(content)} >>\nstream\n".encode() + content + b"\nendstream",
    ]
    data = b"%PDF-1.4\n"
    offsets = [0]
    for number, obj in enumerate(objects, 1):
        offsets.append(len(data))
        data += f"{number} 0 obj\n".encode() + obj + b"\nendobj\n"
    start = len(data)
    data += f"xref\n0 {len(offsets)}\n0000000000 65535 f \n".encode()
    data += b"".join(f"{offset:010d} 00000 n \n".encode() for offset in offsets[1:])
    return (
        data
        + f"trailer\n<< /Size {len(offsets)} /Root 1 0 R >>\nstartxref\n{start}\n%%EOF".encode()
    )


@pytest.mark.skipif(shutil.which("pdftotext") is None, reason="Poppler is optional")
def test_poppler_extracts_real_pdf_and_reports_timeout(
    knowledge: tuple[KnowledgeStore, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    store, root = knowledge
    monkeypatch.setitem(sys.modules, "pypdf", None)
    req = KnowledgeImportRequest(
        expected_revision=0,
        filename="guide.pdf",
        data_base64=base64.b64encode(text_pdf("Bounded retries preserve state")).decode(),
    )
    snapshot = store.import_source(root, req)
    assert snapshot.sources[0].kind == "pdf"
    citation = store.query(root, KnowledgeQueryRequest(query="retries"))[0]
    assert citation.page == 1
    assert "Bounded retries" in citation.excerpt

    real_popen = subprocess.Popen

    def timeout(*args: Any, **kwargs: Any) -> Any:
        return real_popen(
            [sys.executable, "-c", "import time; time.sleep(2)"], stdout=subprocess.PIPE
        )

    monkeypatch.setattr(subprocess, "Popen", timeout)
    monkeypatch.setattr("zocai_gateway.knowledge.PDF_TIMEOUT", 0.01)
    with pytest.raises(ValueError, match="timed out"):
        store.import_source(root, req.model_copy(update={"expected_revision": 1}))
    assert store.snapshot(root).revision == 1


@pytest.mark.skipif(shutil.which("pdftotext") is None, reason="Poppler is optional")
def test_pdf_extraction_caps_output_and_clears_environment(
    knowledge: tuple[KnowledgeStore, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    store, root = knowledge
    monkeypatch.setenv("PRIVATE_PROVIDER_KEY", "secret")
    real_popen = subprocess.Popen
    observed: dict[str, str] = {}

    def expanded(*args: Any, **kwargs: Any) -> Any:
        observed.update(kwargs["env"])
        return real_popen(
            [sys.executable, "-c", "print('x' * 1000)"], stdout=subprocess.PIPE, env=kwargs["env"]
        )

    monkeypatch.setattr(subprocess, "Popen", expanded)
    monkeypatch.setattr("zocai_gateway.knowledge.MAX_TEXT", 10)
    with pytest.raises(ValueError, match="Extracted PDF text exceeds"):
        store.import_source(
            root,
            KnowledgeImportRequest(
                expected_revision=0,
                filename="a.pdf",
                data_base64=base64.b64encode(text_pdf("safe")).decode(),
            ),
        )
    assert "PRIVATE_PROVIDER_KEY" not in observed
    assert observed["PATH"] == os.defpath
    assert store.snapshot(root).revision == 0


def test_registry_refuses_duplicate_identities_and_oversized_storage(
    knowledge: tuple[KnowledgeStore, str], monkeypatch: pytest.MonkeyPatch
) -> None:
    store, root = knowledge
    store.import_source(root, KnowledgeImportRequest(expected_revision=0, text="valid source"))
    path = next(store.root.glob("*/sources.json"))
    original = path.read_bytes()
    state = json.loads(original)
    state["sources"].append(state["sources"][0])
    path.write_text(json.dumps(state))
    with pytest.raises(KnowledgeCorruption):
        store.snapshot(root)
    path.write_bytes(original)
    monkeypatch.setattr("zocai_gateway.knowledge.MAX_REGISTRY_BYTES", 2)
    with pytest.raises(KnowledgeCorruption):
        store.snapshot(root)
    assert path.read_bytes() == original


@pytest.mark.asyncio
async def test_routes_resolve_scope_and_translate_failures_without_sockets(
    knowledge: tuple[KnowledgeStore, str], tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    # This sandbox cannot wake asyncio's thread executor through its internal socket.
    # Store concurrency and real subprocess I/O are tested separately above.
    async def inline(function: Any, *args: Any) -> Any:
        return function(*args)

    monkeypatch.setattr("zocai_gateway.routes.knowledge.asyncio.to_thread", inline)
    store, root = knowledge
    session = Session(title="Knowledge", workspace_root=root)
    router = create_knowledge_router(
        store, lambda identifier: session if identifier == "s1" else None
    )
    endpoints = {
        route.name: route.endpoint for route in router.routes if isinstance(route, APIRoute)
    }
    assert all(route.dependencies for route in router.routes if isinstance(route, APIRoute))
    with pytest.raises(HTTPException) as unknown:
        await endpoints["list_sources"]("missing")
    assert unknown.value.status_code == 404
    with pytest.raises(HTTPException) as mismatch:
        await endpoints["query_sources"](
            "s1", KnowledgeQueryRequest(query="secret", expected_workspace_root=str(tmp_path))
        )
    assert mismatch.value.status_code == 409
    assert mismatch.value.detail["code"] == "knowledge_scope_mismatch"
    snapshot = await endpoints["import_source"](
        "s1", KnowledgeImportRequest(expected_revision=0, text="safe source")
    )
    assert snapshot.workspace_root == root
    with pytest.raises(HTTPException) as stale:
        await endpoints["import_source"](
            "s1", KnowledgeImportRequest(expected_revision=0, text="another source")
        )
    assert stale.value.status_code == 409
    with pytest.raises(HTTPException) as invalid:
        await endpoints["import_source"]("s1", KnowledgeImportRequest(expected_revision=1, text=""))
    assert invalid.value.status_code == 422
