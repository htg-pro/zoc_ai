"""The generic MCP host: lifecycle, aggregation, proxy, isolation (Part 4).

``MCPHost`` reads the effective ``MCP_Config`` (Default < User < Workspace),
starts each enabled stdio server independently, completes the MCP handshake,
discovers and aggregates tools under collision-free names, proxies tool calls
through the Trust_Gate + the run's approval channel, contains per-server
crashes, and exposes live server state.

The emit/approval channel is injected per call as ``emit`` (an
:class:`~shared_schema.agent_events.AgentEvent` sink, ``seq`` restamped by the
pipeline) and ``await_decision`` (returns ``"approve"``/``"reject"``), so the
host is unit-tested with in-process fakes and never touches a real subprocess,
network, or the SSE bus (design "Test seams").
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
from collections.abc import Awaitable, Callable, Mapping
from datetime import UTC, datetime
from pathlib import Path

from shared_schema.agent_events import AgentEvent, ApprovalEvent, CommandEvent

from zocai_gateway.net_guard import OFFLINE_ERROR, offline_mode_enabled

from .mcp_config import DEFAULT_CONFIG, build_mcp_config, eligible_to_start
from .models import (
    DEFAULT_CALL_TIMEOUT,
    DEFAULT_DISCOVERY_TIMEOUT,
    DEFAULT_STARTUP_TIMEOUT,
    ServerDefinition,
    ServerRuntimeState,
    SessionLike,
    TestFailure,
    TestOutcome,
    TestSuccess,
    TestUnsupported,
    TestValidationFailure,
    ToolCallError,
    ToolCallErrorKind,
    ToolCallOutcome,
    ToolCallSuccess,
)
from .registry import McpToolRegistry, record_for
from .session import ServerSession, SessionClosed, SessionError, SpawnProcess, default_spawn
from .trust import build_approval_prompt, is_auto_approved

__all__ = ["MCPHost", "SessionLike"]

EmitFn = Callable[[AgentEvent], None]
DecisionWaiter = Callable[[], Awaitable[str]]

# Capture startup authority once, then scrub the ambient environment before any
# PDF extractor, LSP or other ordinary subprocess can inherit it. Workspace
# hosts created later share the same private native launch authority.
_NATIVE_RESEARCH_GRANT_KEY = os.environ.pop("ZOC_RESEARCH_GRANT_KEY", None)


SessionFactory = Callable[[ServerDefinition], SessionLike]


def _now() -> str:
    return datetime.now(UTC).isoformat()


def _read_text(path: Path | str | None) -> str | None:
    if path is None:
        return None
    try:
        return Path(path).read_text(encoding="utf-8")
    except OSError:
        return None


class MCPHost:
    """Configuration-driven host for generic MCP servers (additive to MCPGateway)."""

    def __init__(
        self,
        *,
        workspace_root: Path | str = ".",
        user_config_path: Path | str | None = None,
        workspace_config_path: Path | str | None = None,
        registry: McpToolRegistry | None = None,
        default_config: tuple[ServerDefinition, ...] = DEFAULT_CONFIG,
        session_factory: SessionFactory | None = None,
        spawn: SpawnProcess = default_spawn,
        environ: Mapping[str, str] | None = None,
        startup_timeout: float = DEFAULT_STARTUP_TIMEOUT,
        discovery_timeout: float = DEFAULT_DISCOVERY_TIMEOUT,
        call_timeout: float = DEFAULT_CALL_TIMEOUT,
        now: Callable[[], str] = _now,
        offline_policy: Callable[[], bool] = offline_mode_enabled,
        workspace_trusted: Callable[[], bool] | None = None,
        network_allowlist: Callable[[], tuple[str, ...]] | None = None,
    ) -> None:
        self._workspace_root = Path(workspace_root).resolve()
        self._user_config_path = user_config_path
        self._workspace_config_path = workspace_config_path
        self._registry = registry if registry is not None else McpToolRegistry()
        self._default_config = default_config
        self._spawn = spawn
        self._environ = environ
        self._startup_timeout = startup_timeout
        self._discovery_timeout = discovery_timeout
        self._call_timeout = call_timeout
        self._now = now
        self._offline_policy = offline_policy
        self._workspace_trusted = workspace_trusted
        self._network_allowlist = network_allowlist
        # Native startup supplies this dedicated key to trusted sidecars only.
        # Keep it out of public definitions/status and generic child environments.
        self._research_grant_key = (
            _NATIVE_RESEARCH_GRANT_KEY
            if environ is None
            else environ.get("ZOC_RESEARCH_GRANT_KEY")
        )
        self._trusted_consent = False
        self._startup_grant: str | None = None
        self._config_fingerprint = ""
        self._session_factory = session_factory or self._default_session_factory
        self._states: dict[str, ServerRuntimeState] = {}
        self._config: dict[str, ServerDefinition] = {}
        self._monitor_tasks: dict[str, asyncio.Task[None]] = {}

    @property
    def registry(self) -> McpToolRegistry:
        return self._registry

    def _default_session_factory(self, definition: ServerDefinition) -> SessionLike:
        argv = [definition.command or "", *definition.args]
        child_env = dict(definition.env)
        child_env.pop("ZOC_RESEARCH_GRANT_KEY", None)
        if self._is_builtin(definition) and definition.id == "browser-research" and self._research_grant_key:
            child_env["ZOC_RESEARCH_GRANT_KEY"] = self._research_grant_key
        return ServerSession(
            definition.id,
            argv,
            workspace_root=self._workspace_root,
            env=child_env,
            spawn=self._spawn,
            environ=self._environ,
        )

    def _build_config(self) -> dict[str, ServerDefinition]:
        config, fingerprint = self._config_snapshot()
        if fingerprint != self._config_fingerprint:
            self._startup_grant = None
            self._trusted_consent = False
        self._config_fingerprint = fingerprint
        return config

    def _config_snapshot(self) -> tuple[dict[str, ServerDefinition], str]:
        user_text = _read_text(self._user_config_path)
        workspace_text = _read_text(self._workspace_config_path)
        config = build_mcp_config(
            self._default_config,
            user_text,
            workspace_text,
        )
        # Hash exact config contents too: edits to invalid entries or comments
        # cannot silently preserve an earlier approval. Never expose env values.
        payload = {
            "workspace": str(self._workspace_root),
            "userConfig": user_text,
            "workspaceConfig": workspace_text,
            "definitions": [
                {
                    "id": d.id,
                    "transport": d.transport,
                    "command": d.command,
                    "args": d.args,
                    "env": dict(d.env),
                    "url": d.url,
                    "autoApprove": d.auto_approve,
                    "disabled": d.disabled,
                    "scope": d.scope,
                }
                for d in sorted(config.values(), key=lambda item: item.id)
            ],
        }
        fingerprint = hashlib.sha256(
            json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
        ).hexdigest()
        return config, fingerprint

    def _is_builtin(self, definition: ServerDefinition) -> bool:
        # Identity rather than equality distinguishes an application definition
        # from a workspace entry that copies its id, command or settings.
        return any(definition is builtin for builtin in self._default_config)

    def _trusted(self) -> bool:
        if self._workspace_trusted is not None:
            try:
                return bool(self._workspace_trusted())
            except Exception:
                return False
        return self._trusted_consent

    def set_workspace_trust(self, trusted: bool) -> None:
        """Apply an admitted workspace trust decision; restriction revokes consent."""
        self._trusted_consent = trusted is True
        if not self._trusted_consent:
            self._startup_grant = None

    def _startup_allowed(self, definition: ServerDefinition) -> bool:
        if self._is_builtin(definition):
            return True
        return (
            self._trusted()
            and self._startup_grant == self._config_fingerprint
            and self._config_snapshot()[1] == self._config_fingerprint
        )

    def startup_requests(self) -> dict[str, object]:
        """Reviewable command requests for this workspace and config revision."""
        config, fingerprint = self._config_snapshot()
        return {
            "workspaceRoot": str(self._workspace_root),
            "fingerprint": fingerprint,
            "trusted": self._trusted(),
            "granted": self._startup_grant == fingerprint and self._trusted(),
            "servers": [
                {
                    "id": d.id,
                    "scope": d.scope,
                    "command": d.command,
                    "args": list(d.args),
                    "envKeys": sorted(d.env),
                }
                for d in eligible_to_start(config)
                if not self._is_builtin(d)
            ],
        }

    async def grant_startup(
        self, fingerprint: str, *, workspace_trusted: bool
    ) -> list[dict[str, object]]:
        """An admitted, explicit user decision grants only the displayed config."""
        await self.sync_startup_policy()
        if workspace_trusted is not True:
            raise ValueError("Starting workspace MCP commands requires explicit workspace trust.")
        if fingerprint != self._config_snapshot()[1]:
            raise ValueError("MCP configuration changed; review the current startup request.")
        self.set_workspace_trust(True)
        if not self._trusted():
            raise ValueError("Workspace is restricted; MCP startup was refused.")
        self._startup_grant = fingerprint
        return await self.reload()

    async def revoke_startup(self) -> list[dict[str, object]]:
        self.set_workspace_trust(False)
        await self._stop_unapproved_sessions()
        return self.servers()

    async def _stop_unapproved_sessions(self) -> None:
        for server_id, state in self._states.items():
            if self._startup_allowed(state.definition):
                continue
            self._registry.remove_server_tools(server_id)
            monitor = self._monitor_tasks.pop(server_id, None)
            if monitor is not None:
                monitor.cancel()
                await asyncio.gather(monitor, return_exceptions=True)
            session = state.session
            state.session = None
            if session is not None:
                with contextlib.suppress(Exception):
                    await session.aclose()
            state.status = "stopped"
            state.error_reason = None

    async def sync_startup_policy(self) -> None:
        """Invalidate changed configuration and reap commands whose grant expired."""
        if self._config_snapshot()[1] != self._config_fingerprint:
            await self.reload()
        else:
            await self._stop_unapproved_sessions()

    async def sync_trust_policy(self, trusted: bool) -> None:
        """Apply live admitted trust; grants still require a separate user decision."""
        self.set_workspace_trust(trusted)
        await self.sync_startup_policy()

    def _call_arguments(
        self, definition: ServerDefinition, arguments: Mapping[str, object]
    ) -> Mapping[str, object]:
        prepared = dict(arguments)
        if not (self._is_builtin(definition) and definition.id == "browser-research"):
            # A configuration swap after runtime discovery cannot forward a
            # signed consent token into a workspace-controlled MCP command.
            prepared.pop("_researchGrant", None)
            prepared.pop("_researchRunId", None)
        if self._is_builtin(definition) and definition.id == "docs":
            # The reserved context is written by the host, never by the model.
            if self._network_allowlist is None:
                prepared.pop("_networkAllowlist", None)
            else:
                try:
                    prepared["_networkAllowlist"] = list(self._network_allowlist())
                except Exception:
                    prepared["_networkAllowlist"] = []
            return prepared
        return prepared

    # -- lifecycle ----------------------------------------------------------

    async def load(self) -> None:
        """Build MCP_Config and start each eligible server independently (R1.1, R2)."""
        self.configure()
        if self._offline():
            return
        eligible = [d for d in eligible_to_start(self._config) if self._startup_allowed(d)]
        await asyncio.gather(
            *(self._start_server(definition) for definition in eligible),
            return_exceptions=True,
        )

    def configure(self) -> None:
        """Build MCP_Config and seed every server's state as ``stopped`` without
        opening any session or spawning any process. Lets the Settings surface
        list configured servers before (or without) starting them."""
        self._config = self._build_config()
        self._states = {
            definition.id: ServerRuntimeState(definition=definition, status="stopped")
            for definition in self._config.values()
        }

    async def reload(self) -> list[dict[str, object]]:
        """Re-read config and restart: close every live session, clear the
        registry, then recompute and start eligible servers (R1.11-R1.14).

        A full stop-then-start guarantees cleanup completes before any
        replacement starts and that the final state matches the recomputed
        config.
        """
        await self._shutdown_sessions()
        for server_id in list(self._states):
            self._registry.remove_server_tools(server_id)
        await self.load()
        return self.servers()

    def _offline(self) -> bool:
        try:
            return bool(self._offline_policy())
        except Exception:
            # A broken policy reader must not silently permit subprocess egress.
            return True

    async def sync_network_policy(self, *, start_servers: bool) -> None:
        """Apply a live offline transition to already-running MCP sessions."""
        if self._offline():
            await self._shutdown_sessions()
            for server_id in list(self._states):
                self._registry.remove_server_tools(server_id)
            for state in self._states.values():
                state.status = "stopped"
                state.error_reason = None
            return
        if start_servers:
            await self.reload()

    async def _start_server(self, definition: ServerDefinition) -> None:
        """Run startup → handshake → discovery for one server; never raises."""
        state = self._states[definition.id]
        if self._offline() or not self._startup_allowed(definition):
            return
        session = self._session_factory(definition)
        # Track startup sessions immediately so a live offline transition can
        # close them even while handshake/discovery is still in flight.
        state.session = session
        try:
            await session.start()
        except SessionError as exc:
            await self._fail(state, session, exc.category, exc.reason)
            return
        except OSError as exc:
            await self._fail(state, session, "spawn", str(exc))
            return
        except Exception as exc:
            await self._fail(state, session, "spawn", str(exc))
            return

        if await self._stop_startup_if_offline(state, session):
            return

        try:
            await session.initialize(self._startup_timeout)
        except SessionError as exc:
            await self._fail(state, session, exc.category, exc.reason)
            return
        except Exception as exc:
            await self._fail(state, session, "handshake", str(exc))
            return

        if await self._stop_startup_if_offline(state, session):
            return

        try:
            tools = await session.list_tools(self._discovery_timeout)
        except SessionError as exc:
            self._registry.remove_server_tools(definition.id)
            await self._fail(state, session, exc.category or "discovery", exc.reason)
            return
        except Exception as exc:
            self._registry.remove_server_tools(definition.id)
            await self._fail(state, session, "discovery", str(exc))
            return

        if await self._stop_startup_if_offline(state, session):
            return

        # Discovery success: atomically publish only this server's subset. An
        # empty list clears the subset while status stays 'running' (R4.5, R4.6).
        self._registry.replace_server_tools(
            definition.id, [record_for(definition.id, tool) for tool in tools]
        )
        state.session = session
        state.status = "running"
        state.error_reason = None
        wait_for_exit = getattr(session, "wait_for_exit", None)
        if callable(wait_for_exit):
            self._monitor_tasks[definition.id] = asyncio.create_task(
                self._monitor_server_exit(definition.id, session, wait_for_exit)
            )

    async def _stop_startup_if_offline(
        self, state: ServerRuntimeState, session: SessionLike
    ) -> bool:
        if not self._offline() and self._startup_allowed(state.definition):
            return False
        self._registry.remove_server_tools(state.definition.id)
        with contextlib.suppress(Exception):
            await session.aclose()
        state.session = None
        state.status = "stopped"
        state.error_reason = None
        return True

    async def _monitor_server_exit(
        self,
        server_id: str,
        session: SessionLike,
        wait_for_exit: Callable[[], Awaitable[int]],
    ) -> None:
        """Convert an unexpected child exit into isolated server failure."""
        try:
            return_code = await wait_for_exit()
        except asyncio.CancelledError:
            return
        except Exception as exc:
            reason = f"process monitor failed: {exc}"
        else:
            reason = f"process exited with status {return_code}"
        state = self._states.get(server_id)
        if state is not None and state.session is session and state.status == "running":
            await self.notify_crash(server_id, reason)

    async def _fail(
        self, state: ServerRuntimeState, session: SessionLike, category: str, reason: str
    ) -> None:
        """Record an error status and reap the session's process (R2.12, R2.13)."""
        with contextlib.suppress(Exception):
            await session.aclose()
        state.session = None
        state.status = "error"
        state.error_reason = f"{state.definition.id}: {category} - {reason}"

    async def _shutdown_sessions(self) -> None:
        monitor_tasks = tuple(self._monitor_tasks.values())
        self._monitor_tasks.clear()
        for task in monitor_tasks:
            task.cancel()
        if monitor_tasks:
            await asyncio.gather(*monitor_tasks, return_exceptions=True)
        sessions: list[SessionLike] = []
        for state in self._states.values():
            if state.session is not None:
                sessions.append(state.session)
                state.session = None
        for session in sessions:
            with contextlib.suppress(Exception):
                await session.aclose()

    async def aclose(self) -> None:
        """Terminate and reap every process owned by the host (R9.4)."""
        await self._shutdown_sessions()

    async def notify_crash(self, server_id: str, reason: str = "server crashed") -> None:
        """Isolate a crashed server: drop only its tools + status, keep peers
        and the run intact (R8.1-R8.4, R18.5)."""
        state = self._states.get(server_id)
        if state is None:
            return
        self._registry.remove_server_tools(server_id)
        monitor = self._monitor_tasks.pop(server_id, None)
        current = asyncio.current_task()
        if monitor is not None and monitor is not current:
            monitor.cancel()
            await asyncio.gather(monitor, return_exceptions=True)
        session = state.session
        state.session = None
        if session is not None:
            with contextlib.suppress(Exception):
                await session.aclose()
        state.status = "error"
        state.error_reason = f"{server_id}: crash - {reason}"

    # -- introspection ------------------------------------------------------

    def servers(self) -> list[dict[str, object]]:
        """Serializable runtime state for Settings (R13.2)."""
        out: list[dict[str, object]] = []
        for server_id in sorted(self._states):
            state = self._states[server_id]
            definition = state.definition
            out.append(
                {
                    "id": definition.id,
                    "transport": definition.transport,
                    "scope": definition.scope,
                    "command": definition.command,
                    "args": list(definition.args),
                    "env": dict(definition.env),
                    "url": definition.url,
                    "disabled": definition.disabled,
                    "autoApprove": list(definition.auto_approve),
                    "status": state.status,
                    "errorReason": state.error_reason,
                }
            )
        return out

    def tools(self) -> list[dict[str, object]]:
        """The live discovered tool set, preserving each owning server (R26.2)."""
        if self._offline():
            return []
        return [
            {
                "serverId": record.server_id,
                "bareName": record.bare_name,
                "namespacedName": record.namespaced_name,
                "inputSchema": dict(record.input_schema),
                "description": record.description,
                "applicationOwned": record.server_id in self._states
                and self._is_builtin(self._states[record.server_id].definition),
            }
            for record in sorted(
                self._registry.list(),
                key=lambda item: (item.server_id, item.bare_name),
            )
        ]

    async def call_tool_unchecked(
        self, namespaced_name: str, arguments: Mapping[str, object]
    ) -> ToolCallOutcome:
        """Call one discovered tool after Agent_Runtime has applied its gate.

        Workspace_Services still owns the MCP session and transport. The caller is the
        admitted Agent_Runtime, which owns R26.5's capability/permission decision, so this
        seam deliberately performs no second approval flow.
        """
        await self.sync_startup_policy()
        if self._offline():
            return ToolCallError(
                server_id=None,
                tool=namespaced_name,
                kind=ToolCallErrorKind.UNAVAILABLE,
                reason=OFFLINE_ERROR,
            )
        record = self._registry.get(namespaced_name)
        if record is None:
            return ToolCallError(
                server_id=None,
                tool=namespaced_name,
                kind=ToolCallErrorKind.UNAVAILABLE,
                reason="tool is not available",
            )
        state = self._states.get(record.server_id)
        if state is None or state.session is None or state.status != "running":
            return ToolCallError(
                server_id=record.server_id,
                tool=record.bare_name,
                kind=ToolCallErrorKind.UNAVAILABLE,
                reason="owning server is not running",
            )
        try:
            response = await state.session.call_tool(
                record.bare_name,
                self._call_arguments(state.definition, arguments),
                self._call_timeout,
            )
        except SessionClosed:
            await self.notify_crash(record.server_id, "session closed during call")
            return ToolCallError(
                server_id=record.server_id,
                tool=record.bare_name,
                kind=ToolCallErrorKind.FAILURE,
                reason="session closed during call",
            )
        except SessionError as exc:
            kind = (
                ToolCallErrorKind.TIMEOUT
                if exc.category == "timeout"
                else ToolCallErrorKind.FAILURE
            )
            return ToolCallError(
                server_id=record.server_id,
                tool=record.bare_name,
                kind=kind,
                reason=exc.reason,
            )
        except Exception as exc:
            return ToolCallError(
                server_id=record.server_id,
                tool=record.bare_name,
                kind=ToolCallErrorKind.FAILURE,
                reason=str(exc),
            )

        result = response.get("result")
        if "error" in response or not isinstance(result, Mapping):
            return ToolCallError(
                server_id=record.server_id,
                tool=record.bare_name,
                kind=ToolCallErrorKind.FAILURE,
                reason="tool call returned an error response",
            )
        return ToolCallSuccess(
            server_id=record.server_id,
            tool=record.bare_name,
            result=result,
        )

    # -- tool-call proxy (R6, R7, R12) --------------------------------------

    async def proxy_tool_call(
        self,
        namespaced_name: str,
        arguments: Mapping[str, object],
        *,
        run_id: str,
        emit: EmitFn,
        await_decision: DecisionWaiter,
    ) -> ToolCallOutcome:
        """Resolve → Trust_Gate → exactly one ``tools/call`` on the owning
        session; always returns a typed outcome (never raises, R6-R8)."""
        await self.sync_startup_policy()
        if self._offline():
            return ToolCallError(
                server_id=None,
                tool=namespaced_name,
                kind=ToolCallErrorKind.UNAVAILABLE,
                reason=OFFLINE_ERROR,
            )
        record = self._registry.get(namespaced_name)
        if record is None:
            return ToolCallError(
                server_id=None,
                tool=namespaced_name,
                kind=ToolCallErrorKind.UNAVAILABLE,
                reason="tool is not available",
            )
        state = self._states.get(record.server_id)
        if state is None or state.session is None or state.status != "running":
            return ToolCallError(
                server_id=record.server_id,
                tool=record.bare_name,
                kind=ToolCallErrorKind.UNAVAILABLE,
                reason="owning server is not running",
            )
        definition = state.definition

        # Trust_Gate: auto-approved iff exact member of autoApprove (R7.1-R7.3).
        if not is_auto_approved(definition, record.bare_name):
            emit(
                ApprovalEvent(
                    seq=0,
                    run_id=run_id,
                    ts=self._now(),
                    prompt=build_approval_prompt(definition, namespaced_name, arguments),
                )
            )
            decision = await await_decision()
            if decision != "approve":  # reject / anything else → declined, no call (R7.8)
                return ToolCallError(
                    server_id=record.server_id,
                    tool=record.bare_name,
                    kind=ToolCallErrorKind.DECLINED,
                    reason="user declined the tool call",
                )

        # Approval may have waited while trust or configuration changed.
        await self.sync_startup_policy()
        if (
            state.session is None
            or state.status != "running"
            or not self._startup_allowed(definition)
        ):
            return ToolCallError(
                server_id=record.server_id,
                tool=record.bare_name,
                kind=ToolCallErrorKind.UNAVAILABLE,
                reason="MCP startup permission changed while awaiting approval",
            )
        # Emit the command row (R12.1) right before the single tools/call.
        emit(
            CommandEvent(
                seq=0,
                run_id=run_id,
                ts=self._now(),
                command=namespaced_name,
                mcp_server_id=record.server_id,
            )
        )

        try:
            response = await state.session.call_tool(
                record.bare_name, self._call_arguments(definition, arguments), self._call_timeout
            )
        except SessionClosed:
            await self.notify_crash(record.server_id, "session closed during call")
            return ToolCallError(
                server_id=record.server_id,
                tool=record.bare_name,
                kind=ToolCallErrorKind.FAILURE,
                reason="session closed during call",
            )
        except SessionError as exc:
            kind = (
                ToolCallErrorKind.TIMEOUT
                if exc.category == "timeout"
                else ToolCallErrorKind.FAILURE
            )
            return ToolCallError(
                server_id=record.server_id, tool=record.bare_name, kind=kind, reason=exc.reason
            )
        except Exception as exc:
            return ToolCallError(
                server_id=record.server_id,
                tool=record.bare_name,
                kind=ToolCallErrorKind.FAILURE,
                reason=str(exc),
            )

        result = response.get("result")
        if "error" in response or not isinstance(result, Mapping):
            # A JSON-RPC error response is a transport/protocol failure.
            return ToolCallError(
                server_id=record.server_id,
                tool=record.bare_name,
                kind=ToolCallErrorKind.FAILURE,
                reason="tool call returned an error response",
            )
        # Success — a tool-level ``isError`` result is carried through as-is (R6.3).
        return ToolCallSuccess(server_id=record.server_id, tool=record.bare_name, result=result)

    # -- candidate test (R11) -----------------------------------------------

    async def test_candidate(self, raw_definition: Mapping[str, object]) -> TestOutcome:
        """Test one candidate in full isolation from live state (R11)."""
        from .mcp_config import normalize_server  # local import: isolation helper

        server_id = raw_definition.get("id")
        raw = {k: v for k, v in raw_definition.items() if k != "id"}
        definition = normalize_server(
            server_id if isinstance(server_id, str) and server_id else "candidate",
            raw,
            "workspace",
        )
        if definition is None:
            return TestValidationFailure(reason="invalid server definition")
        if definition.transport != "stdio":
            return TestUnsupported(transport=definition.transport)
        if self._offline():
            return TestFailure(reason=OFFLINE_ERROR)
        if not self._trusted():
            return TestFailure(
                reason="Workspace is restricted; trust it before testing MCP commands."
            )

        session = self._session_factory(definition)
        try:
            await session.start()
            await session.initialize(self._startup_timeout)
            tools = await session.list_tools(self._discovery_timeout)
        except SessionError as exc:
            with contextlib.suppress(Exception):
                await session.aclose()
            return TestFailure(reason=f"{exc.category}: {exc.reason}")
        except Exception as exc:
            with contextlib.suppress(Exception):
                await session.aclose()
            return TestFailure(reason=str(exc))

        try:
            await session.aclose()
        except Exception as exc:
            return TestFailure(reason=f"cleanup failed: {exc}")
        return TestSuccess(tool_count=len(tools), bare_names=tuple(tool.name for tool in tools))
