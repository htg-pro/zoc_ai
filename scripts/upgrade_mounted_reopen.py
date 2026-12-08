#!/usr/bin/env python3
"""Observe preserved state in installed releases on an isolated Linux runner."""

from __future__ import annotations

import argparse
import hashlib
import json
import re
import subprocess
import time
from contextlib import ExitStack
from pathlib import Path
from typing import Any

import upgrade_interrupted_recovery as interruption
import upgrade_qualification as files
import upgrade_secret_service as secrets
import upgrade_signed_update as signed
from desktop_qualification import network_is_offline
from desktop_webdriver import ASSISTANT, Blocked, Desktop, DriverError, WebDriver, button, literal
from installed_faults import transcript_summary
from installed_model_faults import identify_owned_executable
from performance_evidence import process_identity

SUITE = "linux-upgrade-mounted-reopen-v1"
CREDENTIAL_SUITE = "linux-upgrade-mounted-reopen-v2"
TOOLS = {"WebKitWebDriver", "Xvfb"}
TRANSCRIPT_DIGESTS = {
    "messagesSha256",
    "draftRecordSha256",
    "runJournalSha256",
    "checkpointsSha256",
}
TRANSCRIPT_COUNTS = {"toolReceiptCount", "inferenceReceiptCount", "runJournalCount"}
Evidence = tuple[Path, str]


def fixture(reference: Evidence, contract_sha: str) -> dict[str, Any]:
    raw = files.load_json(*reference)
    version = raw.get("schemaVersion")
    if type(version) is not int or version not in (1, 2):
        raise files.PreservationError("Unsupported mounted fixture schema")
    credentials = version == 2
    value = files.exact(
        raw,
        {
            "schemaVersion",
            "suite",
            "contractSha256",
            "tools",
            "sessionId",
            "assistantMarker",
            "draftSha256",
            "modelId",
            "documentTitle",
            "documentSha256",
            "taskId",
            "taskCheckpointHash",
            "theme",
        }
        | ({"keyringValueSha256"} if credentials else set()),
        "mounted upgrade fixture",
    )
    if (
        value["suite"] != (CREDENTIAL_SUITE if credentials else SUITE)
        or value["contractSha256"] != contract_sha
    ):
        raise files.PreservationError("Mounted fixture differs from the pinned upgrade contract")
    tools = files.exact(
        value["tools"], TOOLS | secrets.TOOLS if credentials else TOOLS, "mounted fixture tools"
    )
    if credentials:
        files.digest_value(value["keyringValueSha256"])
    for tool in tools.values():
        row = files.exact(tool, {"path", "sha256"}, "desktop tool")
        files.absolute(row["path"])
        files.digest_value(row["sha256"])
    for field in ("sessionId", "modelId", "taskId"):
        if not isinstance(value[field], str) or not re.fullmatch(
            r"[A-Za-z0-9_.:-]{1,160}", value[field]
        ):
            raise files.PreservationError(f"Invalid mounted fixture identity: {field}")
    for field in ("assistantMarker", "documentTitle"):
        item = value[field]
        if not isinstance(item, str) or not 1 <= len(item) <= 200 or not item.isprintable():
            raise files.PreservationError(f"Invalid mounted fixture text: {field}")
    for field in ("draftSha256", "documentSha256"):
        files.digest_value(value[field])
    checkpoint = value["taskCheckpointHash"]
    if not isinstance(checkpoint, str) or not re.fullmatch(r"(?:sha256:)?[a-f0-9]{64}", checkpoint):
        raise files.PreservationError("Pin the saved task checkpoint hash")
    if value["theme"] not in ("Dark", "Light", "Follow system"):
        raise files.PreservationError("Pin an explicitly selected theme in the installed app")
    return value


def text_sha(text: str) -> str:
    return hashlib.sha256(text.encode("utf-8")).hexdigest()


def value_hash(ui: WebDriver, label: str, expected: str) -> str:
    def observed() -> str | None:
        text = ui.script(
            "const fields=Array.from(document.querySelectorAll('textarea')).filter(e=>"
            "e.getAttribute('aria-label')===arguments[0]&&e.getClientRects().length);"
            "return fields.length===1?fields[0].value:null;",
            [label],
        )
        if not isinstance(text, str) or len(text.encode()) > 1024 * 1024:
            return None
        digest = text_sha(text)
        return digest if text and digest == expected else None

    return str(ui.wait(observed, 30, label))


def expected_view(value: dict[str, Any]) -> dict[str, str]:
    expected = {
        key: value[key]
        for key in (
            "sessionId",
            "modelId",
            "draftSha256",
            "documentSha256",
            "taskId",
            "taskCheckpointHash",
            "theme",
        )
    }
    return {**expected, "assistantMarkerSha256": text_sha(value["assistantMarker"])}


def observe_views(ui: WebDriver, value: dict[str, Any], workspace: Path) -> dict[str, Any]:
    ui.wait(lambda: ui.find(button("New session")), 30, "installed desktop reopened")
    ui.wait(
        lambda: (
            ui.command(
                "POST",
                "/execute/async",
                {
                    "script": "const root=arguments[0],done=arguments[arguments.length-1];"
                    "window.__TAURI_INTERNALS__.invoke('desktop_config_get')"
                    ".then(config=>done(config.workspace_root===root)).catch(()=>done(false));",
                    "args": [str(workspace)],
                },
            )
            is True
        ),
        20,
        "native workspace identity",
    )
    session = f"//*[@aria-label='Sessions']//button[@data-session-id={literal(value['sessionId'])}]"
    ui.click(session)
    ui.wait(lambda: ui.find(session + "[@aria-current='true']"), 20, "selected saved conversation")
    marker = value["assistantMarker"]
    ui.wait(lambda: marker in ui.text(ASSISTANT), 30, "saved assistant reply")
    draft = value_hash(ui, "Ask a follow-up, or start a new task", value["draftSha256"])
    saved = ui.transcript(value["sessionId"])
    transcript = transcript_summary(saved)
    if transcript["draftSha256"] != draft:
        raise files.PreservationError("Mounted draft differs from the workspace service")
    responder_ids = [
        message["metadata"]["runId"]
        for message in saved["messages"]
        if message["role"] == "assistant"
        and message["metadata"]["inferenceReceipts"]
        and any(
            part["type"] == "text" and isinstance(part.get("text"), str) and marker in part["text"]
            for part in message["parts"]
        )
    ]
    if not responder_ids:
        raise files.PreservationError("Mounted reply differs from the saved inference history")
    ui.wait(
        lambda: any(
            ui.find(
                "//section[@aria-label='Inference receipts']"
                f"[@data-session-id={literal(value['sessionId'])} and @data-run-id={literal(run)}]"
            )
            for run in responder_ids
        ),
        20,
        "saved inference receipt",
    )

    context = "//button[@role='tab' and normalize-space(.)='Context']"
    if ui.find(context) is None:
        ui.click(button("Toggle right panel"))
    ui.click(context)
    document = (
        "//*[@aria-label='Workspace knowledge']//li"
        f"[p[1][normalize-space(.)={literal(value['documentTitle'])}]]"
        "//button[normalize-space(.)='Review / edit']"
    )
    ui.click(document, 30)
    value_hash(ui, "Review source text", value["documentSha256"])

    ui.click(button("Settings"))
    ui.click(button("Appearance"))
    theme = (
        "//*[@role='radiogroup' and @aria-label='Theme']"
        f"//button[@role='radio' and @aria-checked='true'][.//span[normalize-space(.)={literal(value['theme'])}]]"
    )
    ui.wait(lambda: ui.find(theme), 20, "saved appearance selection")
    ui.click(button("Model Defaults"))
    model = f"//button[@data-model-id={literal(value['modelId'])} and @data-model-action]"
    ui.wait(lambda: ui.find(model), 20, "saved local model registration")
    ui.click(button("Close settings"))

    for action in ("Overview", "View all", "Task board"):
        ui.click(button(action))
    task = (
        "//*[@aria-label='Autonomous tasks']//article"
        f"[@data-task-id={literal(value['taskId'])}]"
        f"[@data-checkpoint-hash={literal(value['taskCheckpointHash'])}]"
    )
    ui.wait(lambda: ui.find(task), 30, "saved task checkpoint")
    return {
        **expected_view(value),
        "transcript": {key: transcript[key] for key in TRANSCRIPT_DIGESTS | TRANSCRIPT_COUNTS},
    }


def observation_scope(
    contract: dict[str, Any], fixture_sha: str, inventory_sha: str, phase: str, version: int = 1
) -> dict[str, Any]:
    release = contract["candidate" if phase == "after" else "prior"]
    return {
        "schemaVersion": version,
        "suite": CREDENTIAL_SUITE if version == 2 else SUITE,
        "phase": phase,
        "fixtureSha256": fixture_sha,
        "contractSha256": contract["contractSha256"],
        "inventorySha256": inventory_sha,
        "workspaceSha256": text_sha(contract["stateRoots"]["workspace"]),
        "manifestSha256": release["manifestSha256"],
        "executableSha256": release["executables"]["zoc-studio"]["sha256"],
    }


def captured_vault(contract: dict[str, Any], inventory: dict[str, Any]) -> str:
    entries = [
        entry["id"]
        for entry in contract["entries"]
        if entry["root"] == "home"
        and entry["path"] == secrets.VAULT
        and entry["kind"] == "file"
        and entry["category"] == "secrets"
    ]
    records = [
        row
        for row in inventory["records"]
        if row["entry"] in entries and row["path"] == secrets.VAULT
    ]
    if len(entries) != 1 or len(records) != 1:
        raise files.PreservationError("Capture must include the exact encrypted credential seed")
    return files.digest_value(records[0]["sha256"])


def observe_credentials(ui: WebDriver) -> None:
    ui.wait(
        lambda: (
            ui.command(
                "POST",
                "/execute/async",
                {
                    "script": "const [directKey,encryptedKey,absentKey,done]=arguments;"
                    "const invoke=(...args)=>window.__TAURI_INTERNALS__.invoke(...args);"
                    "Promise.all([invoke('secret_backend_status'),"
                    "...[directKey,encryptedKey,absentKey].map(key=>invoke('secret_has',{key}))])"
                    ".then(([status,direct,encrypted,absent])=>done(status?.backend==='keychain'"
                    "&&status.degraded===false&&direct===true&&encrypted===true&&absent===false))"
                    ".catch(()=>done(false));",
                    "args": [secrets.DIRECT, secrets.ENCRYPTED, secrets.ABSENT],
                },
            )
            is True
        ),
        20,
        "installed OS credential and encrypted vault reopening",
    )


def observe(
    contract_ref: Evidence,
    contract: dict[str, Any],
    fixture_ref: Evidence,
    value: dict[str, Any],
    inventory: Evidence,
    phase: str,
) -> dict[str, Any]:
    online_signature_check = phase == "rejected-signature"
    if phase in ("rollback", *signed.FAULTS) and contract.get("updateQualification") is not True:
        raise files.PreservationError("This observation requires a signed update trial")
    if not online_signature_check and not network_is_offline():
        raise files.PreservationError(
            "Mounted release observation requires an up loopback-only network"
        )
    for tool in value["tools"].values():
        path = files.absolute(tool["path"])
        with files.directory(path.parent) as parent:
            record, _, _ = files.read_file(parent, path.name, 256 * 1024**2)
        if record["sha256"] != tool["sha256"] or not record["mode"] & 0o111:
            raise files.PreservationError("A desktop tool differs from the pinned executable")
    expected = files.load_json(*inventory)
    capture_phase = "after" if phase == "after" else "before"
    current = files.capture_inventory(*contract_ref, capture_phase)
    if files.encoded(expected) != files.encoded(current):
        raise files.PreservationError(
            "Stopped installation or preserved state differs from capture"
        )
    version = value["schemaVersion"]
    scope = observation_scope(contract, fixture_ref[1], inventory[1], phase, version)
    lane = "candidate" if phase == "after" else "prior"
    binaries = files.absolute(contract["installedBinDirs"][lane])
    home = files.absolute(contract["stateRoots"]["home"])
    workspace = files.absolute(contract["stateRoots"]["workspace"])
    with ExitStack() as services:
        keyring = None
        if version == 2:
            vault = captured_vault(contract, current)
            digest = value["keyringValueSha256"]
            if secrets.vault_digest(home) != vault:
                raise files.PreservationError("Encrypted credential seed differs from capture")
            keyring = services.enter_context(secrets.private_keyring(home, value["tools"]))
            bus_id = keyring.verify_seed(digest)
        desktop = Desktop(
            {"tools": value["tools"], "budgets": {"startupSeconds": 30}},
            binaries,
            home.parent,
            time.monotonic() + (180 if keyring is not None else 150),
            offline=not online_signature_check,
            state_paths=(home, workspace),
        )
        if keyring is not None:
            desktop.env["DBUS_SESSION_BUS_ADDRESS"] = keyring.address
        try:
            ui = desktop.start()
            roots = {
                child.pid: process_identity(Path("/proc"), child.pid)[1]
                for child in desktop.processes
            }
            executable = binaries / "zoc-studio"
            observed = identify_owned_executable(roots, executable, scope["executableSha256"])
            views = observe_views(ui, value, workspace)
            if keyring is not None:
                observe_credentials(ui)
            update_state = (
                signed.observe(ui, contract, phase, home)
                if contract.get("updateQualification") is True
                else None
            )
            if identify_owned_executable(roots, executable, scope["executableSha256"]) != observed:
                raise files.PreservationError(
                    "Installed desktop changed while observing preserved state"
                )
        finally:
            desktop.close()
        if (
            online_signature_check
            and files.capture_inventory(*contract_ref, capture_phase) != current
        ):
            raise files.PreservationError(
                "The rejected signature changed the pinned package or seeded state"
            )
        report = {
            **scope,
            "process": {key: observed[key] for key in ("pid", "startTicks")},
            "views": views,
        }
        if update_state is not None:
            report["signedUpdate"] = update_state
        if keyring is not None:
            if keyring.verify_seed(digest) != bus_id or secrets.vault_digest(home) != vault:
                raise files.PreservationError("Credential evidence changed during mounted reopen")
            report["credentials"] = {
                "busId": bus_id,
                "keyringValueSha256": digest,
                "vaultSha256": vault,
            }
        return report


def check_observation(
    record: dict[str, Any],
    scope: dict[str, Any],
    value: dict[str, Any],
    *,
    contract: dict[str, Any] | None = None,
) -> dict[str, Any]:
    fields = {"process", "views"} | ({"credentials"} if value["schemaVersion"] == 2 else set())
    if contract is not None and contract.get("updateQualification") is True:
        fields.add("signedUpdate")
    files.exact(record, set(scope) | fields, "mounted upgrade observation")
    if files.encoded({key: record[key] for key in scope}) != files.encoded(scope):
        raise files.PreservationError(
            "Mounted observation differs from the selected release or capture"
        )
    process = files.exact(record["process"], {"pid", "startTicks"}, "installed process")
    if any(type(num) is not int or num <= 0 for num in process.values()):
        raise files.PreservationError("Installed process identity is incomplete")
    expected = expected_view(value)
    views = files.exact(record["views"], set(expected) | {"transcript"}, "restored views")
    if any(views[key] != expected[key] for key in expected):
        raise files.PreservationError("Observed views differ from the pinned fixture")
    state = files.exact(
        views["transcript"], TRANSCRIPT_DIGESTS | TRANSCRIPT_COUNTS, "saved conversation"
    )
    for key in TRANSCRIPT_DIGESTS:
        files.digest_value(state[key])
    if any(type(state[key]) is not int or state[key] < 1 for key in TRANSCRIPT_COUNTS):
        raise files.PreservationError("Structured run evidence is incomplete")
    if contract is not None and "signedUpdate" in fields:
        signed.check_state(record["signedUpdate"], contract, scope["phase"])
    return views


def verify(
    contract_ref: Evidence,
    contract: dict[str, Any],
    fixture_ref: Evidence,
    value: dict[str, Any],
    before: Evidence,
    after: Evidence,
    before_ui: Evidence,
    after_ui: Evidence,
    interrupted: Evidence | None = None,
    rollback: tuple[Evidence, Evidence] | None = None,
    faults: dict[str, tuple[Evidence, Evidence]] | None = None,
) -> dict[str, Any]:
    preserved = files.verify_preservation(*contract_ref, *before, *after)
    if preserved["status"] != "preserved":
        raise files.PreservationError("The package transition did not preserve every seeded file")
    version = value["schemaVersion"]
    signed_trial = contract.get("updateQualification") is True
    if (rollback is not None or faults) and not signed_trial:
        raise files.PreservationError(
            "Rollback and fault verification require a signed update trial"
        )
    if faults and set(faults) - set(signed.FAULTS):
        raise files.PreservationError("Unknown signed update fault")
    observations = [("before", before, before_ui), ("after", after, after_ui)]
    if rollback is not None:
        observations.append(("rollback", *rollback))
    if faults:
        observations.extend((phase, *references) for phase, references in faults.items())
    observed = []
    update_states = {}
    buses = set()
    for phase, state, ui in observations:
        record = files.load_json(*ui)
        scope = observation_scope(contract, fixture_ref[1], state[1], phase, version)
        observed.append(check_observation(record, scope, value, contract=contract))
        if signed_trial:
            update_states[phase] = record["signedUpdate"]
        if version == 2:
            credential = files.exact(
                record["credentials"], {"busId", "keyringValueSha256", "vaultSha256"}, "credentials"
            )
            bus_id = credential["busId"]
            if (
                not isinstance(bus_id, str)
                or re.fullmatch(r"[0-9a-f]{32}", bus_id) is None
                or bus_id in buses
                or credential["keyringValueSha256"] != value["keyringValueSha256"]
                or credential["vaultSha256"] != captured_vault(contract, files.load_json(*state))
            ):
                raise files.PreservationError(
                    "Credential observations do not match fresh seeded services"
                )
            buses.add(bus_id)
    if any(views != observed[0] for views in observed[1:]):
        raise files.PreservationError("Mounted conversation or structured run history changed")
    report = {
        "schemaVersion": version,
        "suite": CREDENTIAL_SUITE if version == 2 else SUITE,
        "status": "passed",
        "contractSha256": contract_ref[1],
        "fixtureSha256": fixture_ref[1],
        "beforeSha256": before[1],
        "afterSha256": after[1],
        "beforeObservationSha256": before_ui[1],
        "afterObservationSha256": after_ui[1],
        "mountedStateReopen": True,
        "installedUpgradeQualified": False,
        "requiredInstalledChecks": (
            ["interrupted-install"]
            if version == 2
            else ["secret-service-reopen", "interrupted-install"]
        ),
    }
    if version == 2:
        report["installedSecretServiceReopen"] = True
    if signed_trial:
        report["updateQualification"] = contract["candidate"]["updateQualification"]
        report["signedUpdateInstalled"] = True
        report["signedUpdateJournalSha256"] = update_states["after"]["journalSha256"]
        report["requiredInstalledChecks"].extend(
            [
                "signed-update-interruption",
                "signed-update-rejected-signature",
                "signed-update-denied-elevation",
                "signed-update-rollback",
            ]
        )
        if rollback is not None:
            restored, restored_ui = rollback
            signed.check_rollback(
                contract,
                files.load_json(*after),
                files.load_json(*restored),
                update_states["after"],
                update_states["rollback"],
            )
            report.update(
                signedUpdateRollbackPreserved=True,
                rollbackSha256=restored[1],
                rollbackObservationSha256=restored_ui[1],
            )
            report["requiredInstalledChecks"].remove("signed-update-rollback")
        if faults:
            signed.check_faults(
                contract,
                files.load_json(*before),
                update_states["after"],
                {
                    phase: (files.load_json(*inventory), update_states[phase])
                    for phase, (inventory, _) in faults.items()
                },
            )
            report["signedUpdateFaults"] = {
                phase: {"inventorySha256": inventory[1], "observationSha256": observation[1]}
                for phase, (inventory, observation) in faults.items()
            }
            for cases, gate in (
                ({"before-handoff", "after-handoff"}, "signed-update-interruption"),
                ({"rejected-signature"}, "signed-update-rejected-signature"),
                ({"denied-elevation"}, "signed-update-denied-elevation"),
            ):
                if cases.issubset(faults):
                    report["requiredInstalledChecks"].remove(gate)
    if interrupted is not None:
        interruption.check_report(interrupted, contract, before, after, preserved)
        report["interruptionSha256"] = interrupted[1]
        report["interruptedInstallRecovered"] = True
        report["packageFormat"] = contract["packageFormat"]
        report["requiredInstalledChecks"].remove("interrupted-install")
        report["installedUpgradeQualified"] = not report["requiredInstalledChecks"]
    return report


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument(
        "mode",
        choices=(
            "observe-before",
            "observe-after",
            "observe-rollback",
            "verify",
            *(f"observe-{phase}" for phase in signed.FAULTS),
        ),
    )
    captures = ("before", "after", "before_ui", "after_ui", "rollback", "rollback_ui", "trial")
    for name in ("contract", "fixture", *(name.replace("_", "-") for name in captures)):
        parser.add_argument(
            f"--{name}",
            nargs=2,
            metavar=("PATH", "SHA256"),
            required=name in {"contract", "fixture"},
        )
    parser.add_argument("--output", required=True, type=Path)
    parser.add_argument("--interruption", nargs=2, metavar=("PATH", "SHA256"))
    parser.add_argument(
        "--fault",
        action="append",
        nargs=5,
        metavar=("CASE", "INVENTORY", "SHA256", "OBSERVATION", "SHA256"),
    )
    args = parser.parse_args()
    if args.interruption and args.mode != "verify":
        parser.error("Verify interruption evidence with the paired observations")
    if args.fault and args.mode != "verify":
        parser.error("Verify fault evidence with the paired observations")

    def reference(name: str) -> Evidence:
        path, sha = getattr(args, name)
        return files.absolute(path), files.digest_value(sha)

    supplied = {key for key in captures if getattr(args, key)}
    required = {
        "observe-before": {"before"},
        "observe-after": {"after"},
        "observe-rollback": {"rollback"},
        "verify": {"before", "after", "before_ui", "after_ui"},
    }.get(args.mode, {"trial"})
    if supplied != required and not (
        args.mode == "verify" and supplied == required | {"rollback", "rollback_ui"}
    ):
        parser.error("Supply the inventory and observation references for the selected mode")
    try:
        contract_ref, fixture_ref = reference("contract"), reference("fixture")
        contract = files.contract(*contract_ref)
        if contract["schemaVersion"] != files.PACKAGE_SCHEMA:
            raise files.PreservationError("Mounted checks require a package-aware upgrade contract")
        output = files.evidence_output(contract, args.output)
        value = fixture(fixture_ref, contract_ref[1])
        if args.mode == "verify":
            faults = {}
            for phase, inv_path, inv_hash, ui_path, ui_hash in args.fault or ():
                if phase not in signed.FAULTS or phase in faults:
                    raise files.PreservationError("Invalid or duplicate signed update fault")
                faults[phase] = (
                    (files.absolute(inv_path), files.digest_value(inv_hash)),
                    (files.absolute(ui_path), files.digest_value(ui_hash)),
                )
            report = verify(
                contract_ref,
                contract,
                fixture_ref,
                value,
                reference("before"),
                reference("after"),
                reference("before_ui"),
                reference("after_ui"),
                reference("interruption") if args.interruption else None,
                rollback=(reference("rollback"), reference("rollback_ui"))
                if args.rollback
                else None,
                faults=faults,
            )
        else:
            phase = args.mode.removeprefix("observe-")
            inventory = reference("trial" if phase in signed.FAULTS else phase)
            report = observe(contract_ref, contract, fixture_ref, value, inventory, phase)
        print(
            json.dumps(
                {
                    "reportSha256": files.publish(output, report),
                    "status": report.get("status", "observed"),
                }
            )
        )
        return 0
    except (OSError, ValueError, DriverError, Blocked, subprocess.SubprocessError) as error:
        print(f"Mounted upgrade evidence refused: {error}")
        return 2


if __name__ == "__main__":
    raise SystemExit(main())
