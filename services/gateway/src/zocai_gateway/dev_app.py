"""Explicit local browser development factory; never used by the desktop sidecar."""

from __future__ import annotations

import ipaddress
import os
from collections.abc import Mapping
from pathlib import Path
from typing import Any
from urllib.parse import urlsplit

from fastapi import FastAPI, HTTPException
from starlette.datastructures import Headers
from starlette.responses import JSONResponse
from starlette.types import ASGIApp, Message, Receive, Scope, Send

from zocai_gateway.app import create_app
from zocai_gateway.dev_fs import MAX_BODY_BYTES, create_dev_fs_router
from zocai_gateway.settings import GatewaySettings

DEV_GATEWAY_PORT = 3001
DEV_FRONTEND_PORT = 1420
DEV_WORKSPACE_ENV = "ZOC_STUDIO_WORKSPACE"
_LOCAL_HOSTS = frozenset({"localhost", "127.0.0.1", "::1"})


def resolve_dev_workspace(env: Mapping[str, str] | None = None, *, cwd: Path | None = None) -> Path:
    source = os.environ if env is None else env
    raw = source.get(DEV_WORKSPACE_ENV)
    root = Path(raw).expanduser() if raw else (cwd if cwd is not None else Path.cwd())
    root = root.resolve(strict=True)
    if not root.is_dir():
        raise ValueError("Browser development workspace must be a directory")
    return root


def _local_authority(raw: str, *, origin: bool, ports: frozenset[int]) -> bool:
    """Parse rather than prefix-match Host/Origin (including IPv6 authorities)."""
    try:
        parsed = urlsplit(raw if origin else "http://" + raw)
        if parsed.scheme not in {"http", "https"}:
            return False
        if parsed.username is not None or parsed.password is not None:
            return False
        if parsed.hostname not in _LOCAL_HOSTS or parsed.port not in ports:
            return False
        return not (parsed.path or parsed.query or parsed.fragment) and not any(
            char.isspace() for char in raw
        )
    except ValueError:
        return False


class LocalBrowserGate:
    """Gate the full dev app before CORS, body parsing, or any agent/FS action."""

    def __init__(self, app: ASGIApp, *, gateway_port: int) -> None:
        self.app = app
        self.ports = frozenset({gateway_port, DEV_FRONTEND_PORT})

    async def __call__(self, scope: Scope, receive: Receive, send: Send) -> None:
        if scope["type"] not in {"http", "websocket"}:
            await self.app(scope, receive, send)
            return
        headers = Headers(scope=scope)
        client = scope.get("client")
        try:
            local_client = client is not None and ipaddress.ip_address(client[0]).is_loopback
        except ValueError:
            local_client = False
        host_values = headers.getlist("host")
        origin_values = headers.getlist("origin")
        accepted = (
            local_client
            and len(host_values) == 1
            and _local_authority(host_values[0], origin=False, ports=self.ports)
            and len(origin_values) <= 1
            and (
                not origin_values
                or _local_authority(origin_values[0], origin=True, ports=self.ports)
            )
            and headers.get("sec-fetch-site", "").lower() != "cross-site"
        )
        if not accepted:
            if scope["type"] == "websocket":
                await send({"type": "websocket.close", "code": 1008})
            else:
                await JSONResponse(
                    {"detail": "Browser development requires a trusted local request"},
                    status_code=403,
                )(scope, receive, send)
            return

        if scope["type"] == "http" and scope["path"].startswith("/api/fs/"):
            try:
                declared = int(headers.get("content-length", "0"))
            except ValueError:
                declared = MAX_BODY_BYTES + 1
            if declared < 0 or declared > MAX_BODY_BYTES:
                await JSONResponse(
                    {"detail": "Request body exceeds the development limit"}, status_code=413
                )(scope, receive, send)
                return
            consumed = 0

            async def bounded_receive() -> Message:
                nonlocal consumed
                message = await receive()
                if message["type"] == "http.request":
                    consumed += len(message.get("body", b""))
                    if consumed > MAX_BODY_BYTES:
                        raise HTTPException(413, "Request body exceeds the development limit")
                return message

            await self.app(scope, bounded_receive, send)
            return
        await self.app(scope, receive, send)


def create_dev_app(
    workspace_root: Path | str | None = None,
    *,
    settings: GatewaySettings | None = None,
    **gateway_options: Any,
) -> FastAPI:
    """Keep the real gateway protocol while adding the browser FS bridge.

    Root selection happens once here. The browser can inspect it but cannot
    rebind it. The standard ``create_app`` and packaged launcher stay separate.
    """
    resolved = settings if settings is not None else GatewaySettings(port=DEV_GATEWAY_PORT)
    if not resolved.is_loopback() or resolved.port == 0:
        raise ValueError("Browser development requires a fixed loopback port")
    if os.name != "posix":
        raise RuntimeError("The browser filesystem bridge requires POSIX descriptor APIs")
    root = (
        resolve_dev_workspace()
        if workspace_root is None
        else Path(workspace_root).resolve(strict=True)
    )
    if not root.is_dir():
        raise ValueError("Browser development workspace must be a directory")
    app = create_app(workspace_root=root, settings=resolved, **gateway_options)
    app.include_router(create_dev_fs_router(root))
    app.add_middleware(LocalBrowserGate, gateway_port=resolved.port)
    return app
