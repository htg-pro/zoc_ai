"""Local knowledge invariants tested with filesystem and synthetic extraction fixtures."""

from __future__ import annotations

import base64
import errno
import hashlib
import io
import json
import os
import shutil
from pathlib import Path
from typing import Any

import pytest
from shared_schema.knowledge_contracts import (
    KnowledgeImportRequest,
    KnowledgeQueryRequest,
    KnowledgeUpdateRequest,
)
from zocai_gateway import knowledge as module
from zocai_gateway.knowledge import KnowledgeCorruption, KnowledgeStore


@pytest.fixture
def store(tmp_path: Path) -> KnowledgeStore:
    return KnowledgeStore(tmp_path / "knowledge")


@pytest.mark.parametrize("filename", ["rows.csv", "rows.tsv", "code.ts", "notes.txt"])
def test_lexical_search_finds_terms_after_long_rows_and_cites_actual_lines(
    store: KnowledgeStore, tmp_path: Path, filename: str
) -> None:
    text = "preface\n" + "ordinary," * 900 + "late_marker\nlast line"
    saved = store.import_source(
        str(tmp_path),
        KnowledgeImportRequest(expected_revision=0, text=text, filename=filename),
    )
    matches = store.query(str(tmp_path), KnowledgeQueryRequest(query="late_marker"))
    assert len(matches) == 1
    citation = matches[0]
    assert "late_marker" in citation.excerpt
    assert len(citation.excerpt) <= 4000
    assert citation.line_start == 2
    assert citation.line_end == citation.line_start + citation.excerpt.count("\n")
    cited = "\n".join(text.splitlines()[citation.line_start - 1 : citation.line_end])
    assert citation.excerpt in cited
    assert citation.content_hash == saved.sources[0].content_hash


def test_truncated_chunk_does_not_claim_unreturned_tail_lines(
    store: KnowledgeStore, tmp_path: Path
) -> None:
    lines = ["needle " + "x" * 1499] + [f"line {i} " + "x" * 1499 for i in range(2, 26)]
    store.import_source(
        str(tmp_path), KnowledgeImportRequest(expected_revision=0, text="\n".join(lines))
    )
    citation = store.query(str(tmp_path), KnowledgeQueryRequest(query="needle"))[0]
    assert citation.line_end == citation.line_start + citation.excerpt.count("\n")
    assert citation.line_end < 25


def test_pdf_citations_preserve_blank_page_numbers_and_stay_inside_each_page(
    store: KnowledgeStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    text = "policy on page one\n\f\fintro\npolicy on page three\nexample\n\f"
    monkeypatch.setattr(module, "pdf_support", lambda: (True, None))
    monkeypatch.setattr(module, "_extract_pdf", lambda _raw: text)
    saved = store.import_source(
        str(tmp_path),
        KnowledgeImportRequest(
            expected_revision=0,
            filename="manual.pdf",
            data_base64=base64.b64encode(b"%PDF-synthetic").decode(),
        ),
    )
    digest = hashlib.sha256(text.encode()).hexdigest()
    assert saved.sources[0].content_hash == digest
    reopened = KnowledgeStore(store.root)
    matches = reopened.query(str(tmp_path), KnowledgeQueryRequest(query="policy"))
    assert [(hit.page, hit.line_start, hit.line_end, hit.excerpt) for hit in matches] == [
        (1, 1, 1, "policy on page one"),
        (3, 1, 3, "intro\npolicy on page three\nexample"),
    ]
    assert all(hit.content_hash == digest and hit.trust == "untrusted" for hit in matches)


def test_unpaged_pdf_stays_searchable_without_inventing_a_page(
    store: KnowledgeStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    monkeypatch.setattr(module, "pdf_support", lambda: (True, None))
    monkeypatch.setattr(module, "_extract_pdf", lambda _raw: "rules\nretry old requests")
    store.import_source(
        str(tmp_path),
        KnowledgeImportRequest(
            expected_revision=0,
            filename="legacy.pdf",
            data_base64=base64.b64encode(b"%PDF-synthetic").decode(),
        ),
    )
    match = store.query(str(tmp_path), KnowledgeQueryRequest(query="retry"))[0]
    assert (match.page, match.line_start, match.line_end) == (None, 1, 2)


def test_unicode_casefold_search_keeps_original_excerpt_and_hash(
    store: KnowledgeStore, tmp_path: Path
) -> None:
    text = "Straße rules\r\n東京 handles cafés\r\n"
    store.import_source(str(tmp_path), KnowledgeImportRequest(expected_revision=0, text=text))
    citation = store.query(str(tmp_path), KnowledgeQueryRequest(query="STRASSE cafés"))[0]
    assert "Straße" in citation.excerpt and "cafés" in citation.excerpt
    assert citation.content_hash == hashlib.sha256(text.replace("\r\n", "\n").encode()).hexdigest()


@pytest.mark.parametrize("damage", ["missing", "empty", "size", "nan", "string", "extra"])
def test_corrupt_file_tracking_never_turns_file_snapshot_into_current_editable_text(
    store: KnowledgeStore, tmp_path: Path, damage: str
) -> None:
    file = tmp_path / "rules.txt"
    file.write_text("original source")
    saved = store.import_source(
        str(tmp_path), KnowledgeImportRequest(expected_revision=0, path=str(file))
    )
    source_id = saved.sources[0].id
    path = next(store.root.glob("*/sources.json"))
    state = json.loads(path.read_bytes())
    if damage == "missing":
        state["files"].pop(source_id)
    elif damage == "empty":
        state["files"][source_id] = []
    elif damage == "size":
        state["files"][source_id][1] = -1
    elif damage == "nan":
        state["files"][source_id][0] = float("nan")
    elif damage == "string":
        state["files"][source_id] = "not a signature"
    else:
        state["files"][source_id].append(1)
    path.write_text(json.dumps(state))
    damaged = path.read_bytes()
    file.unlink()
    with pytest.raises(KnowledgeCorruption):
        store.query(str(tmp_path), KnowledgeQueryRequest(query="original"))
    with pytest.raises(KnowledgeCorruption):
        store.update_source(
            str(tmp_path), source_id, KnowledgeUpdateRequest(expected_revision=1, text="edited")
        )
    assert path.read_bytes() == damaged


def test_changed_and_deleted_files_remain_unavailable_after_reopening(
    store: KnowledgeStore, tmp_path: Path
) -> None:
    file = tmp_path / "rules.txt"
    file.write_text("old policy")
    saved = store.import_source(
        str(tmp_path), KnowledgeImportRequest(expected_revision=0, path=str(file))
    )
    file.write_text("new policy")
    reopened = KnowledgeStore(store.root)
    assert reopened.query(str(tmp_path), KnowledgeQueryRequest(query="old")) == []
    assert reopened.document(str(tmp_path), saved.sources[0].id).source.status == "stale"
    file.unlink()
    assert reopened.query(str(tmp_path), KnowledgeQueryRequest(query="policy")) == []
    assert reopened.document(str(tmp_path), saved.sources[0].id).source.status == "error"


def test_replacement_file_open_is_nonblocking_and_rejects_special_file(
    store: KnowledgeStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    file = tmp_path / "rules.txt"
    file.write_text("source")
    original_open = os.open
    observed: list[int] = []

    def replaced(path: Any, flags: int, *args: Any, **kwargs: Any) -> int:
        if Path(path) == file:
            observed.append(flags)
            assert flags & os.O_NONBLOCK
            file.unlink()
            os.mkfifo(file)
        return original_open(path, flags, *args, **kwargs)

    monkeypatch.setattr(os, "open", replaced)
    with pytest.raises(ValueError, match="regular file"):
        store.import_source(
            str(tmp_path), KnowledgeImportRequest(expected_revision=0, path=str(file))
        )
    assert observed
    assert store.snapshot(str(tmp_path)).revision == 0


@pytest.mark.parametrize(
    "failure", ["unavailable", "empty", "invalid_utf8", "binary", "damaged", "timeout"]
)
def test_synthetic_pdf_import_failures_preserve_prior_registry_and_approval(
    store: KnowledgeStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    saved = store.import_source(
        str(tmp_path),
        KnowledgeImportRequest(expected_revision=0, text="approved policy"),
        note=True,
    )
    source_id = saved.sources[0].id
    store.update_source(
        str(tmp_path),
        source_id,
        KnowledgeUpdateRequest(expected_revision=1, approved_for_memory=True),
    )
    path = next(store.root.glob("*/sources.json"))
    before = path.read_bytes()
    monkeypatch.setattr(
        module, "pdf_support", lambda: (failure != "unavailable", "PDF unavailable")
    )

    def extract(_raw: bytes) -> str:
        if failure == "empty":
            return " \n\f"
        if failure == "invalid_utf8":
            return b"\xff".decode()
        if failure == "binary":
            return "page\0text"
        raise ValueError("PDF extraction " + failure)

    monkeypatch.setattr(module, "_extract_pdf", extract)
    with pytest.raises(ValueError):
        store.import_source(
            str(tmp_path),
            KnowledgeImportRequest(
                expected_revision=2,
                filename="source.pdf",
                data_base64=base64.b64encode(b"%PDF-synthetic").decode(),
            ),
        )
    assert path.read_bytes() == before
    assert store.snapshot(str(tmp_path)).sources[0].approved_for_memory


def test_approved_memory_edits_need_fresh_review_and_deleted_memory_is_not_retrieved(
    store: KnowledgeStore, tmp_path: Path
) -> None:
    saved = store.import_source(
        str(tmp_path),
        KnowledgeImportRequest(expected_revision=0, text="old retry policy"),
        note=True,
    )
    source_id = saved.sources[0].id
    store.update_source(
        str(tmp_path),
        source_id,
        KnowledgeUpdateRequest(expected_revision=1, approved_for_memory=True),
    )
    old = store.query(str(tmp_path), KnowledgeQueryRequest(query="policy"))[0]
    store.update_source(
        str(tmp_path),
        source_id,
        KnowledgeUpdateRequest(expected_revision=2, text="new retry policy"),
    )
    assert store.query(str(tmp_path), KnowledgeQueryRequest(query="policy")) == []
    store.update_source(
        str(tmp_path),
        source_id,
        KnowledgeUpdateRequest(expected_revision=3, approved_for_memory=True),
    )
    new = store.query(str(tmp_path), KnowledgeQueryRequest(query="policy"))[0]
    assert new.source_revision > old.source_revision and new.content_hash != old.content_hash
    store.delete_source(str(tmp_path), source_id, 4)
    assert (
        KnowledgeStore(store.root).query(str(tmp_path), KnowledgeQueryRequest(query="policy")) == []
    )


def test_interrupted_registry_backup_copy_preserves_both_prior_files(
    store: KnowledgeStore, tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    store.import_source(str(tmp_path), KnowledgeImportRequest(expected_revision=0, text="first"))
    store.import_source(str(tmp_path), KnowledgeImportRequest(expected_revision=1, text="second"))
    path = next(store.root.glob("*/sources.json"))
    backup = path.with_suffix(".json.bak")
    before = path.read_bytes(), backup.read_bytes()

    def fail_copy(source: Any, target: Any) -> None:
        Path(target).write_bytes(Path(source).read_bytes()[:16])
        raise OSError(errno.ENOSPC, "fixture disk full")

    monkeypatch.setattr(shutil, "copyfile", fail_copy)
    with pytest.raises(OSError):
        store.import_source(
            str(tmp_path), KnowledgeImportRequest(expected_revision=2, text="third")
        )
    assert (path.read_bytes(), backup.read_bytes()) == before
    assert not list(path.parent.glob(".sources-*"))


def test_missing_registry_with_backup_never_discards_approved_memory(
    store: KnowledgeStore, tmp_path: Path
) -> None:
    saved = store.import_source(
        str(tmp_path), KnowledgeImportRequest(expected_revision=0, text="retry policy"), note=True
    )
    store.update_source(
        str(tmp_path),
        saved.sources[0].id,
        KnowledgeUpdateRequest(expected_revision=1, approved_for_memory=True),
    )
    path = next(store.root.glob("*/sources.json"))
    backup = path.with_suffix(".json.bak")
    before = backup.read_bytes()
    path.unlink()
    with pytest.raises(KnowledgeCorruption):
        store.snapshot(str(tmp_path))
    with pytest.raises(KnowledgeCorruption):
        store.import_source(str(tmp_path), KnowledgeImportRequest(expected_revision=0, text="new"))
    assert backup.read_bytes() == before and not path.exists()


@pytest.mark.parametrize("failure", ["invalid_utf8", "failed", "oversize", "timeout"])
def test_pdf_extractor_failure_cleans_private_staging_without_starting_processes(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, failure: str
) -> None:
    class Process:
        def __init__(self) -> None:
            output = b"\xff" if failure == "invalid_utf8" else b"x" * 64
            self.stdout = io.BytesIO(output)
            self.returncode: int | None = None
            self.killed = False
            self.waited = False

        def poll(self) -> int | None:
            return self.returncode

        def wait(self, timeout: float) -> int:
            assert timeout > 0
            self.waited = True
            if self.returncode is None:
                self.returncode = 2 if failure == "failed" else 0
            return self.returncode

        def kill(self) -> None:
            self.killed = True
            self.returncode = -9

    process = Process()
    arguments: list[Any] = []

    def create(args: Any, **kwargs: Any) -> Process:
        assert kwargs["env"] == {"PATH": os.defpath}
        arguments.extend(args)
        assert Path(args[2]).read_bytes() == b"%PDF-synthetic"
        return process

    monkeypatch.delenv("SYSTEMROOT", raising=False)
    monkeypatch.setenv("PRIVATE_PROVIDER_KEY", "synthetic-secret")
    monkeypatch.setattr(module.shutil, "which", lambda *_args, **_kwargs: "/synthetic/pdftotext")
    monkeypatch.setattr(module.subprocess, "Popen", create)
    if failure == "oversize":
        monkeypatch.setattr(module, "MAX_TEXT", 8)
    if failure == "timeout":
        monkeypatch.setattr(module, "PDF_TIMEOUT", -1)
    message = {
        "invalid_utf8": "invalid UTF-8",
        "failed": "Encrypted or damaged",
        "oversize": "exceeds",
        "timeout": "timed out",
    }[failure]
    with pytest.raises(ValueError, match=message):
        module._extract_pdf(b"%PDF-synthetic")
    assert process.stdout.closed and process.waited
    assert not Path(arguments[2]).parent.exists()
    assert process.killed is (failure in {"oversize", "timeout"})


@pytest.mark.parametrize("approved", ["true", 1, None])
def test_malformed_memory_approval_cannot_admit_unreviewed_note(
    store: KnowledgeStore, tmp_path: Path, approved: Any
) -> None:
    store.import_source(
        str(tmp_path), KnowledgeImportRequest(expected_revision=0, text="retry policy"), note=True
    )
    path = next(store.root.glob("*/sources.json"))
    state = json.loads(path.read_bytes())
    state["sources"][0]["approvedForMemory"] = approved
    path.write_text(json.dumps(state))
    before = path.read_bytes()
    with pytest.raises(KnowledgeCorruption):
        store.query(str(tmp_path), KnowledgeQueryRequest(query="policy"))
    assert path.read_bytes() == before
