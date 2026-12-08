"""Reopen synthetic upgrade credentials against an owned Linux Secret Service."""

from __future__ import annotations

import hashlib
import os
import re
import stat
import subprocess
import tempfile
import time
from collections.abc import Iterator
from contextlib import ExitStack, contextmanager
from dataclasses import dataclass
from pathlib import Path
from typing import Any

import upgrade_qualification as files
from installed_app_smoke import stop_process

TOOLS = {"dbus-daemon", "gnome-keyring-daemon", "gdbus", "secret-tool"}
DIRECT = "qualification.secret-service.direct"
ENCRYPTED = "qualification.secret-service.encrypted"
ABSENT = "qualification.secret-service.unseeded"
VAULT = ".zoc-studio/secrets.vault"
DESTINATION = "org.freedesktop.secrets"
SECRET_SERVICE = "org.freedesktop.Secret.Service"
SECRET_PATH = "/org/freedesktop/secrets"
BUS_DESTINATION = "org.freedesktop.DBus"
BUS_PATH = "/org/freedesktop/DBus"
LOGIN = SECRET_PATH + "/collection/login"
BUS_CONFIG = """<busconfig>
  <type>session</type>
  <listen>unix:tmpdir=/tmp</listen>
  <auth>EXTERNAL</auth>
  <policy context="default">
    <allow own="*"/>
    <allow send_destination="*" eavesdrop="false"/>
    <allow receive_sender="*" eavesdrop="false"/>
  </policy>
</busconfig>"""


def vault_digest(home: Path) -> str:
    with files.directory(home) as root, files.relative_parent(root, VAULT) as (parent, name):
        links = os.stat(name, dir_fd=parent, follow_symlinks=False).st_nlink
        record, data, _ = files.read_file(parent, name, 4 * 1024**2, contents=True)
    if (
        links != 1
        or record["uid"] != os.getuid()
        or record["mode"] & 0o077
        or data is None
        or len(data) < 68
        or not data.startswith(b"ZOCVAULT")
    ):
        raise files.PreservationError("Expected a private encrypted upgrade seed")
    return str(record["sha256"])


def validate_keyring_seed(home: Path) -> None:
    for path in (home, home / "data" / "keyrings"):
        with files.directory(path) as descriptor:
            opened = os.fstat(descriptor)
            if opened.st_uid != os.getuid() or stat.S_IMODE(opened.st_mode) & 0o077:
                raise files.PreservationError("Credential fixtures require owner-only directories")
    with files.directory(home / "data" / "keyrings") as descriptor:
        names = set(os.listdir(descriptor))
        if names - {"login.keyring", "default", "user.keystore"}:
            raise files.PreservationError("Unexpected files in the disposable keyring seed")
        if any(
            os.stat(name, dir_fd=descriptor, follow_symlinks=False).st_nlink != 1 for name in names
        ):
            raise files.PreservationError("Linked files are refused in the disposable keyring seed")
        login, _, _ = files.read_file(descriptor, "login.keyring", 1024**2)
        alias, content, _ = files.read_file(descriptor, "default", 32, contents=True)
        if "user.keystore" in names:
            local, _, _ = files.read_file(descriptor, "user.keystore", 1024**2)
            if local["uid"] != os.getuid() or local["mode"] & 0o077:
                raise files.PreservationError("Expected an owner-only fixture key store")
        if (
            login["uid"] != os.getuid()
            or not login["bytes"]
            or login["mode"] & 0o077
            or alias["uid"] != os.getuid()
            or content is None
            or content.strip() != b"login"
        ):
            raise files.PreservationError("Expected the seeded persistent login keyring")


@dataclass(frozen=True)
class PrivateKeyring:
    tools: dict[str, str]
    env: dict[str, str]
    owner: int

    @property
    def address(self) -> str:
        return self.env["DBUS_SESSION_BUS_ADDRESS"]

    def run(self, tool: str, *args: str) -> bytes | None:
        process = subprocess.run(
            [self.tools[tool], *args],
            env=self.env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
            timeout=4,
            check=False,
        )
        if process.returncode or len(process.stdout) > 4096:
            return None
        return process.stdout

    def call(self, destination: str, path: str, method: str, *args: str) -> bytes | None:
        output = self.run(
            "gdbus",
            "call",
            "--session",
            "--timeout",
            "2",
            "--dest",
            destination,
            "--object-path",
            path,
            "--method",
            method,
            *args,
        )
        return None if output is None else output.strip()

    def owns_service(self) -> bool:
        return (
            self.call(
                BUS_DESTINATION,
                BUS_PATH,
                BUS_DESTINATION + ".GetConnectionUnixProcessID",
                DESTINATION,
            )
            == f"(uint32 {self.owner},)".encode()
        )

    def verify_seed(self, expected_digest: str) -> str:
        bus_id = self.call(BUS_DESTINATION, BUS_PATH, BUS_DESTINATION + ".GetId")
        match = re.fullmatch(rb"\('([a-f0-9]{32})',\)", bus_id or b"")
        if not self.owns_service() or match is None:
            raise files.PreservationError("The owned Secret Service is unavailable")
        alias = self.call(DESTINATION, SECRET_PATH, SECRET_SERVICE + ".ReadAlias", "default")
        if alias != f"(objectpath '{LOGIN}',)".encode():
            raise files.PreservationError(
                "The Secret Service default is not the persistent fixture"
            )
        for absent in (ENCRYPTED, ABSENT):
            items = self.call(
                DESTINATION,
                SECRET_PATH,
                SECRET_SERVICE + ".SearchItems",
                f"{{'service': 'ai.zoc.studio', 'username': '{absent}'}}",
            )
            if items != b"(@ao [], @ao [])":
                raise files.PreservationError("An encrypted or absent canary has ambiguous storage")
        direct = self.run("secret-tool", "lookup", "service", "ai.zoc.studio", "username", DIRECT)
        value = (direct or b"").removesuffix(b"\n")
        if (
            re.fullmatch(rb"[a-f0-9]{64}", value) is None
            or hashlib.sha256(value).hexdigest() != expected_digest
        ):
            raise files.PreservationError("The persistent keyring credential differs from its seed")
        return match[1].decode("ascii")


def start(
    stack: ExitStack, env: dict[str, str], argv: list[str], *, input_data: bytes | None = None
) -> subprocess.Popen[bytes]:
    process = subprocess.Popen(
        argv,
        env=env,
        stdin=subprocess.PIPE if input_data is not None else subprocess.DEVNULL,
        stdout=subprocess.DEVNULL,
        stderr=subprocess.DEVNULL,
        start_new_session=True,
    )
    stack.callback(stop_process, process)
    if input_data is not None:
        assert process.stdin is not None
        with process.stdin as stream:
            stream.write(input_data)
    return process


@contextmanager
def private_keyring(home: Path, tool_records: dict[str, Any]) -> Iterator[PrivateKeyring]:
    validate_keyring_seed(home)
    tools = {name: tool_records[name]["path"] for name in TOOLS}
    with (
        tempfile.TemporaryDirectory(prefix="zoc-upgrade-bus-", dir="/tmp") as directory,
        ExitStack() as stack,
    ):
        session = Path(directory)
        (session / "control").mkdir(mode=0o700)
        config = session / "bus.conf"
        config.write_text(BUS_CONFIG, encoding="utf-8")
        socket = session / "bus"
        address = f"unix:path={socket}"
        env = {
            "PATH": "/usr/bin:/bin",
            "LANG": "C.UTF-8",
            "HOME": str(home),
            "XDG_DATA_HOME": str(home / "data"),
            "XDG_CONFIG_HOME": str(session / "config"),
            "XDG_CACHE_HOME": str(session / "cache"),
            "XDG_RUNTIME_DIR": str(session),
            "GNOME_KEYRING_CONTROL": str(session / "control"),
            "DBUS_SESSION_BUS_ADDRESS": address,
        }
        bus = start(
            stack,
            env,
            [tools["dbus-daemon"], "--nofork", "--config-file", str(config), "--address", address],
        )
        deadline = time.monotonic() + 12
        while not socket.is_socket():
            if bus.poll() is not None or time.monotonic() >= deadline:
                raise files.PreservationError("Unable to start the private D-Bus socket")
            time.sleep(0.05)
        keyring = start(
            stack,
            env,
            [
                tools["gnome-keyring-daemon"],
                "--foreground",
                "--unlock",
                "--components=secrets",
                "--control-directory",
                str(session / "control"),
            ],
            input_data=b"zoc-private-fixture-unlock-only",
        )
        service = PrivateKeyring(tools, env, keyring.pid)
        deadline = time.monotonic() + 12
        while not service.owns_service():
            if keyring.poll() is not None or time.monotonic() >= deadline:
                raise files.PreservationError("Unable to start the owned Secret Service")
            time.sleep(0.05)
        yield service
