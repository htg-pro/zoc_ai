"""Admitted knowledge routes bound to a durable session's workspace."""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from pathlib import Path
from typing import Any

from fastapi import APIRouter, Depends, HTTPException
from shared_schema.knowledge_contracts import (
    KnowledgeCitation,
    KnowledgeCollectionRequest,
    KnowledgeDocument,
    KnowledgeImportRequest,
    KnowledgeNoteRequest,
    KnowledgeQueryRequest,
    KnowledgeRevisionRequest,
    KnowledgeSnapshot,
    KnowledgeUpdateRequest,
)
from shared_schema.models import Session

from zocai_gateway.auth import require_admission
from zocai_gateway.knowledge import KnowledgeConflict, KnowledgeCorruption, KnowledgeStore


def create_knowledge_router(
    store: KnowledgeStore, resolve_session: Callable[[str], Session | None]
) -> APIRouter:
    router = APIRouter(
        prefix="/v1/sessions/{session_id}/knowledge", dependencies=[Depends(require_admission)]
    )

    def workspace(session_id: str) -> str:
        session = resolve_session(session_id)
        if session is None:
            raise HTTPException(
                404, detail={"code": "unknown_session", "message": "This session no longer exists."}
            )
        return session.workspace_root

    async def call(function: Callable[..., Any], *args: Any) -> Any:
        try:
            return await asyncio.to_thread(function, *args)
        except KnowledgeConflict as exc:
            raise HTTPException(
                409, detail={"code": "knowledge_revision_conflict", "message": str(exc)}
            ) from exc
        except KeyError as exc:
            raise HTTPException(
                404, detail={"code": "knowledge_not_found", "message": str(exc.args[0])}
            ) from exc
        except ValueError as exc:
            raise HTTPException(
                422, detail={"code": "knowledge_invalid_source", "message": str(exc)}
            ) from exc
        except (KnowledgeCorruption, OSError) as exc:
            raise HTTPException(
                503, detail={"code": "knowledge_storage_unavailable", "message": str(exc)}
            ) from exc

    @router.get("/capabilities")
    async def capabilities(session_id: str) -> dict[str, Any]:
        await call(store.snapshot, workspace(session_id))
        return {
            "status": "ready",
            "verifiedBy": "python-knowledge-service/v1",
            "supportedActions": [
                "knowledge.search",
                "knowledge.index",
                "knowledge.import",
                "knowledge.edit",
                "knowledge.delete",
                "knowledge.collection",
                "knowledge.note",
                "knowledge.memory",
            ],
        }

    @router.get("/sources", response_model=KnowledgeSnapshot)
    async def list_sources(session_id: str) -> Any:
        return await call(store.snapshot, workspace(session_id))

    @router.post("/sources", response_model=KnowledgeSnapshot)
    async def import_source(session_id: str, req: KnowledgeImportRequest) -> Any:
        return await call(store.import_source, workspace(session_id), req)

    @router.get("/sources/{source_id}", response_model=KnowledgeDocument)
    async def get_source(session_id: str, source_id: str) -> Any:
        return await call(store.document, workspace(session_id), source_id)

    @router.patch("/sources/{source_id}", response_model=KnowledgeSnapshot)
    async def update_source(session_id: str, source_id: str, req: KnowledgeUpdateRequest) -> Any:
        return await call(store.update_source, workspace(session_id), source_id, req)

    @router.delete("/sources/{source_id}", response_model=KnowledgeSnapshot)
    async def delete_source(session_id: str, source_id: str, req: KnowledgeRevisionRequest) -> Any:
        return await call(
            store.delete_source, workspace(session_id), source_id, req.expected_revision
        )

    @router.post("/sources/{source_id}/reindex", response_model=KnowledgeSnapshot)
    async def reindex_source(session_id: str, source_id: str, req: KnowledgeRevisionRequest) -> Any:
        return await call(
            store.reindex_source, workspace(session_id), source_id, req.expected_revision
        )

    @router.post("/query", response_model=list[KnowledgeCitation])
    async def query_sources(session_id: str, req: KnowledgeQueryRequest) -> Any:
        root = workspace(session_id)
        if (
            req.expected_workspace_root is not None
            and Path(root).resolve() != Path(req.expected_workspace_root).resolve()
        ):
            raise HTTPException(
                409,
                detail={
                    "code": "knowledge_scope_mismatch",
                    "message": "The session belongs to a different workspace.",
                },
            )
        return await call(store.query, root, req)

    @router.post("/collections", response_model=KnowledgeSnapshot)
    async def create_collection(session_id: str, req: KnowledgeCollectionRequest) -> Any:
        return await call(store.collection, workspace(session_id), req.title, req.expected_revision)

    @router.patch("/collections/{collection_id}", response_model=KnowledgeSnapshot)
    async def update_collection(
        session_id: str, collection_id: str, req: KnowledgeCollectionRequest
    ) -> Any:
        return await call(
            store.collection, workspace(session_id), req.title, req.expected_revision, collection_id
        )

    @router.delete("/collections/{collection_id}", response_model=KnowledgeSnapshot)
    async def delete_collection(
        session_id: str, collection_id: str, req: KnowledgeRevisionRequest
    ) -> Any:
        return await call(
            store.delete_collection, workspace(session_id), collection_id, req.expected_revision
        )

    @router.post("/notes", response_model=KnowledgeSnapshot)
    async def create_note(session_id: str, req: KnowledgeNoteRequest) -> Any:
        imported = KnowledgeImportRequest(
            expected_revision=req.expected_revision,
            title=req.title,
            text=req.text,
            collection_id=req.collection_id,
        )
        return await call(lambda: store.import_source(workspace(session_id), imported, note=True))

    return router
