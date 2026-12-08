"""The browser launcher owns both children and fails promptly on startup errors."""

from __future__ import annotations

import importlib.util
import signal
from pathlib import Path
from unittest.mock import Mock

import pytest

_SPEC = importlib.util.spec_from_file_location("dev_web", Path(__file__).parents[1] / "dev_web.py")
assert _SPEC is not None and _SPEC.loader is not None
dev_web = importlib.util.module_from_spec(_SPEC)
_SPEC.loader.exec_module(dev_web)


def test_launcher_uses_managed_pnpm_and_stops_gateway_when_frontend_exits(monkeypatch, tmp_path):
    gateway = Mock(pid=111, returncode=None)
    frontend = Mock(pid=222, returncode=7)
    gateway.poll.return_value = None
    frontend.poll.return_value = 7
    popen = Mock(side_effect=[gateway, frontend])
    kill = Mock()
    monkeypatch.setattr(dev_web.subprocess, "Popen", popen)
    monkeypatch.setattr(dev_web.os, "killpg", kill)
    monkeypatch.setattr(dev_web.signal, "signal", Mock())
    monkeypatch.setattr(dev_web, "gateway_command", lambda: ["python", "-m", "gateway"])
    monkeypatch.setattr(dev_web, "ensure_port_free", Mock())
    ready = Mock()
    monkeypatch.setattr(dev_web, "wait_for_gateway", ready)
    monkeypatch.setattr(dev_web.shutil, "which", lambda _name: "/bin/pnpm")
    monkeypatch.setenv("ZOC_STUDIO_WORKSPACE", str(tmp_path))
    monkeypatch.setattr(dev_web.sys, "argv", ["dev_web.py"])
    assert dev_web.main() == 7
    ready.assert_called_once_with(gateway, tmp_path)
    assert popen.call_args_list[1].args[0] == [
        "/bin/pnpm",
        "--filter",
        "@zoc-studio/frontend",
        "dev",
        "--host",
        "127.0.0.1",
        "--port",
        "1420",
        "--strictPort",
    ]
    for call in popen.call_args_list:
        assert call.kwargs["start_new_session"] is True
        assert call.kwargs["env"]["ZOC_STUDIO_WORKSPACE"] == str(tmp_path)
    assert kill.call_args_list[0].args == (222, signal.SIGTERM)
    assert kill.call_args_list[1].args == (111, signal.SIGTERM)


def test_launcher_cleans_up_gateway_on_readiness_failure(monkeypatch, tmp_path):
    gateway = Mock(pid=111)
    popen = Mock(return_value=gateway)
    kill = Mock()
    monkeypatch.setattr(dev_web.subprocess, "Popen", popen)
    monkeypatch.setattr(dev_web.os, "killpg", kill)
    monkeypatch.setattr(dev_web.signal, "signal", Mock())
    monkeypatch.setattr(dev_web, "gateway_command", lambda: ["python", "-m", "gateway"])
    monkeypatch.setattr(dev_web, "ensure_port_free", Mock())
    monkeypatch.setattr(dev_web, "wait_for_gateway", Mock(side_effect=RuntimeError("not ready")))
    monkeypatch.setattr(dev_web.shutil, "which", lambda _name: "/bin/pnpm")
    monkeypatch.setenv("ZOC_STUDIO_WORKSPACE", str(tmp_path))
    monkeypatch.setattr(dev_web.sys, "argv", ["dev_web.py"])
    assert dev_web.main() == 1
    popen.assert_called_once()
    kill.assert_called_once_with(111, signal.SIGTERM)


def test_readiness_fails_immediately_when_gateway_exits(tmp_path):
    process = Mock(returncode=1)
    process.poll.return_value = 1
    with pytest.raises(RuntimeError, match="exited before becoming ready"):
        dev_web.wait_for_gateway(process, tmp_path)
