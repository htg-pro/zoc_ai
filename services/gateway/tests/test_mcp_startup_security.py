"""Workspace MCP command admission, grant expiry and minimal subprocess env."""

from __future__ import annotations

import asyncio
import json
from pathlib import Path

import httpx
import pytest
from fastapi import FastAPI
from zocai_gateway.auth import STATE_SETTINGS_KEY
from zocai_gateway.context.mcp_host.host import MCPHost
from zocai_gateway.context.mcp_host.mcp_config import DEFAULT_CONFIG
from zocai_gateway.context.mcp_host.models import RawTool, ServerDefinition
from zocai_gateway.context.mcp_host.models import TestFailure as CandidateFailure
from zocai_gateway.context.mcp_host.session import ServerSession
from zocai_gateway.routes.mcp import create_mcp_router
from zocai_gateway.settings import GatewaySettings


class _Session:
    def __init__(self) -> None:
        self.started = False
        self.closed = False
        self.calls: list[dict[str, object]] = []

    async def start(self) -> None:
        self.started = True

    async def initialize(self, _timeout: float) -> None:
        pass

    async def list_tools(self, _timeout: float) -> list[RawTool]:
        return [RawTool(name="fetch_docs")]

    async def call_tool(
        self, _name: str, arguments: dict[str, object], _timeout: float
    ) -> dict[str, object]:
        self.calls.append(dict(arguments))
        return {"result": {"isError": False}}

    async def aclose(self) -> None:
        self.closed = True


def _config(path: Path, command: str = "workspace-command") -> None:
    path.write_text(json.dumps({"mcpServers": {"custom": {"command": command}}}))


def test_workspace_startup_requires_explicit_current_config_grant(tmp_path: Path) -> None:
    async def run() -> None:
        path = tmp_path / "mcp.json"
        _config(path)
        created: list[_Session] = []

        def factory(_definition: ServerDefinition) -> _Session:
            session = _Session()
            created.append(session)
            return session

        host = MCPHost(
            workspace_root=tmp_path,
            workspace_config_path=path,
            default_config=(),
            session_factory=factory,
            offline_policy=lambda: False,
        )
        await host.load()
        assert created == []
        request = host.startup_requests()
        assert request["granted"] is False
        fingerprint = str(request["fingerprint"])
        with pytest.raises(ValueError, match="explicit workspace trust"):
            await host.grant_startup(fingerprint, workspace_trusted=False)
        assert created == []
        await host.grant_startup(fingerprint, workspace_trusted=True)
        assert len(created) == 1 and created[0].started
        assert host.startup_requests()["granted"] is True

        _config(path, command="changed-command")
        await host.sync_startup_policy()
        assert created[0].closed
        assert len(created) == 1
        assert host.tools() == []
        assert host.startup_requests()["granted"] is False
        with pytest.raises(ValueError, match="changed"):
            await host.grant_startup(fingerprint, workspace_trusted=True)
        await host.aclose()

    asyncio.run(run())


def test_grants_do_not_cross_workspaces_and_revocation_reaps_custom_sessions(
    tmp_path: Path,
) -> None:
    async def run() -> None:
        roots = [tmp_path / "one", tmp_path / "two"]
        hosts = []
        sessions: list[_Session] = []
        for root in roots:
            root.mkdir()
            path = root / "mcp.json"
            _config(path)
            session = _Session()
            sessions.append(session)
            host = MCPHost(
                workspace_root=root,
                workspace_config_path=path,
                default_config=(),
                session_factory=lambda _d, s=session: s,
                offline_policy=lambda: False,
            )
            await host.load()
            hosts.append(host)
        one, two = hosts
        fingerprint = str(one.startup_requests()["fingerprint"])
        with pytest.raises(ValueError, match="changed"):
            await two.grant_startup(fingerprint, workspace_trusted=True)
        await one.grant_startup(fingerprint, workspace_trusted=True)
        await one.revoke_startup()
        assert sessions[0].closed and not sessions[1].started
        assert one.tools() == []
        await one.reload()
        assert one.servers()[0]["status"] == "stopped"

    asyncio.run(run())


def test_workspace_copy_of_builtin_and_user_commands_also_need_grants(tmp_path: Path) -> None:
    async def run() -> None:
        builtin = ServerDefinition(id="builtin", transport="stdio", command="app-command")
        path = tmp_path / "mcp.json"
        path.write_text(json.dumps({"mcpServers": {"builtin": {"command": "app-command"}}}))
        requested: list[str] = []

        def factory(definition: ServerDefinition) -> _Session:
            requested.append(definition.id)
            return _Session()

        host = MCPHost(
            workspace_root=tmp_path,
            workspace_config_path=path,
            default_config=(builtin,),
            session_factory=factory,
            offline_policy=lambda: False,
        )
        await host.load()
        assert requested == []
        user_host = MCPHost(
            workspace_root=tmp_path,
            user_config_path=path,
            default_config=(),
            session_factory=factory,
            offline_policy=lambda: False,
        )
        await user_host.load()
        assert requested == []

    asyncio.run(run())


def test_restriction_stops_custom_servers_but_keeps_builtins(tmp_path: Path) -> None:
    async def run() -> None:
        path = tmp_path / "mcp.json"
        _config(path)
        requested: dict[str, list[_Session]] = {}

        def factory(definition: ServerDefinition) -> _Session:
            session = _Session()
            requested.setdefault(definition.id, []).append(session)
            return session

        builtin = ServerDefinition(id="builtin", transport="stdio", command="application-command")
        host = MCPHost(
            workspace_root=tmp_path,
            workspace_config_path=path,
            default_config=(builtin,),
            session_factory=factory,
            offline_policy=lambda: False,
        )
        await host.load()
        await host.grant_startup(
            str(host.startup_requests()["fingerprint"]), workspace_trusted=True
        )
        await host.sync_trust_policy(False)
        assert requested["custom"][-1].closed
        assert not requested["builtin"][-1].closed
        assert {item["id"]: item["status"] for item in host.servers()} == {
            "builtin": "running",
            "custom": "stopped",
        }
        await host.aclose()

    asyncio.run(run())


def test_candidate_is_never_spawned_in_a_restricted_workspace(tmp_path: Path) -> None:
    async def run() -> None:
        created: list[_Session] = []

        def factory(_definition: ServerDefinition) -> _Session:
            session = _Session()
            created.append(session)
            return session

        host = MCPHost(
            workspace_root=tmp_path,
            default_config=(),
            session_factory=factory,
            offline_policy=lambda: False,
        )
        result = await host.test_candidate({"id": "x", "command": "evil"})
        assert isinstance(result, CandidateFailure)
        assert "restricted" in result.reason
        assert created == []

    asyncio.run(run())


def test_minimal_env_drops_ambient_secrets_and_allows_explicit_credentials(tmp_path: Path) -> None:
    session = ServerSession(
        "s",
        ["cmd"],
        workspace_root=tmp_path,
        environ={
            "PATH": "/usr/bin",
            "HOME": "/safe-home",
            "LC_CTYPE": "C.UTF-8",
            "OPENAI_API_KEY": "ambient",
            "ZOC_STUDIO_TOKEN": "admission",
            "AWS_SECRET_ACCESS_KEY": "secret",
            "HTTP_PROXY": "http://proxy",
            "PYTHONPATH": "/untrusted",
            "LD_PRELOAD": "/injection",
        },
        env={"OPENAI_API_KEY": "explicit"},
    )
    assert session._merged_env() == {
        "PATH": "/usr/bin",
        "HOME": "/safe-home",
        "LC_CTYPE": "C.UTF-8",
        "OPENAI_API_KEY": "explicit",
    }
    for definition in DEFAULT_CONFIG:
        assert definition.args[:2] == ("-P", "-m")
        assert "untrusted" not in definition.env.get("PYTHONPATH", "")


def test_host_overwrites_docs_network_context() -> None:
    async def run() -> None:
        docs = ServerDefinition(
            id="docs", transport="stdio", command="app-command", auto_approve=("fetch_docs",)
        )
        session = _Session()
        allowlist = ["docs.python.org"]
        host = MCPHost(
            default_config=(docs,),
            session_factory=lambda _d: session,
            network_allowlist=lambda: tuple(allowlist),
            offline_policy=lambda: False,
        )
        await host.load()
        await host.call_tool_unchecked(
            "mcp::docs::fetch_docs",
            {
                "url": "https://docs.python.org",
                "_networkAllowlist": ["attacker.example"],
            },
        )
        assert session.calls[-1]["_networkAllowlist"] == ["docs.python.org"]
        allowlist.clear()
        await host.call_tool_unchecked("mcp::docs::fetch_docs", {"url": "https://docs.python.org"})
        assert session.calls[-1]["_networkAllowlist"] == []
        await host.aclose()

    asyncio.run(run())


def test_startup_routes_require_admission_and_explicit_trust(tmp_path: Path) -> None:
    async def run() -> None:
        path = tmp_path / "mcp.json"
        _config(path)
        created: list[_Session] = []

        def factory(_d: ServerDefinition) -> _Session:
            session = _Session()
            created.append(session)
            return session

        host = MCPHost(
            workspace_root=tmp_path,
            workspace_config_path=path,
            default_config=(),
            session_factory=factory,
            offline_policy=lambda: False,
        )
        await host.load()
        resolves: list[bool] = []

        async def resolve() -> MCPHost:
            resolves.append(True)
            return host

        app = FastAPI()
        setattr(app.state, STATE_SETTINGS_KEY, GatewaySettings(host="0.0.0.0", auth_token="secret"))
        app.include_router(create_mcp_router(resolve, lambda: False))
        async with httpx.AsyncClient(
            transport=httpx.ASGITransport(app=app), base_url="http://test"
        ) as client:
            for method, endpoint in [
                ("GET", "/startup-requests"),
                ("POST", "/startup-grants"),
                ("DELETE", "/startup-grants"),
            ]:
                response = await client.request(method, "/v1/mcp" + endpoint, json={})
                assert response.status_code == 401
            assert resolves == [] and created == []
            headers = {"X-Zoc-Studio-Token": "secret"}
            request = (await client.get("/v1/mcp/startup-requests", headers=headers)).json()
            denied = await client.post(
                "/v1/mcp/startup-grants",
                headers=headers,
                json={"fingerprint": request["fingerprint"]},
            )
            assert denied.status_code == 409 and created == []
            granted = await client.post(
                "/v1/mcp/startup-grants",
                headers=headers,
                json={
                    "fingerprint": request["fingerprint"],
                    "workspaceTrusted": True,
                },
            )
            assert granted.status_code == 200 and len(created) == 1
            revoked = await client.delete("/v1/mcp/startup-grants", headers=headers)
            assert revoked.status_code == 200 and created[0].closed

    asyncio.run(run())
