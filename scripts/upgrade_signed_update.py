"""Bind installed signed-update and recovery observations to the native journal."""

from __future__ import annotations

import json
import re
from pathlib import Path
from typing import Any

import upgrade_qualification as files
from desktop_webdriver import WebDriver, button
from release_manifest import UPDATE_QUALIFICATION_ID

APP_STATE = Path("data") / UPDATE_QUALIFICATION_ID
JOURNAL = "update-installation.json"
JOURNAL_LIMIT = 4096
SIGNATURE_FAILURE = "The update feed signature is invalid"
FAULTS = ("before-handoff", "after-handoff", "denied-elevation", "rejected-signature")

JOURNAL_PHASE = {
    "after": "installerSucceeded",
    "rollback": "installerSucceeded",
    "before-handoff": "verifiedDownload",
    "after-handoff": "installerDispatched",
    "denied-elevation": "authorizationCancelled",
}
REVIEW_PHASES = {"rollback", "after-handoff", "denied-elevation"}


def check_state(observed: Any, contract: dict[str, Any], phase: str) -> dict[str, Any]:
    fields = {"journal", "journalSha256", "available", "recovery"}
    if phase == "rejected-signature":
        fields.add("failure")
    state = files.exact(observed, fields, "signed update observation")
    if contract.get("updateQualification") is not True:
        raise files.PreservationError("Signed update evidence requires an explicit trial contract")
    if phase in ("before", "rejected-signature"):
        if any(state[key] is not None for key in ("journal", "journalSha256", "recovery")):
            raise files.PreservationError("Signed update trial requires a fresh updater journal")
        if state["available"] is not True:
            raise files.PreservationError("The installed trial updater must be available")
        if phase == "rejected-signature" and state["failure"] != SIGNATURE_FAILURE:
            raise files.PreservationError("Mounted check did not reject the feed signature")
        return state
    if phase not in JOURNAL_PHASE:
        raise files.PreservationError("Unknown signed update observation phase")
    prior, candidate = contract["prior"], contract["candidate"]
    journal = files.exact(
        state["journal"],
        {"schemaVersion", "id", "currentVersion", "version", "flavor", "phase", "release"},
        "native update journal",
    )
    attempt = journal["id"]
    files.digest_value(state["journalSha256"])
    if (
        type(journal["schemaVersion"]) is not int
        or journal["schemaVersion"] != 2
        or not isinstance(attempt, str)
        or re.fullmatch(r"[a-fA-F0-9]{32}", attempt) is None
        or journal["phase"] != JOURNAL_PHASE[phase]
        or journal["currentVersion"] != prior["version"]
        or journal["version"] != candidate["version"]
        or journal["flavor"]
        != {"bundle": contract["packageFormat"], "backend": candidate["engineBackend"]}
        or journal["release"]
        != {
            "artifactSha256": candidate["asset"]["sha256"],
            "provenanceSha256": candidate["manifestSha256"],
        }
    ):
        raise files.PreservationError(
            "Signed installer journal differs from the pinned package transition"
        )
    recovery = {"kind": "installed", "version": candidate["version"]}
    if phase == "before-handoff":
        recovery["kind"] = "downloadInterrupted"
    if phase in REVIEW_PHASES:
        recovery.update(kind="reviewRequired", id=attempt)
    if state["available"] is not (phase not in REVIEW_PHASES) or state["recovery"] != recovery:
        raise files.PreservationError("Native updater recovery differs from the installed version")
    return state


def journal_snapshot(home: Path) -> tuple[dict[str, Any] | None, str | None]:
    try:
        with files.directory(home / APP_STATE) as parent:
            record, data, _ = files.read_file(parent, JOURNAL, JOURNAL_LIMIT, contents=True)
    except FileNotFoundError:
        return None, None
    assert data is not None
    try:
        value = json.loads(data, object_pairs_hook=files.no_duplicates)
    except (ValueError, UnicodeError, RecursionError) as error:
        raise files.PreservationError("Could not read the installed update journal") from error
    if not isinstance(value, dict):
        raise files.PreservationError("Invalid installed update journal")
    return value, record["sha256"]


def observe(ui: WebDriver, contract: dict[str, Any], phase: str, home: Path) -> dict[str, Any]:
    journal, digest = journal_snapshot(home)
    ui.click(button("Settings"))
    ui.click(button("General"))
    ui.contains("Signed update qualification")
    check_button = button("Check for updates")
    if phase == "rejected-signature":
        if journal is not None:
            raise files.PreservationError("Signature trial requires a fresh updater journal")
        ui.click(check_button)
        ui.contains(SIGNATURE_FAILURE, "[role=status]", seconds=25)
    status = ui.command(
        "POST",
        "/execute/async",
        {
            "script": "const done=arguments[arguments.length-1];"
            "window.__TAURI_INTERNALS__.invoke('updater_status').then(done).catch(()=>done(null));",
            "args": [],
        },
    )
    if not isinstance(status, dict) or status.get("qualification") is not True:
        raise files.PreservationError("The mounted app did not report the native updater profile")
    current = check_state(
        {
            "journal": journal,
            "journalSha256": digest,
            "available": status.get("available"),
            "recovery": status.get("recovery", False),
            **({"failure": SIGNATURE_FAILURE} if phase == "rejected-signature" else {}),
        },
        contract,
        phase,
    )
    version = contract["candidate"]["version"]
    if phase == "before-handoff":
        ui.contains(
            f"The download for {version} was verified before the installation was interrupted.",
            "[role=status]",
        )
    if phase in ("before", "before-handoff", "rejected-signature"):
        ui.wait(
            lambda: ui.find(check_button, enabled=True),
            15,
            "enabled trial update check",
        )
    elif phase == "after":
        ui.contains(f"Running the installed update {version}.", "[role=status]")
    elif phase in REVIEW_PHASES:
        ui.contains(f"The update to {version} could not be confirmed.", "[role=status]")
        ui.wait(
            lambda: ui.find(button("I checked the package manager"), enabled=True),
            15,
            "package manager review action",
        )
        if ui.find(check_button) is None or ui.find(check_button, enabled=True) is not None:
            raise files.PreservationError("The recovery notice must block new update checks")
    if (
        phase in (*REVIEW_PHASES, "rejected-signature")
        and ui.find(button("Install and relaunch")) is not None
    ):
        raise files.PreservationError("Update recovery or rejection exposed an install action")
    if journal_snapshot(home) != (journal, digest):
        raise files.PreservationError("The update journal changed during mounted observation")
    return current


def check_faults(
    contract: dict[str, Any],
    baseline: dict[str, Any],
    installed: dict[str, Any],
    faults: dict[str, tuple[dict[str, Any], dict[str, Any]]],
) -> None:
    original = files.validate_inventory(baseline, contract, "before")
    attempts = {installed["journal"]["id"]}
    for phase, (inventory, state) in faults.items():
        if phase not in FAULTS:
            raise files.PreservationError("Unknown signed update fault")
        current = files.validate_inventory(inventory, contract, "before")
        if any(current.get(key) != record for key, record in original.items()):
            raise files.PreservationError("Signed update fault altered original seeded state")
        journal = state["journal"]
        if journal is not None:
            if journal["id"] in attempts:
                raise files.PreservationError("Signed update fault reused another attempt")
            attempts.add(journal["id"])


def check_rollback(
    contract: dict[str, Any],
    after: dict[str, Any],
    rollback: dict[str, Any],
    after_state: dict[str, Any],
    rollback_state: dict[str, Any],
) -> None:
    installed = files.validate_inventory(after, contract, "after")
    restored = files.validate_inventory(rollback, contract, "before")
    if any(restored.get(key) != record for key, record in installed.items()):
        raise files.PreservationError("Rollback lost or changed post-upgrade state")
    if (
        after_state["journal"] != rollback_state["journal"]
        or after_state["journalSha256"] != rollback_state["journalSha256"]
    ):
        raise files.PreservationError("Rollback is unrelated to the observed signed installation")
