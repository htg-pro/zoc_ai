"""Admitted MCP control surface: ``/v1/mcp/{servers,reload,test}`` (Part 4, R10, R11, R13).

An ``APIRouter`` with ``dependencies=[Depends(require_admission)]`` on the router
so **every** ``/v1/mcp/*`` route is admitted before its handler runs and a
rejected request performs no side effect (R10.1-R10.3). It is included on the
existing gateway listener in :func:`zocai_gateway.app.create_app` — no new
interface (R10.5).
"""

from __future__ import annotations

from collections.abc import Awaitable, Callable
from typing import TYPE_CHECKING

from fastapi import APIRouter, Body, Depends, HTTPException, status

from zocai_gateway.auth import require_admission
from zocai_gateway.context.mcp_host.models import (
    TestFailure,
    TestSuccess,
    TestUnsupported,
    TestValidationFailure,
    ToolCallError,
    ToolCallSuccess,
)
from zocai_gateway.errors import ErrorCode, error_body
from zocai_gateway.net_guard import offline_mode_enabled

if TYPE_CHECKING:  # avoid importing the heavy host module at import time
    from zocai_gateway.context.mcp_host.host import MCPHost

__all__ = ["McpHostResolver", "create_mcp_router", "serialize_test_outcome"]

#: Resolves the MCP host of the *current* workspace scope, or ``None`` when no
#: workspace is open. Async because resolving the scope may build/rebind it.
McpHostResolver = Callable[[], "Awaitable[MCPHost | None]"]
OfflinePolicy = Callable[[], bool]


def serialize_test_outcome(outcome: object) -> dict[str, object]:
    """Project a :data:`TestOutcome` onto a stable JSON shape for the frontend."""
    if isinstance(outcome, TestSuccess):
        return {
            "outcome": "success",
            "toolCount": outcome.tool_count,
            "bareNames": list(outcome.bare_names),
        }
    if isinstance(outcome, TestValidationFailure):
        return {"outcome": "validation-failure", "reason": outcome.reason}
    if isinstance(outcome, TestUnsupported):
        return {"outcome": "unsupported", "transport": outcome.transport}
    if isinstance(outcome, TestFailure):
        return {"outcome": "failure", "reason": outcome.reason}
    return {"outcome": "failure", "reason": "unknown outcome"}


def create_mcp_router(
    resolve_host: McpHostResolver,
    offline_policy: OfflinePolicy = offline_mode_enabled,
) -> APIRouter:
    """Build the admitted MCP control router bound to a current-scope resolver.

    ``resolve_host`` returns the MCP host of the workspace open right now (D3),
    so a workspace rebind is reflected without a restart, or ``None`` when no
    workspace is open. With no workspace there is no legitimate root to pin MCP
    server subprocesses to, so ``/servers`` answers with an honest empty list
    and the mutating ``/reload`` and ``/test`` routes return a typed
    ``no_workspace`` 409 — never a ``/nonexistent`` sentinel host.
    """

    async def require_online() -> None:
        if offline_policy():
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=error_body(ErrorCode.OFFLINE),
            )

    router = APIRouter(
        prefix="/v1/mcp",
        dependencies=[Depends(require_admission), Depends(require_online)],
    )

    @router.get("/servers")
    async def list_servers() -> dict[str, object]:
        """Runtime state for every configured server (R13.1, R13.2)."""
        host = await resolve_host()
        if host is None:
            return {"servers": []}
        await host.sync_startup_policy()
        return {"servers": host.servers()}

    @router.get("/tools")
    async def list_tools() -> dict[str, object]:
        """Live tools from every healthy server; failed peers remain isolated (R26.6)."""
        host = await resolve_host()
        if host is None:
            return {"tools": []}
        await host.sync_startup_policy()
        return {"tools": host.tools()}

    @router.get("/startup-requests")
    async def startup_requests() -> dict[str, object]:
        host = await resolve_host()
        if host is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=error_body(ErrorCode.NO_WORKSPACE),
            )
        await host.sync_startup_policy()
        return host.startup_requests()

    @router.post("/startup-grants")
    async def grant_startup(body: dict[str, object] = Body(...)) -> dict[str, object]:
        host = await resolve_host()
        if host is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=error_body(ErrorCode.NO_WORKSPACE),
            )
        fingerprint = body.get("fingerprint")
        if not isinstance(fingerprint, str) or len(fingerprint) != 64:
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail={
                    "code": "invalid_request",
                    "message": "A startup request fingerprint is required.",
                },
            )
        try:
            servers = await host.grant_startup(
                fingerprint, workspace_trusted=body.get("workspaceTrusted") is True
            )
        except ValueError as exc:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail={"code": "startup_grant_denied", "message": str(exc)},
            ) from exc
        return {"servers": servers, "startupRequest": host.startup_requests()}

    @router.delete("/startup-grants")
    async def revoke_startup() -> dict[str, object]:
        host = await resolve_host()
        if host is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=error_body(ErrorCode.NO_WORKSPACE),
            )
        return {"servers": await host.revoke_startup()}

    @router.post("/reload")
    async def reload_servers() -> dict[str, object]:
        """Recompute MCP_Config and apply lifecycle diffs (R1.11-R1.14)."""
        host = await resolve_host()
        if host is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=error_body(ErrorCode.NO_WORKSPACE),
            )
        return {"servers": await host.reload()}

    @router.post("/test")
    async def test_server(candidate: dict[str, object] = Body(...)) -> dict[str, object]:
        """Test one candidate definition in full isolation (R11)."""
        host = await resolve_host()
        if host is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=error_body(ErrorCode.NO_WORKSPACE),
            )
        return serialize_test_outcome(await host.test_candidate(candidate))

    @router.post("/call")
    async def call_tool(body: dict[str, object] = Body(...)) -> dict[str, object]:
        """Execute after Agent_Runtime's permission gate, on the owning MCP session."""
        host = await resolve_host()
        if host is None:
            raise HTTPException(
                status_code=status.HTTP_409_CONFLICT,
                detail=error_body(ErrorCode.NO_WORKSPACE),
            )
        name = body.get("name")
        arguments = body.get("arguments", {})
        if not isinstance(name, str) or not name or not isinstance(arguments, dict):
            raise HTTPException(
                status_code=status.HTTP_422_UNPROCESSABLE_ENTITY,
                detail={"code": "invalid_request", "message": "Invalid MCP tool call."},
            )
        outcome = await host.call_tool_unchecked(name, arguments)
        if isinstance(outcome, ToolCallSuccess):
            return {
                "ok": True,
                "serverId": outcome.server_id,
                "tool": outcome.tool,
                "result": dict(outcome.result),
            }
        if isinstance(outcome, ToolCallError):
            return {
                "ok": False,
                "serverId": outcome.server_id,
                "tool": outcome.tool,
                "code": outcome.kind.value,
                "message": outcome.reason,
                "retryable": outcome.kind.value in {"timeout", "failure", "unavailable"},
            }
        return {
            "ok": False,
            "serverId": None,
            "tool": name,
            "code": "failure",
            "message": "Unknown MCP tool result.",
            "retryable": True,
        }

    return router
