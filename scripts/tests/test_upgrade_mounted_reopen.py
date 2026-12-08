"""Source checks for the mounted Linux upgrade evidence producer and verifier."""

from __future__ import annotations

import hashlib
import json
import os
import sys
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from pathlib import Path
from types import SimpleNamespace
from typing import Any, cast

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
import upgrade_mounted_reopen as mounted
import upgrade_qualification as files
import upgrade_secret_service as secrets
from release_manifest import UPDATE_QUALIFICATION_ID
from test_upgrade_qualification import install_candidate, json_file, native_queries, package_fixture

DRAFT = "Pinned fixture draft after installing a new version"
DOCUMENT = "# Fixture document\nIndexed local evidence to reopen.\n"
MARKER = "Unique fixture reply from the prior run"
CHECKPOINT = "sha256:" + "a" * 64


def fixture_inputs(tmp_path: Path, contract_sha: str, version: int = 1) -> mounted.Evidence:
    tools = {}
    for name in mounted.TOOLS | (secrets.TOOLS if version == 2 else set()):
        path = tmp_path / name
        path.write_text("pinned test tool " + name)
        path.chmod(0o700)
        tools[name] = {"path": str(path), "sha256": mounted.text_sha(path.read_text())}
    value = {
        "schemaVersion": version,
        "suite": mounted.CREDENTIAL_SUITE if version == 2 else mounted.SUITE,
        "contractSha256": contract_sha,
        "tools": tools,
        "sessionId": "original-conversation",
        "assistantMarker": MARKER,
        "draftSha256": mounted.text_sha(DRAFT),
        "modelId": "original-model",
        "documentTitle": "Original fixture document",
        "documentSha256": mounted.text_sha(DOCUMENT),
        "taskId": "original-task",
        "taskCheckpointHash": CHECKPOINT,
        "theme": "Light",
    }
    if version == 2:
        value["keyringValueSha256"] = "d" * 64
    path = tmp_path / "mounted-fixture.json"
    return path, json_file(path, value)


def saved_conversation() -> dict[str, Any]:
    return {
        "schemaVersion": 1,
        "revision": 10,
        "messages": [
            {"id": "user", "role": "user", "parts": [{"type": "text", "text": "Read my file"}]},
            {
                "id": "assistant",
                "role": "assistant",
                "parts": [
                    {"type": "tool-read", "state": "output-available", "output": "actual receipt"},
                    {"type": "text", "text": MARKER},
                ],
                "metadata": {
                    "runId": "run-1",
                    "provider": "local-llamacpp",
                    "model": "original-model",
                    "inferenceReceipts": [
                        {
                            "source": "runtime-provider-usage",
                            "status": "completed",
                            "requestId": "request-1",
                            "modelId": "original-model",
                            "providerId": "local-llamacpp",
                        },
                    ],
                },
            },
        ],
        "draft": {"text": DRAFT},
        "runJournal": [{"id": "event-1", "runId": "run-1"}],
        "checkpoints": [{"id": "checkpoint-1", "runId": "run-1"}],
    }


class View:
    def __init__(self, fault: str | None = None) -> None:
        self.fault = fault
        self.clicks: list[str] = []

    def wait(self, predicate: Callable[[], Any], _seconds: int, label: str) -> Any:
        observed = predicate()
        if not observed:
            raise mounted.DriverError("Missing " + label)
        return observed

    def click(self, xpath: str, _seconds: int = 15) -> None:
        self.clicks.append(xpath)

    def find(self, xpath: str) -> bool | None:
        if (
            ("data-task-id" in xpath and self.fault == "checkpoint")
            or ("data-model-id" in xpath and self.fault == "model")
            or ("aria-label='Theme'" in xpath and self.fault == "theme")
            or ("Inference receipts" in xpath and self.fault == "receipt")
        ):
            return False
        if "data-task-id" in xpath:
            assert CHECKPOINT in xpath
        return True

    def command(self, method: str, path: str, data: dict[str, Any]) -> bool:
        assert method == "POST" and path == "/execute/async"
        if "secret_backend_status" in data["script"]:
            assert data["args"] == [secrets.DIRECT, secrets.ENCRYPTED, secrets.ABSENT]
            assert "secret_has" in data["script"]
            assert "secret_get" not in data["script"]
            return self.fault != "credentials"
        assert data["args"][0].endswith("/workspace")
        assert "desktop_config_get" in data["script"]
        return self.fault != "workspace"

    def script(self, _script: str, args: list[str]) -> str:
        if args == ["Ask a follow-up, or start a new task"]:
            return DRAFT if self.fault != "draft" else ""
        assert args == ["Review source text"]
        return DOCUMENT if self.fault != "document" else "different document"

    def transcript(self, session_id: str) -> dict[str, Any]:
        assert session_id == "original-conversation"
        result = saved_conversation()
        if self.fault == "service-draft":
            result["draft"]["text"] = "Different saved service draft"
        if self.fault == "service-reply":
            result["messages"][1]["parts"][1]["text"] = "Different saved service reply"
        return result

    def text(self, selector: str) -> str:
        assert selector == mounted.ASSISTANT
        return MARKER if self.fault != "reply" else "missing reply"


@pytest.mark.parametrize(
    "fault",
    [
        None,
        "workspace",
        "draft",
        "service-draft",
        "reply",
        "service-reply",
        "receipt",
        "document",
        "theme",
        "model",
        "checkpoint",
    ],
)
def test_observation_requires_each_real_mounted_surface(tmp_path: Path, fault: str | None) -> None:
    fixture_sha = "1" * 64
    expected = mounted.fixture(fixture_inputs(tmp_path, fixture_sha), fixture_sha)
    ui = View(fault)
    if fault is not None:
        with pytest.raises((mounted.DriverError, files.PreservationError)):
            mounted.observe_views(cast(mounted.WebDriver, ui), expected, tmp_path / "workspace")
        return
    result = mounted.observe_views(cast(mounted.WebDriver, ui), expected, tmp_path / "workspace")
    assert result["draftSha256"] == mounted.text_sha(DRAFT)
    assert result["transcript"]["toolReceiptCount"] == 1
    assert result["transcript"]["inferenceReceiptCount"] == 1
    assert "Review / edit" in " ".join(ui.clicks)
    assert "Task board" in " ".join(ui.clicks)
    for private in (DRAFT, DOCUMENT, MARKER):
        assert private not in json.dumps(result)


def native_fixture(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, version: int = 1, fault: str | None = None
) -> tuple[
    mounted.Evidence, dict[str, Any], mounted.Evidence, dict[str, Any], dict[str, Any], list[str]
]:
    path, pinned, value, _, candidate = package_fixture(tmp_path, "portable")
    contract_ref = (path, pinned)
    contract = files.contract(*contract_ref)
    fixture_ref = fixture_inputs(tmp_path, pinned, version)
    settings = mounted.fixture(fixture_ref, pinned)
    activity: list[str] = []

    class Desktop:
        def __init__(
            self, _fixture: Any, bin_dir: Path, _root: Path, _deadline: float, **kwargs: Any
        ) -> None:
            assert kwargs["state_paths"] == tuple(
                Path(value["stateRoots"][name]) for name in ("home", "workspace")
            )
            self.bin_dir = bin_dir
            self.processes = [SimpleNamespace(pid=23)]
            self.env: dict[str, str] = {}

        def start(self) -> View:
            activity.append(self.bin_dir.parent.name)
            if version == 2:
                assert self.env == {"DBUS_SESSION_BUS_ADDRESS": "unix:path=/fixture/bus"}
            return View(fault)

        def close(self) -> None:
            activity.append("closed")

    monkeypatch.setattr(mounted, "Desktop", Desktop)
    monkeypatch.setattr(mounted, "network_is_offline", lambda: True)
    monkeypatch.setattr(mounted, "process_identity", lambda *_: (1, 51))

    def owned(roots: dict[int, int], binary: Path, sha: str) -> dict[str, Any]:
        assert roots == {23: 51}
        assert mounted.text_sha(binary.read_text()) == sha
        return {"pid": 24, "startTicks": 52, "sha256": sha}

    monkeypatch.setattr(mounted, "identify_owned_executable", owned)
    if version == 2:

        @contextmanager
        def private_keyring(home: Path, tools: dict[str, Any]) -> Iterator[Any]:
            assert str(home) == value["stateRoots"]["home"]
            assert set(tools) >= secrets.TOOLS
            bus = "b" * 32 if activity else "a" * 32

            def verify(digest: str) -> str:
                assert digest == settings["keyringValueSha256"]
                return bus

            yield SimpleNamespace(address="unix:path=/fixture/bus", verify_seed=verify)

        monkeypatch.setattr(secrets, "private_keyring", private_keyring)
        monkeypatch.setattr(
            secrets,
            "vault_digest",
            lambda home: hashlib.sha256((home / secrets.VAULT).read_bytes()).hexdigest(),
        )
    return contract_ref, contract, fixture_ref, settings, candidate, activity


@pytest.mark.parametrize(
    ("version", "fault"),
    [(1, fault) for fault in (None, "release", "capture", "process", "transcript")]
    + [
        (2, fault)
        for fault in (None, "shared-bus", "keyring-digest", "vault-digest", "missing-credentials")
    ],
)
def test_paired_mounted_receipts_bind_exact_capture_release_and_history(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, version: int, fault: str | None
) -> None:
    contract_ref, contract, fixture_ref, settings, candidate, activity = native_fixture(
        tmp_path, monkeypatch, version
    )
    before_path = tmp_path / "before.json"
    before = (
        before_path,
        files.publish(before_path, files.capture_inventory(*contract_ref, "before")),
    )
    before_ui = mounted.observe(contract_ref, contract, fixture_ref, settings, before, "before")
    install_candidate(contract, candidate)
    after_path = tmp_path / "after.json"
    after = after_path, files.publish(after_path, files.capture_inventory(*contract_ref, "after"))
    after_ui = mounted.observe(contract_ref, contract, fixture_ref, settings, after, "after")
    assert activity == ["zoc-studio-1.0.0", "closed", "zoc-studio-1.1.0", "closed"]
    if fault == "release":
        after_ui["executableSha256"] = before_ui["executableSha256"]
    elif fault == "capture":
        after_ui["inventorySha256"] = before[1]
    elif fault == "process":
        after_ui["process"]["pid"] = True
    elif fault == "transcript":
        after_ui["views"]["transcript"]["messagesSha256"] = "2" * 64
    elif fault == "shared-bus":
        after_ui["credentials"]["busId"] = before_ui["credentials"]["busId"]
    elif fault == "keyring-digest":
        after_ui["credentials"]["keyringValueSha256"] = "2" * 64
    elif fault == "vault-digest":
        after_ui["credentials"]["vaultSha256"] = "2" * 64
    elif fault == "missing-credentials":
        del after_ui["credentials"]
    before_ui_path, after_ui_path = tmp_path / "before-ui.json", tmp_path / "after-ui.json"
    arguments = (
        contract_ref,
        contract,
        fixture_ref,
        settings,
        before,
        after,
        (before_ui_path, files.publish(before_ui_path, before_ui)),
        (after_ui_path, files.publish(after_ui_path, after_ui)),
    )
    if fault is not None:
        with pytest.raises(files.PreservationError):
            mounted.verify(*arguments)
        return
    result = mounted.verify(*arguments)
    assert result["mountedStateReopen"] is True
    assert result["installedUpgradeQualified"] is False
    if version == 2:
        assert result["installedSecretServiceReopen"] is True
        assert result["requiredInstalledChecks"] == ["interrupted-install"]
    else:
        assert result["requiredInstalledChecks"] == ["secret-service-reopen", "interrupted-install"]


def test_mounted_credential_observation_requires_native_confirmation(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch
) -> None:
    contract_ref, contract, fixture_ref, value, _, activity = native_fixture(
        tmp_path, monkeypatch, version=2, fault="credentials"
    )
    before_path = tmp_path / "before.json"
    before = (
        before_path,
        files.publish(before_path, files.capture_inventory(*contract_ref, "before")),
    )
    with pytest.raises(mounted.DriverError, match="credential"):
        mounted.observe(contract_ref, contract, fixture_ref, value, before, "before")
    assert activity == ["zoc-studio-1.0.0", "closed"]


@pytest.mark.parametrize("link", ["hardlink", "symlink"])
def test_private_keyring_preflight_refuses_linked_seed(tmp_path: Path, link: str) -> None:
    home = tmp_path / "home"
    home.mkdir(mode=0o700)
    keyrings = home / "data" / "keyrings"
    keyrings.mkdir(parents=True, mode=0o700)
    login = tmp_path / "login.keyring"
    login.write_text("external keyring file")
    login.chmod(0o600)
    (keyrings / "default").write_text("login")
    if link == "hardlink":
        os.link(login, keyrings / login.name)
    else:
        (keyrings / login.name).symlink_to(login)
    with pytest.raises(files.PreservationError):
        secrets.validate_keyring_seed(home)


@pytest.mark.parametrize("fault", ["network", "tool", "state"])
def test_preflight_refuses_to_launch_with_unverified_inputs(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fault: str
) -> None:
    contract_ref, contract, fixture_ref, settings, _, activity = native_fixture(
        tmp_path, monkeypatch
    )
    before_path = tmp_path / "before.json"
    before = (
        before_path,
        files.publish(before_path, files.capture_inventory(*contract_ref, "before")),
    )
    if fault == "network":
        monkeypatch.setattr(mounted, "network_is_offline", lambda: False)
    elif fault == "tool":
        Path(settings["tools"]["Xvfb"]["path"]).write_text("different tool")
    else:
        home = Path(contract["stateRoots"]["home"])
        (home / ".zoc-studio/config.json").write_text("different state")
    with pytest.raises(files.PreservationError):
        mounted.observe(contract_ref, contract, fixture_ref, settings, before, "before")
    assert activity == []


@pytest.mark.parametrize("version", [1, 2])
@pytest.mark.parametrize("interrupted", [False, True])
def test_cli_observes_and_verifies_both_releases(
    tmp_path: Path,
    monkeypatch: pytest.MonkeyPatch,
    capsys: pytest.CaptureFixture[str],
    version: int,
    interrupted: bool,
) -> None:
    contract_ref, contract, fixture_ref, _, candidate, activity = native_fixture(
        tmp_path, monkeypatch, version
    )
    before_path = tmp_path / "before.json"
    before_hash = files.publish(before_path, files.capture_inventory(*contract_ref, "before"))
    before_args = ["--before", str(before_path), before_hash]

    def run(mode: str, output: Path, references: list[str]) -> str:
        monkeypatch.setattr(
            sys,
            "argv",
            [
                "upgrade_mounted_reopen",
                mode,
                "--contract",
                str(contract_ref[0]),
                contract_ref[1],
                "--fixture",
                str(fixture_ref[0]),
                fixture_ref[1],
                "--output",
                str(output),
                *references,
            ],
        )
        assert mounted.main() == 0
        return str(json.loads(capsys.readouterr().out)["reportSha256"])

    before_ui = tmp_path / "before-ui.json"
    before_ui_hash = run("observe-before", before_ui, before_args)
    after_path = tmp_path / "after.json"
    interruption_args = []
    if interrupted:
        recovery_path = tmp_path / "interruption.json"
        recovered = mounted.interruption.run(
            contract_ref, (before_path, before_hash), after_path, recovery_path
        )
        after_hash = recovered["afterSha256"]
        interruption_args = ["--interruption", str(recovery_path), recovered["reportSha256"]]
    else:
        install_candidate(contract, candidate)
        after_hash = files.publish(after_path, files.capture_inventory(*contract_ref, "after"))
    after_args = ["--after", str(after_path), after_hash]
    after_ui = tmp_path / "after-ui.json"
    after_ui_hash = run("observe-after", after_ui, after_args)
    result_path = tmp_path / "result.json"
    result_hash = run(
        "verify",
        result_path,
        [
            *before_args,
            *after_args,
            "--before-ui",
            str(before_ui),
            before_ui_hash,
            "--after-ui",
            str(after_ui),
            after_ui_hash,
            *interruption_args,
        ],
    )
    result = files.load_json(result_path, result_hash)
    assert result["mountedStateReopen"] is True
    assert result["installedUpgradeQualified"] is (interrupted and version == 2)
    assert result.get("interruptedInstallRecovered") is (True if interrupted else None)
    if interrupted:
        assert result["packageFormat"] == "portable"
        assert result["requiredInstalledChecks"] == (
            [] if version == 2 else ["secret-service-reopen"]
        )
    assert result.get("installedSecretServiceReopen") is (True if version == 2 else None)
    assert activity == ["zoc-studio-1.0.0", "closed", "zoc-studio-1.1.0", "closed"]


@pytest.mark.parametrize(
    "fault", [None, "wrong-manifest", "missing-observation", "other-attempt", "lost-new-state"]
)
def test_signed_install_and_rollback_require_the_native_journal_and_preserve_new_state(
    tmp_path: Path, monkeypatch: pytest.MonkeyPatch, fault: str | None
) -> None:
    path, _, raw_contract, prior, candidate = package_fixture(tmp_path, "rpm")
    raw_contract["updateQualification"] = True
    profile = {
        "appIdentifier": UPDATE_QUALIFICATION_ID,
        "feedBase": "https://trial.example.test/updates/",
        "publicKeySha256": "f" * 64,
        "publicKeyId": "a" * 16,
    }
    for phase in ("prior", "candidate"):
        reference = raw_contract[phase + "Release"]
        manifest_path = Path(reference["path"])
        manifest = json.loads(manifest_path.read_bytes())
        manifest.update(
            qualification={"updatesEnabled": True},
            engine={"backend": "off"},
            updateQualification=profile,
        )
        reference["sha256"] = json_file(manifest_path, manifest)
    pinned = json_file(path, raw_contract)
    contract_ref = (path, pinned)
    contract = files.contract(*contract_ref)
    fixture_ref = fixture_inputs(tmp_path, pinned)
    settings = mounted.fixture(fixture_ref, pinned)
    home = Path(contract["stateRoots"]["home"])
    journal_dir = home / mounted.signed.APP_STATE
    journal_dir.mkdir(parents=True)
    journal_file = journal_dir / mounted.signed.JOURNAL
    package = {"version": "1.0.0"}
    native_queries(monkeypatch, "rpm", package)
    expose_install = False
    allow_check_during_review = False
    change_seed_during_check = False
    seed = home / ".zoc-studio/knowledge/project/manifest.json"
    signature_checks = 0

    class UpdateView(View):
        def click(self, xpath: str, _seconds: int = 15) -> None:
            nonlocal signature_checks
            if xpath == mounted.button("Check for updates"):
                assert phase == "rejected-signature"
                signature_checks += 1
                if change_seed_during_check:
                    seed.write_text("Changed during the signature check")
            super().click(xpath, _seconds)

        def find(self, xpath: str, enabled: bool = False) -> bool | None:
            if xpath == mounted.button("Check for updates") and enabled:
                return (
                    True
                    if phase not in mounted.signed.REVIEW_PHASES or allow_check_during_review
                    else None
                )
            if xpath == mounted.button("Install and relaunch"):
                return True if expose_install else None
            if xpath == mounted.button("I checked the package manager"):
                assert enabled
                return True if phase in mounted.signed.REVIEW_PHASES else None
            return super().find(xpath)

        def contains(self, text: str, css: str = "body", seconds: float = 15) -> None:
            assert seconds == (25 if text == mounted.signed.SIGNATURE_FAILURE else 15)
            if text == "Signed update qualification":
                assert css == "body"
                return
            assert css == "[role=status]"
            if phase in mounted.signed.REVIEW_PHASES:
                assert text == "The update to 1.1.0 could not be confirmed."
            else:
                assert (
                    text
                    == {
                        "after": "Running the installed update 1.1.0.",
                        "before-handoff": (
                            "The download for 1.1.0 was verified before the installation was interrupted."
                        ),
                        "rejected-signature": "The update feed signature is invalid",
                    }[phase]
                )

        def command(self, method: str, path: str, data: dict[str, Any]) -> Any:
            if "updater_status" not in data["script"]:
                return super().command(method, path, data)
            recovery = None
            if phase == "after":
                recovery = {"kind": "installed", "version": "1.1.0"}
            elif phase == "before-handoff":
                recovery = {"kind": "downloadInterrupted", "version": "1.1.0"}
            elif phase in mounted.signed.REVIEW_PHASES:
                recovery = {"kind": "reviewRequired", "version": "1.1.0", "id": journal["id"]}
            return {
                "available": phase not in mounted.signed.REVIEW_PHASES,
                "qualification": True,
                "recovery": recovery,
            }

    class Desktop:
        def __init__(self, *_args: Any, **_kwargs: Any) -> None:
            assert _kwargs["offline"] is (phase != "rejected-signature")
            self.processes = [SimpleNamespace(pid=23)]

        def start(self) -> UpdateView:
            return UpdateView(None)

        def close(self) -> None:
            pass

    monkeypatch.setattr(mounted, "Desktop", Desktop)
    monkeypatch.setattr(mounted, "network_is_offline", lambda: True)
    monkeypatch.setattr(mounted, "process_identity", lambda *_: (1, 51))
    monkeypatch.setattr(
        mounted,
        "identify_owned_executable",
        lambda *_: {"pid": 24, "startTicks": 52},
    )

    def capture(label: str, lane: str) -> mounted.Evidence:
        output = tmp_path / f"{label}-inventory.json"
        return output, files.publish(output, files.capture_inventory(*contract_ref, lane))

    def observe(label: str, inventory: mounted.Evidence) -> mounted.Evidence:
        output = tmp_path / f"{label}-ui.json"
        result = mounted.observe(contract_ref, contract, fixture_ref, settings, inventory, label)
        if label == "after" and fault == "missing-observation":
            del result["signedUpdate"]
        return output, files.publish(output, result)

    phase = "before"
    before = capture("before", "before")
    before_ui = observe("before", before)
    install_candidate(contract, candidate)
    package["version"] = "1.1.0"
    phase = "after"
    added = home / ".zoc-studio/knowledge/project/new.md"
    added.write_text("Created during the candidate build")
    journal = {
        "schemaVersion": 2,
        "id": "a" * 32,
        "currentVersion": "1.0.0",
        "version": "1.1.0",
        "flavor": {"bundle": "rpm", "backend": "off"},
        "phase": "installerSucceeded",
        "release": {
            "artifactSha256": contract["candidate"]["asset"]["sha256"],
            "provenanceSha256": "0" * 64
            if fault == "wrong-manifest"
            else contract["candidate"]["manifestSha256"],
        },
    }
    json_file(journal_file, journal)
    after = capture("after", "after")
    if fault == "wrong-manifest":
        with pytest.raises(files.PreservationError, match="pinned package transition"):
            observe("after", after)
        return
    after_ui = observe("after", after)

    install_candidate(contract, prior)
    package["version"] = "1.0.0"
    phase = "rollback"
    if fault == "other-attempt":
        journal["id"] = "b" * 32
        json_file(journal_file, journal)
    if fault == "lost-new-state":
        added.unlink()
    rollback = capture("rollback", "before")
    rollback_ui = observe("rollback", rollback)
    args = contract_ref, contract, fixture_ref, settings, before, after, before_ui, after_ui
    if fault is not None:
        with pytest.raises(files.PreservationError):
            mounted.verify(*args, rollback=(rollback, rollback_ui))
        return
    report = mounted.verify(*args, rollback=(rollback, rollback_ui))
    assert report["signedUpdateInstalled"] is True
    assert report["signedUpdateRollbackPreserved"] is True
    assert (
        report["signedUpdateJournalSha256"] == hashlib.sha256(journal_file.read_bytes()).hexdigest()
    )
    assert report["installedUpgradeQualified"] is False
    pending_faults = {
        "signed-update-interruption",
        "signed-update-rejected-signature",
        "signed-update-denied-elevation",
    }
    assert pending_faults.issubset(report["requiredInstalledChecks"])

    added.unlink()
    installed_id = journal["id"]
    faults = {}
    for index, phase in enumerate(mounted.signed.FAULTS, start=1):
        inventory = capture(phase, "before")
        if phase == "rejected-signature":
            with pytest.raises(files.PreservationError, match="fresh updater journal"):
                observe(phase, inventory)
            assert signature_checks == 0
            journal_file.unlink()
            expose_install = True
            with pytest.raises(files.PreservationError, match="exposed an install action"):
                observe(phase, inventory)
            expose_install = False
            original = seed.read_bytes()
            change_seed_during_check = True
            with pytest.raises(
                files.PreservationError, match="changed the pinned package or seeded state"
            ):
                observe(phase, inventory)
            change_seed_during_check = False
            seed.write_bytes(original)
        else:
            journal.update(id=f"{index:032x}", phase=mounted.signed.JOURNAL_PHASE[phase])
            json_file(journal_file, journal)
        if phase == "denied-elevation":
            allow_check_during_review = True
            with pytest.raises(files.PreservationError, match="must block new update checks"):
                observe(phase, inventory)
            allow_check_during_review = False
        faults[phase] = inventory, observe(phase, inventory)
    assert signature_checks == 3

    partial = mounted.verify(*args, faults={"before-handoff": faults["before-handoff"]})
    assert pending_faults.issubset(partial["requiredInstalledChecks"])
    verified = mounted.verify(*args, rollback=(rollback, rollback_ui), faults=faults)
    assert set(verified["signedUpdateFaults"]) == set(mounted.signed.FAULTS)
    assert set(verified["requiredInstalledChecks"]) == {
        "interrupted-install",
        "secret-service-reopen",
    }
    assert verified["installedUpgradeQualified"] is False

    phase = "after-handoff"
    inventory, _ = faults[phase]
    journal.update(id=installed_id, phase=mounted.signed.JOURNAL_PHASE[phase])
    json_file(journal_file, journal)
    observation = mounted.observe(contract_ref, contract, fixture_ref, settings, inventory, phase)
    duplicate = tmp_path / "duplicate-attempt.json"
    duplicate_ref = duplicate, files.publish(duplicate, observation)
    with pytest.raises(files.PreservationError, match="reused another attempt"):
        mounted.verify(*args, faults={phase: (inventory, duplicate_ref)})
