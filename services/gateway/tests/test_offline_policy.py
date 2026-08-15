"""Focused ui-rebuild UR8 policy tests for the Python network boundary."""

from __future__ import annotations

import json

from zocai_gateway.net_guard import offline_mode_enabled


def test_environment_values_enforce_offline(tmp_path) -> None:
    config = tmp_path / "desktop.json"
    config.write_text(json.dumps({"offline_enabled": False}), encoding="utf-8")

    for value in ("1", "true", "YES", "on", "offline"):
        assert offline_mode_enabled(env={"ZOC_OFFLINE": value}, config_path=config)
    assert not offline_mode_enabled(env={"ZOC_OFFLINE": "0"}, config_path=config)


def test_persisted_toggle_is_live_without_a_process_restart(tmp_path) -> None:
    config = tmp_path / "desktop.json"
    config.write_text(json.dumps({"offline_enabled": False}), encoding="utf-8")
    assert not offline_mode_enabled(env={}, config_path=config)

    config.write_text(json.dumps({"offline_enabled": True}), encoding="utf-8")
    assert offline_mode_enabled(env={}, config_path=config)

    config.write_text(json.dumps({"offline_enabled": False}), encoding="utf-8")
    assert not offline_mode_enabled(env={}, config_path=config)


def test_corrupt_persisted_policy_fails_closed(tmp_path) -> None:
    config = tmp_path / "desktop.json"
    config.write_text("not json", encoding="utf-8")
    assert offline_mode_enabled(env={}, config_path=config)
